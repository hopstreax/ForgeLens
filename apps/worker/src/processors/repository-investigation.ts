import { randomUUID } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  INVESTIGATION_CONTRACT_VERSION,
  InvestigationJobPayloadSchema,
  MAX_INVESTIGATION_EXECUTION_ATTEMPTS,
  MAX_INVESTIGATION_SHUTDOWN_REQUEUES,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
  OutboxInvestigationRequestedPayloadSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import {
  buildInvestigationEvidence,
  type InvestigationEvidenceBuildResult,
} from '../investigations/evidence-builder.js';
import { type EvidenceBudgets } from '../investigations/evidence-budgets.js';
import { type EvidenceSeedInput } from '../investigations/evidence-identity.js';
import {
  createPrismaEvidenceLookup,
  EvidenceCancelledError,
  EvidenceIntegrityError,
  type EvidenceLookupPort,
  EvidencePinError,
} from '../investigations/prisma-evidence-lookup.js';
import {
  type LocalizationBudgets,
  localizeInvestigationSymptoms,
} from '../investigations/localization-engine.js';
import {
  createPrismaLocalizationLookup,
  LocalizationCancelledError,
  type LocalizationLookupPort,
  LocalizationPinError,
} from '../investigations/prisma-localization-lookup.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';

export interface InvestigationWorkerConfig {
  leaseMs: number;
  localizationTimeoutMs: number;
  evidenceTimeoutMs?: number;
  finalizationTxTimeoutMs?: number;
  maxExecutionAttempts: number;
  maxShutdownRequeues: number;
  budgets?: Partial<LocalizationBudgets>;
  evidenceBudgets?: Partial<EvidenceBudgets>;
}

export const DEFAULT_INVESTIGATION_WORKER_CONFIG: InvestigationWorkerConfig = {
  leaseMs: 60_000,
  localizationTimeoutMs: 60_000,
  evidenceTimeoutMs: 60_000,
  finalizationTxTimeoutMs: 15_000,
  maxExecutionAttempts: MAX_INVESTIGATION_EXECUTION_ATTEMPTS,
  maxShutdownRequeues: MAX_INVESTIGATION_SHUTDOWN_REQUEUES,
};

export interface ProcessInvestigationOutcome {
  status: 'completed' | 'requeued' | 'failed' | 'cancelled' | 'skipped';
  reason?: string;
  outcome?: string;
  candidateCount?: number;
  evidenceStatus?: string;
  evidenceItemCount?: number;
  evidenceEdgeCount?: number;
  evidenceProvenanceCount?: number;
}

export type InvestigationTxClient = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

export interface InvestigationExecutionDeps {
  localize?: typeof localizeInvestigationSymptoms;
  createLookup?: (prisma: PrismaClient) => LocalizationLookupPort;
  buildEvidence?: typeof buildInvestigationEvidence;
  createEvidenceLookup?: (prisma: PrismaClient) => EvidenceLookupPort;
  onBeforeFinalizationCommit?: (tx: InvestigationTxClient) => Promise<void>;
}

export interface ProcessInvestigationOptions {
  leaseMs?: number;
  leaseRenewIntervalMs?: number;
  now?: Date;
  config?: Partial<InvestigationWorkerConfig>;
  signal?: AbortSignal;
  shutdownSignal?: AbortSignal;
  deps?: InvestigationExecutionDeps;
}

export class InvestigationProcessingError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly cancelled: boolean;

  constructor(code: string, message: string, retryable: boolean, cancelled = false) {
    super(message);
    this.name = 'InvestigationProcessingError';
    this.code = code;
    this.retryable = retryable;
    this.cancelled = cancelled;
  }
}

export class InvestigationFenceLostError extends Error {
  constructor(message = 'Investigation claim lease was lost to another worker or recovery') {
    super(message);
    this.name = 'InvestigationFenceLostError';
  }
}

const EVIDENCE_PERSISTENCE_BATCH_SIZE = 250;

function chunkArray<T>(items: readonly T[], batchSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    chunks.push(items.slice(i, i + batchSize));
  }
  return chunks;
}

export async function renewInvestigationLease(
  prisma: PrismaClient,
  input: {
    investigationId: string;
    claimToken: string;
    leaseMs: number;
  },
): Promise<boolean> {
  const leaseSeconds = Math.max(1, Math.ceil(input.leaseMs / 1000));
  const affected = await prisma.$executeRaw`
    UPDATE investigations
    SET
      lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
      updated_at = NOW()
    WHERE id = ${input.investigationId}
      AND status = 'RUNNING'
      AND claim_token = ${input.claimToken}
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at > NOW()
  `;
  return affected === 1;
}

export async function processRepositoryInvestigation(
  job: Pick<Job, 'id' | 'data'>,
  prisma: PrismaClient,
  logger: Logger,
  options: ProcessInvestigationOptions = {},
): Promise<ProcessInvestigationOutcome> {
  const parsed = InvestigationJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    throw new UnrecoverableError(
      `Invalid investigation job payload: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const payload = parsed.data;
  const config: InvestigationWorkerConfig = {
    ...DEFAULT_INVESTIGATION_WORKER_CONFIG,
    ...options.config,
  };
  const leaseMs = options.leaseMs ?? config.leaseMs;
  const leaseSeconds = Math.max(1, Math.ceil(leaseMs / 1000));
  const now = options.now ?? new Date();
  const claimToken = randomUUID();

  const logCtx = {
    jobId: job.id ?? null,
    investigationId: payload.investigationId,
    repositoryId: payload.repositoryId,
    revisionId: payload.revisionId,
    indexId: payload.indexId,
    generationId: payload.generationId,
    generation: payload.generation,
    outboxEventId: payload.outboxEventId,
    claimToken,
  };

  // 1. Atomic claim fenced by status='QUEUED' AND queued_outbox_event_id
  const claimedCount = await prisma.$executeRaw`
    UPDATE investigations
    SET
      status = 'RUNNING',
      queued_outbox_event_id = NULL,
      claim_token = ${claimToken},
      lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
      attempt_count = attempt_count + 1,
      started_at = COALESCE(started_at, NOW()),
      error_code = NULL,
      error_message = NULL,
      updated_at = NOW()
    WHERE id = ${payload.investigationId}
      AND status = 'QUEUED'
      AND queued_outbox_event_id = ${payload.outboxEventId}
      AND repository_id = ${payload.repositoryId}
      AND revision_id = ${payload.revisionId}
      AND index_id = ${payload.indexId}
      AND generation_id = ${payload.generationId}
      AND generation = ${payload.generation}
      AND attempt_count < ${config.maxExecutionAttempts}
  `;

  if (claimedCount !== 1) {
    const latest = await prisma.investigation.findUnique({
      where: { id: payload.investigationId },
      select: {
        status: true,
        leaseExpiresAt: true,
        queuedOutboxEventId: true,
        attemptCount: true,
      },
    });

    if (
      latest &&
      latest.status === 'QUEUED' &&
      latest.attemptCount >= config.maxExecutionAttempts
    ) {
      logger.warn(logCtx, 'Investigation already reached max execution attempts; refusing claim');
      return { status: 'skipped', reason: 'max_attempts_reached' };
    }

    if (
      latest &&
      latest.status === 'RUNNING' &&
      latest.leaseExpiresAt &&
      latest.leaseExpiresAt >= now
    ) {
      logger.warn(
        logCtx,
        'Investigation is actively RUNNING under an unexpired lease; refusing silent completion',
      );
      throw new ActiveLeaseHeldError(payload.investigationId);
    }

    if (
      latest &&
      latest.status === 'QUEUED' &&
      latest.queuedOutboxEventId !== payload.outboxEventId
    ) {
      logger.info(logCtx, 'Stale investigation outbox event lost race to newer enqueue; skipping');
      return { status: 'skipped', reason: 'stale_outbox_event' };
    }

    logger.info(logCtx, 'Investigation already claimed or transitioned; skipping');
    return { status: 'skipped', reason: 'concurrent_claim' };
  }

  const evidenceTimeoutMs =
    config.evidenceTimeoutMs ?? DEFAULT_INVESTIGATION_WORKER_CONFIG.evidenceTimeoutMs ?? 60_000;
  const finalizationTxTimeoutMs =
    config.finalizationTxTimeoutMs ??
    DEFAULT_INVESTIGATION_WORKER_CONFIG.finalizationTxTimeoutMs ??
    15_000;

  const startedMs = Date.now();
  const abortController = new AbortController();
  const renewIntervalMs = options.leaseRenewIntervalMs ?? Math.max(50, Math.floor(leaseMs / 3));
  let leaseLost = false;
  let overallTimedOut = false;
  let timeoutPhase: 'LOCALIZATION' | 'EVIDENCE' = 'LOCALIZATION';
  let callerCancelled = false;
  let shutdownRequested = false;
  let finalized = false;
  let inFlightRenewal: Promise<void> | null = null;
  let heartbeatStopped = false;
  let evidenceTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

  const onExternalCancel = () => {
    if (finalized) return;
    callerCancelled = true;
    abortController.abort(
      new InvestigationProcessingError(
        'INVESTIGATION_CANCELLED',
        'Investigation cancelled',
        false,
        true,
      ),
    );
  };
  const onShutdown = () => {
    if (finalized) return;
    shutdownRequested = true;
    abortController.abort(
      new InvestigationProcessingError(
        'INVESTIGATION_WORKER_SHUTDOWN',
        'Worker shutting down gracefully',
        true,
        false,
      ),
    );
  };

  if (options.signal) {
    if (options.signal.aborted) {
      onExternalCancel();
    } else {
      options.signal.addEventListener('abort', onExternalCancel, { once: true });
    }
  }
  if (options.shutdownSignal) {
    if (options.shutdownSignal.aborted) {
      onShutdown();
    } else {
      options.shutdownSignal.addEventListener('abort', onShutdown, { once: true });
    }
  }

  const stopHeartbeat = () => {
    if (heartbeatStopped) return;
    heartbeatStopped = true;
    clearInterval(heartbeatTimer);
    clearTimeout(localizationTimeoutTimer);
    if (evidenceTimeoutTimer) {
      clearTimeout(evidenceTimeoutTimer);
      evidenceTimeoutTimer = null;
    }
    options.signal?.removeEventListener('abort', onExternalCancel);
    options.shutdownSignal?.removeEventListener('abort', onShutdown);
  };

  const localizationTimeoutTimer = setTimeout(() => {
    if (finalized) return;
    overallTimedOut = true;
    timeoutPhase = 'LOCALIZATION';
    abortController.abort(
      new InvestigationProcessingError(
        'INVESTIGATION_TIMEOUT',
        `Investigation exceeded localization timeout of ${config.localizationTimeoutMs}ms`,
        true,
      ),
    );
  }, config.localizationTimeoutMs);
  if (typeof localizationTimeoutTimer.unref === 'function') {
    localizationTimeoutTimer.unref();
  }

  const heartbeatTimer = setInterval(() => {
    if (heartbeatStopped || finalized || inFlightRenewal) {
      return;
    }
    inFlightRenewal = renewInvestigationLease(prisma, {
      investigationId: payload.investigationId,
      claimToken,
      leaseMs,
    })
      .then((renewed) => {
        if (!renewed && !finalized) {
          leaseLost = true;
          abortController.abort(new InvestigationFenceLostError());
        }
      })
      .catch((err) => {
        logger.warn(
          { ...logCtx, err: err instanceof Error ? err.message : 'Unknown lease renewal error' },
          'Failed to renew investigation lease heartbeat',
        );
      })
      .finally(() => {
        inFlightRenewal = null;
      });
  }, renewIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const drainAndStopHeartbeat = async () => {
    stopHeartbeat();
    if (inFlightRenewal) {
      await inFlightRenewal;
    }
  };

  const checkControlState = () => {
    if (leaseLost) {
      throw new InvestigationFenceLostError();
    }
    if (overallTimedOut) {
      if (timeoutPhase === 'EVIDENCE') {
        throw new InvestigationProcessingError(
          'EVIDENCE_TIMEOUT',
          `Investigation exceeded evidence timeout of ${evidenceTimeoutMs}ms`,
          true,
        );
      }
      throw new InvestigationProcessingError(
        'INVESTIGATION_TIMEOUT',
        `Investigation exceeded localization timeout of ${config.localizationTimeoutMs}ms`,
        true,
      );
    }
    if (shutdownRequested) {
      throw new InvestigationProcessingError(
        'INVESTIGATION_WORKER_SHUTDOWN',
        'Worker shutting down gracefully; re-queuing investigation',
        true,
        false,
      );
    }
    if (callerCancelled) {
      throw new InvestigationProcessingError(
        'INVESTIGATION_CANCELLED',
        'Investigation cancelled by caller',
        false,
        true,
      );
    }
  };

  try {
    checkControlState();

    const investigation = await prisma.investigation.findUnique({
      where: { id: payload.investigationId },
      select: {
        id: true,
        status: true,
        claimToken: true,
        attemptCount: true,
        symptoms: {
          orderBy: { ordinal: 'asc' },
          select: { id: true, ordinal: true, description: true },
        },
      },
    });

    if (
      !investigation ||
      investigation.status !== 'RUNNING' ||
      investigation.claimToken !== claimToken
    ) {
      throw new InvestigationFenceLostError();
    }

    const createLookup = options.deps?.createLookup ?? createPrismaLocalizationLookup;
    const runLocalization = options.deps?.localize ?? localizeInvestigationSymptoms;

    const localizationResult = await runLocalization(
      createLookup(prisma),
      {
        investigationId: payload.investigationId,
        repositoryId: payload.repositoryId,
        revisionId: payload.revisionId,
        indexId: payload.indexId,
        generationId: payload.generationId,
        generation: payload.generation,
        symptoms: investigation.symptoms,
      },
      {
        ...(config.budgets ? { budgets: config.budgets } : {}),
        signal: abortController.signal,
      },
    );

    checkControlState();

    // Step B — Fenced localization persistence (must precede evidence construction so persisted
    // localization IDs exist for verifyOwnershipAndScope and InvestigationEvidenceProvenance FKs).
    const symptomOrdinalById = new Map(investigation.symptoms.map((s) => [s.id, s.ordinal]));
    const persistedSeeds = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id
          FROM repository_indexes
          WHERE id = ${payload.indexId}
          FOR UPDATE
        `;

        const genRows = await tx.$queryRaw<
          Array<{
            id: string;
            indexId: string;
            revisionId: string;
            generation: number;
            status: string;
            retentionStatus: string;
          }>
        >`
          SELECT
            id,
            index_id AS "indexId",
            revision_id AS "revisionId",
            generation,
            status::text AS status,
            retention_status::text AS "retentionStatus"
          FROM repository_index_generations
          WHERE id = ${payload.generationId}
          FOR SHARE
        `;
        const gen = genRows[0];
        if (
          !gen ||
          gen.indexId !== payload.indexId ||
          gen.revisionId !== payload.revisionId ||
          gen.generation !== payload.generation ||
          gen.status !== 'COMPLETED' ||
          gen.retentionStatus !== 'RETAINED'
        ) {
          throw new InvestigationProcessingError(
            'GENERATION_NOT_AVAILABLE',
            `Pinned RepositoryIndexGeneration ${payload.generationId} is no longer COMPLETED and RETAINED`,
            false,
          );
        }

        const lockedInvRows = await tx.$queryRaw<
          Array<{ id: string; status: string; claimToken: string | null; leaseValid: boolean }>
        >`
          SELECT
            id,
            status::text AS status,
            claim_token AS "claimToken",
            (lease_expires_at IS NOT NULL AND lease_expires_at > NOW()) AS "leaseValid"
          FROM investigations
          WHERE id = ${payload.investigationId}
          FOR UPDATE
        `;
        const lockedInv = lockedInvRows[0];
        if (
          !lockedInv ||
          lockedInv.status !== 'RUNNING' ||
          lockedInv.claimToken !== claimToken ||
          !lockedInv.leaseValid
        ) {
          return null;
        }

        // Remove stale evidence & localizations from any prior incomplete attempt
        await tx.investigationEvidenceItem.deleteMany({
          where: { investigationId: payload.investigationId },
        });
        await tx.investigationLocalization.deleteMany({
          where: { investigationId: payload.investigationId },
        });

        const seedsWithIds: EvidenceSeedInput[] = [];
        const locRows = localizationResult.candidates.map((cand) => {
          const id = randomUUID();
          seedsWithIds.push({
            localizationId: id,
            symptomId: cand.symptomId,
            symptomOrdinal: symptomOrdinalById.get(cand.symptomId) ?? 0,
            localizationKey: cand.localizationKey,
            symbolId: cand.symbolId,
            filePath: cand.filePath,
            startLine: cand.startLine,
            startColumn: cand.startColumn,
            score: cand.score,
            certainty: cand.certainty,
          });
          return {
            id,
            investigationId: payload.investigationId,
            symptomId: cand.symptomId,
            indexId: payload.indexId,
            generation: payload.generation,
            symbolId: cand.symbolId,
            localizationKey: cand.localizationKey,
            filePath: cand.filePath,
            startLine: cand.startLine,
            startColumn: cand.startColumn,
            matchKind: cand.matchKind,
            score: cand.score,
            matchedToken: cand.matchedToken,
            certainty: cand.certainty,
            ambiguityReason: cand.ambiguityReason,
            truncated: cand.truncated,
            evidenceGroupIdsJson: [...cand.evidenceGroupIds].sort(),
          };
        });

        for (const batch of chunkArray(locRows, EVIDENCE_PERSISTENCE_BATCH_SIZE)) {
          await tx.investigationLocalization.createMany({ data: batch });
        }

        return seedsWithIds;
      },
      { maxWait: 5_000, timeout: finalizationTxTimeoutMs },
    );

    if (persistedSeeds === null) {
      throw new InvestigationFenceLostError();
    }

    clearTimeout(localizationTimeoutTimer);
    checkControlState();

    // Step C — Deterministic evidence construction outside database transactions
    evidenceTimeoutTimer = setTimeout(() => {
      if (finalized) return;
      overallTimedOut = true;
      timeoutPhase = 'EVIDENCE';
      abortController.abort(
        new InvestigationProcessingError(
          'EVIDENCE_TIMEOUT',
          `Investigation exceeded evidence timeout of ${evidenceTimeoutMs}ms`,
          true,
        ),
      );
    }, evidenceTimeoutMs);
    if (typeof evidenceTimeoutTimer.unref === 'function') {
      evidenceTimeoutTimer.unref();
    }

    const createEvLookup = options.deps?.createEvidenceLookup ?? createPrismaEvidenceLookup;
    const runBuildEvidence = options.deps?.buildEvidence ?? buildInvestigationEvidence;

    const evidenceResult: InvestigationEvidenceBuildResult = await runBuildEvidence(
      {
        investigationId: payload.investigationId,
        repositoryId: payload.repositoryId,
        revisionId: payload.revisionId,
        indexId: payload.indexId,
        generationId: payload.generationId,
        generation: payload.generation,
        claimToken,
        symptoms: investigation.symptoms,
        localizations: persistedSeeds,
      },
      createEvLookup(prisma),
      {
        ...(config.evidenceBudgets ? { budgets: config.evidenceBudgets } : {}),
        signal: abortController.signal,
      },
    );

    // Step D — Stop heartbeat, await in-flight renewal, check control state, then mark finalized
    await drainAndStopHeartbeat();
    checkControlState();
    finalized = true;

    const durationMs = Math.max(0, Date.now() - startedMs);
    const sortedExhaustedBudgets = [...localizationResult.exhaustedBudgets].sort();
    const sortedEvidenceExhaustedBudgets = [...evidenceResult.evidenceExhaustedBudgets].sort();

    const finalizedStatus = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id
          FROM repository_indexes
          WHERE id = ${payload.indexId}
          FOR UPDATE
        `;

        const genRows = await tx.$queryRaw<
          Array<{
            id: string;
            indexId: string;
            revisionId: string;
            generation: number;
            status: string;
            retentionStatus: string;
          }>
        >`
          SELECT
            id,
            index_id AS "indexId",
            revision_id AS "revisionId",
            generation,
            status::text AS status,
            retention_status::text AS "retentionStatus"
          FROM repository_index_generations
          WHERE id = ${payload.generationId}
          FOR SHARE
        `;
        const gen = genRows[0];
        if (
          !gen ||
          gen.indexId !== payload.indexId ||
          gen.revisionId !== payload.revisionId ||
          gen.generation !== payload.generation ||
          gen.status !== 'COMPLETED' ||
          gen.retentionStatus !== 'RETAINED'
        ) {
          throw new InvestigationProcessingError(
            'GENERATION_NOT_AVAILABLE',
            `Pinned RepositoryIndexGeneration ${payload.generationId} is no longer COMPLETED and RETAINED`,
            false,
          );
        }

        const lockedInvRows = await tx.$queryRaw<
          Array<{ id: string; status: string; claimToken: string | null; leaseValid: boolean }>
        >`
          SELECT
            id,
            status::text AS status,
            claim_token AS "claimToken",
            (lease_expires_at IS NOT NULL AND lease_expires_at > NOW()) AS "leaseValid"
          FROM investigations
          WHERE id = ${payload.investigationId}
          FOR UPDATE
        `;
        const lockedInv = lockedInvRows[0];
        if (
          !lockedInv ||
          lockedInv.status !== 'RUNNING' ||
          lockedInv.claimToken !== claimToken ||
          !lockedInv.leaseValid
        ) {
          return false;
        }

        // Delete any stale evidence rows safely before inserting the new graph
        await tx.investigationEvidenceItem.deleteMany({
          where: { investigationId: payload.investigationId },
        });

        const itemIdByEvidenceKey = new Map<string, string>();
        const itemRows = evidenceResult.items.map((item) => {
          const id = randomUUID();
          itemIdByEvidenceKey.set(item.evidenceKey, id);
          return {
            id,
            investigationId: payload.investigationId,
            indexId: payload.indexId,
            generation: payload.generation,
            evidenceKey: item.evidenceKey,
            itemKind: item.itemKind,
            factStatus: item.factStatus,
            attributionSummary: item.attributionSummary,
            hopDistance: item.hopDistance,
            relevanceScore: item.relevanceScore,
            label: item.label,
            filePath: item.filePath,
            externalPackage: item.externalPackage,
            symbolId: item.symbolId,
            diagnosticId: item.diagnosticId,
            fileOutcomeId: item.fileOutcomeId,
          };
        });

        for (const batch of chunkArray(itemRows, EVIDENCE_PERSISTENCE_BATCH_SIZE)) {
          await tx.investigationEvidenceItem.createMany({ data: batch });
        }

        const edgeRows = evidenceResult.edges.map((edge) => {
          const sourceItemId = itemIdByEvidenceKey.get(edge.sourceItemKey);
          const targetItemId = itemIdByEvidenceKey.get(edge.targetItemKey);
          if (!sourceItemId || !targetItemId) {
            throw new InvestigationProcessingError(
              'EVIDENCE_PERSISTENCE_INTEGRITY_ERROR',
              `Missing item ID mapping for evidence edge ${edge.edgeKey}`,
              false,
            );
          }
          return {
            id: randomUUID(),
            investigationId: payload.investigationId,
            indexId: payload.indexId,
            generation: payload.generation,
            edgeKey: edge.edgeKey,
            sourceItemId,
            targetItemId,
            relationType: edge.relationType,
            factStatus: edge.factStatus,
            directionFromSeed: edge.directionFromSeed,
            resolutionStatus: edge.resolutionStatus,
            resolutionReason: edge.resolutionReason,
            hopDistance: edge.hopDistance,
            symbolEdgeId: edge.symbolEdgeId,
            moduleEdgeId: edge.moduleEdgeId,
          };
        });

        for (const batch of chunkArray(edgeRows, EVIDENCE_PERSISTENCE_BATCH_SIZE)) {
          await tx.investigationEvidenceEdge.createMany({ data: batch });
        }

        const provenanceRows = evidenceResult.provenance.map((prov) => {
          const evidenceItemId = itemIdByEvidenceKey.get(prov.evidenceItemKey);
          if (!evidenceItemId) {
            throw new InvestigationProcessingError(
              'EVIDENCE_PERSISTENCE_INTEGRITY_ERROR',
              `Missing item ID mapping for evidence provenance ${prov.provenanceKey}`,
              false,
            );
          }
          return {
            id: randomUUID(),
            investigationId: payload.investigationId,
            indexId: payload.indexId,
            generation: payload.generation,
            evidenceItemId,
            symptomId: prov.symptomId,
            localizationId: prov.localizationId,
            provenanceKey: prov.provenanceKey,
            role: prov.role,
            attributionCertainty: prov.attributionCertainty,
            hopDistance: prov.hopDistance,
          };
        });

        for (const batch of chunkArray(provenanceRows, EVIDENCE_PERSISTENCE_BATCH_SIZE)) {
          await tx.investigationEvidenceProvenance.createMany({ data: batch });
        }

        if (options.deps?.onBeforeFinalizationCommit) {
          await options.deps.onBeforeFinalizationCommit(tx);
        }

        const updated = await tx.investigation.updateMany({
          where: {
            id: payload.investigationId,
            status: 'RUNNING',
            claimToken,
          },
          data: {
            status: 'COMPLETED',
            claimToken: null,
            leaseExpiresAt: null,
            queuedOutboxEventId: null,
            localizationOutcome: localizationResult.outcome,
            localizationTruncated: localizationResult.truncated,
            localizationExhaustedBudgetsJson: sortedExhaustedBudgets,
            evidenceStatus: evidenceResult.evidenceStatus,
            evidenceTruncated: evidenceResult.evidenceTruncated,
            evidenceExhaustedBudgetsJson: sortedEvidenceExhaustedBudgets,
            evidenceBuildDigest: evidenceResult.evidenceBuildDigest,
            errorCode: null,
            errorMessage: null,
            completedAt: new Date(),
            durationMs,
          },
        });

        return updated.count === 1;
      },
      { maxWait: 5_000, timeout: finalizationTxTimeoutMs },
    );

    if (!finalizedStatus) {
      logger.warn(logCtx, 'Investigation ownership lost before finalization; exiting cleanly');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    logger.info(
      {
        ...logCtx,
        outcome: localizationResult.outcome,
        truncated: localizationResult.truncated,
        candidateCount: localizationResult.candidates.length,
        evidenceStatus: evidenceResult.evidenceStatus,
        evidenceTruncated: evidenceResult.evidenceTruncated,
        evidenceItemCount: evidenceResult.items.length,
        evidenceEdgeCount: evidenceResult.edges.length,
        evidenceProvenanceCount: evidenceResult.provenance.length,
        durationMs,
      },
      'Completed deterministic investigation localization and evidence persistence',
    );

    return {
      status: 'completed',
      outcome: localizationResult.outcome,
      candidateCount: localizationResult.candidates.length,
      evidenceStatus: evidenceResult.evidenceStatus,
      evidenceItemCount: evidenceResult.items.length,
      evidenceEdgeCount: evidenceResult.edges.length,
      evidenceProvenanceCount: evidenceResult.provenance.length,
    };
  } catch (err) {
    finalized = true;
    await drainAndStopHeartbeat();

    if (leaseLost || err instanceof InvestigationFenceLostError) {
      logger.warn(logCtx, 'Investigation lease lost during execution; exiting without mutating DB');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    const current = await prisma.investigation.findUnique({
      where: { id: payload.investigationId },
      select: { status: true, claimToken: true, attemptCount: true, shutdownRequeueCount: true },
    });

    if (!current || current.status !== 'RUNNING' || current.claimToken !== claimToken) {
      logger.warn(logCtx, 'Investigation ownership changed before error handling; exiting cleanly');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    const isShutdown =
      shutdownRequested ||
      (err instanceof InvestigationProcessingError && err.code === 'INVESTIGATION_WORKER_SHUTDOWN');

    const isCancelled =
      !isShutdown &&
      (callerCancelled ||
        (err instanceof InvestigationProcessingError && err.cancelled) ||
        err instanceof LocalizationCancelledError ||
        (err instanceof EvidenceCancelledError && !overallTimedOut));

    const isRetryable =
      isShutdown ||
      (!isCancelled &&
        !(err instanceof UnrecoverableError) &&
        !(err instanceof LocalizationPinError) &&
        !(err instanceof EvidencePinError) &&
        !(err instanceof EvidenceIntegrityError) &&
        (!(err instanceof InvestigationProcessingError) || err.retryable));

    const errorCode =
      err instanceof InvestigationProcessingError ||
      err instanceof LocalizationPinError ||
      err instanceof EvidencePinError ||
      err instanceof EvidenceIntegrityError
        ? err.code
        : isShutdown
          ? 'INVESTIGATION_WORKER_SHUTDOWN'
          : isCancelled
            ? 'INVESTIGATION_CANCELLED'
            : overallTimedOut
              ? (timeoutPhase as 'LOCALIZATION' | 'EVIDENCE') === 'EVIDENCE'
                ? 'EVIDENCE_TIMEOUT'
                : 'INVESTIGATION_TIMEOUT'
              : 'INVESTIGATION_PROCESSING_ERROR';

    const message = (
      err instanceof Error ? err.message : 'Unknown investigation processing error'
    ).slice(0, 500);

    const maxAttempts = config.maxExecutionAttempts;
    const maxShutdownRequeues = config.maxShutdownRequeues;
    const shutdownLimitExhausted =
      isShutdown &&
      (current.shutdownRequeueCount >= maxShutdownRequeues || current.attemptCount >= maxAttempts);

    const effectiveErrorCode = shutdownLimitExhausted
      ? 'WORKER_SHUTDOWN_LIMIT_EXCEEDED'
      : errorCode;

    const isFinalAttempt =
      isCancelled || shutdownLimitExhausted || !isRetryable || current.attemptCount >= maxAttempts;

    const nextStatus = isCancelled ? 'CANCELLED' : isFinalAttempt ? 'FAILED' : 'QUEUED';
    const durationMs = Math.max(0, Date.now() - startedMs);

    if (nextStatus === 'QUEUED') {
      const nextOutboxEventId = randomUUID();
      const requeued = await prisma.$transaction(async (tx) => {
        const affected = isShutdown
          ? await tx.$executeRaw`
              UPDATE investigations
              SET
                status = 'QUEUED',
                claim_token = NULL,
                lease_expires_at = NULL,
                queued_outbox_event_id = ${nextOutboxEventId},
                shutdown_requeue_count = shutdown_requeue_count + 1,
                duration_ms = ${durationMs},
                error_code = ${effectiveErrorCode},
                error_message = ${message},
                updated_at = NOW()
              WHERE id = ${payload.investigationId}
                AND status = 'RUNNING'
                AND claim_token = ${claimToken}
                AND attempt_count < ${maxAttempts}
                AND shutdown_requeue_count < ${maxShutdownRequeues}
            `
          : await tx.$executeRaw`
              UPDATE investigations
              SET
                status = 'QUEUED',
                claim_token = NULL,
                lease_expires_at = NULL,
                queued_outbox_event_id = ${nextOutboxEventId},
                duration_ms = ${durationMs},
                error_code = ${effectiveErrorCode},
                error_message = ${message},
                updated_at = NOW()
              WHERE id = ${payload.investigationId}
                AND status = 'RUNNING'
                AND claim_token = ${claimToken}
                AND attempt_count < ${maxAttempts}
            `;
        if (affected !== 1) {
          return false;
        }
        await tx.outboxEvent.create({
          data: {
            id: nextOutboxEventId,
            eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
            aggregateType: 'Investigation',
            aggregateId: payload.investigationId,
            payload: OutboxInvestigationRequestedPayloadSchema.parse({
              schemaVersion: INVESTIGATION_CONTRACT_VERSION,
              investigationId: payload.investigationId,
              repositoryId: payload.repositoryId,
              revisionId: payload.revisionId,
              indexId: payload.indexId,
              generationId: payload.generationId,
              generation: payload.generation,
            }),
            status: 'PENDING',
          },
        });
        return true;
      });

      if (!requeued) {
        logger.warn(logCtx, 'Investigation ownership lost before retry requeue; exiting cleanly');
        return { status: 'skipped', reason: 'lease_lost' };
      }

      logger.warn(
        {
          ...logCtx,
          errorCode: effectiveErrorCode,
          attemptCount: current.attemptCount,
          shutdownRequeueCount: current.shutdownRequeueCount + (isShutdown ? 1 : 0),
          maxAttempts,
          maxShutdownRequeues,
          isShutdown,
          nextOutboxEventId,
          err: message,
        },
        'Requeued investigation for retry via transactional outbox',
      );
      return { status: 'requeued', reason: effectiveErrorCode };
    }

    const updated = await prisma.investigation.updateMany({
      where: {
        id: payload.investigationId,
        status: 'RUNNING',
        claimToken,
      },
      data: {
        status: nextStatus,
        claimToken: null,
        leaseExpiresAt: null,
        queuedOutboxEventId: null,
        completedAt: new Date(),
        durationMs,
        errorCode: effectiveErrorCode,
        errorMessage: message,
      },
    });

    if (updated.count !== 1) {
      logger.warn(logCtx, 'Investigation ownership lost before terminal update; exiting cleanly');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    logger.error(
      {
        ...logCtx,
        nextStatus,
        errorCode: effectiveErrorCode,
        attemptCount: current.attemptCount,
        shutdownRequeueCount: current.shutdownRequeueCount,
        maxAttempts,
        maxShutdownRequeues,
        err: message,
      },
      `Investigation transitioned to terminal ${nextStatus}`,
    );

    return {
      status: nextStatus === 'CANCELLED' ? 'cancelled' : 'failed',
      reason: effectiveErrorCode,
    };
  }
}
