import { randomUUID } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  assertIngestionTransition,
  isTerminalIngestionStatus,
  OUTBOX_EVENT_INVENTORY_REQUESTED,
  OutboxInventoryRequestedPayloadSchema,
  REPOSITORY_CONTRACT_VERSION,
  RepositoryIngestionJobPayloadSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { assertSafeGitRemoteUrl, GitExecutionError, type GitExecOptions } from '../git/git-exec.js';
import { resolveGitRef, type ResolvedGitRef } from '../git/ref-resolver.js';
import {
  buildSnapshotStorageKey,
  ensureImmutableBareSnapshot,
  type EnsureSnapshotResult,
} from '../git/snapshot-store.js';

export interface ProcessIngestionOutcome {
  status: 'completed' | 'skipped' | 'failed';
  reason?: string;
  commitSha?: string;
  storageKey?: string;
}

export class ActiveLeaseHeldError extends Error {
  constructor(ingestionId: string) {
    super(`Ingestion ${ingestionId} is actively held by another worker lease`);
    this.name = 'ActiveLeaseHeldError';
  }
}

export interface IngestionWorkerConfig {
  snapshotStorageDir: string;
  gitFetchTimeoutMs: number;
  gitMaxOutputBytes: number;
  gitMaxSnapshotBytes: number;
  leaseMs: number;
  inventoryVersion: string;
}

export const DEFAULT_INGESTION_WORKER_CONFIG: IngestionWorkerConfig = {
  snapshotStorageDir: './data/snapshots',
  gitFetchTimeoutMs: 30_000,
  gitMaxOutputBytes: 2_097_152,
  gitMaxSnapshotBytes: 268_435_456,
  leaseMs: 60_000,
  inventoryVersion: '1.0.0',
};

export interface IngestionExecutionDeps {
  resolveRef?: (
    remoteUrl: string,
    requestedRef: string,
    execOptions: GitExecOptions,
  ) => Promise<ResolvedGitRef>;
  ensureSnapshot?: (options: {
    storageDir: string;
    repositoryId: string;
    remoteUrl: string;
    commitSha: string;
    resolvedRef: string;
    execOptions: GitExecOptions;
    maxSnapshotBytes: number;
    existingVerifiedInDb: boolean;
  }) => Promise<EnsureSnapshotResult>;
  assertSafeRemote?: (remoteUrl: string) => Promise<void>;
}

export interface ProcessIngestionOptions {
  leaseMs?: number;
  leaseRenewIntervalMs?: number;
  now?: Date;
  config?: Partial<IngestionWorkerConfig>;
  allowLocalFileForTesting?: boolean;
  deps?: IngestionExecutionDeps;
}

export async function renewIngestionLease(
  prisma: PrismaClient,
  input: {
    ingestionId: string;
    generation: number;
    claimToken: string;
    leaseMs: number;
  },
): Promise<boolean> {
  if (typeof (prisma as { $executeRaw?: unknown }).$executeRaw === 'function') {
    const leaseSeconds = Math.max(1, Math.ceil(input.leaseMs / 1000));
    const affected = await prisma.$executeRaw`
      UPDATE repository_ingestions
      SET
        lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
        updated_at = NOW()
      WHERE id = ${input.ingestionId}
        AND status = 'PROCESSING'
        AND generation = ${input.generation}
        AND claim_token = ${input.claimToken}
    `;
    return affected === 1;
  }

  const updated = await prisma.repositoryIngestion.updateMany({
    where: {
      id: input.ingestionId,
      status: 'PROCESSING',
      generation: input.generation,
      claimToken: input.claimToken,
    },
    data: {
      leaseExpiresAt: new Date(Date.now() + input.leaseMs),
    },
  });
  return updated.count === 1;
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

function sanitizeErrorMessage(raw: string, storageDir: string): string {
  return raw.replaceAll(storageDir, '<snapshot-root>').slice(0, 500);
}

async function findOrCreateRevision(
  prisma: PrismaClient,
  input: { repositoryId: string; commitSha: string; requestedRef: string },
) {
  const existing = await prisma.repositoryRevision.findUnique({
    where: {
      repositoryId_commitSha: {
        repositoryId: input.repositoryId,
        commitSha: input.commitSha,
      },
    },
  });
  if (existing) {
    return existing;
  }

  try {
    return await prisma.repositoryRevision.create({
      data: {
        repositoryId: input.repositoryId,
        commitSha: input.commitSha,
        requestedRef: input.requestedRef,
        snapshotStatus: 'FETCHING',
      },
    });
  } catch (err) {
    if (isPrismaUniqueConstraintError(err)) {
      const raced = await prisma.repositoryRevision.findUnique({
        where: {
          repositoryId_commitSha: {
            repositoryId: input.repositoryId,
            commitSha: input.commitSha,
          },
        },
      });
      if (raced) return raced;
    }
    throw err;
  }
}

/**
 * Processes a BullMQ repository-ingestion job:
 * 1. Claims QUEUED or expired PROCESSING row with claimToken & PostgreSQL NOW() lease.
 * 2. Resolves exact ref to immutable 40-char commit SHA (stage: RESOLVING_REF).
 * 3. Finds/creates RepositoryRevision and fetches immutable bare snapshot (stage: FETCHING).
 * 4. Verifies snapshot integrity & persists VERIFIED metadata (stage: VERIFYING_SNAPSHOT).
 * 5. Marks RepositoryIngestion COMPLETED only after verified snapshot persistence.
 */
export async function processRepositoryIngestion(
  job: Job<unknown>,
  prisma: PrismaClient,
  logger: Logger,
  options: ProcessIngestionOptions = {},
): Promise<ProcessIngestionOutcome> {
  const parsed = RepositoryIngestionJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    logger.error(
      { jobId: job.id, issues: parsed.error.issues },
      'Invalid repository-ingestion job payload',
    );
    throw new UnrecoverableError('Invalid repository-ingestion job payload');
  }

  const config: IngestionWorkerConfig = {
    ...DEFAULT_INGESTION_WORKER_CONFIG,
    ...options.config,
  };
  const payload = parsed.data;
  const leaseMs = options.leaseMs ?? config.leaseMs;

  let now = options.now;
  if (!now) {
    if (typeof (prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
      const rows = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      now = rows[0]?.now ?? new Date();
    } else {
      now = new Date();
    }
  }

  const claimToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const logCtx = {
    jobId: job.id,
    ingestionId: payload.ingestionId,
    repositoryId: payload.repositoryId,
    generation: payload.generation,
    eventId: payload.outboxEventId,
    claimToken,
  };

  const current = await prisma.repositoryIngestion.findUnique({
    where: { id: payload.ingestionId },
  });

  if (!current) {
    logger.warn(logCtx, 'Ingestion record not found; skipping job');
    return { status: 'skipped', reason: 'not_found' };
  }

  if (isTerminalIngestionStatus(current.status)) {
    logger.info(
      { ...logCtx, currentStatus: current.status },
      'Ingestion already terminal; skipping',
    );
    return { status: 'skipped', reason: 'terminal_state' };
  }

  if (current.generation !== payload.generation) {
    logger.warn(
      { ...logCtx, currentGeneration: current.generation },
      'Stale ingestion job generation; skipping',
    );
    return { status: 'skipped', reason: 'stale_generation' };
  }

  assertIngestionTransition('QUEUED', 'PROCESSING');

  const claimed = await prisma.repositoryIngestion.updateMany({
    where: {
      id: payload.ingestionId,
      generation: payload.generation,
      OR: [
        { status: 'QUEUED' },
        {
          status: 'PROCESSING',
          leaseExpiresAt: { lt: now },
        },
      ],
    },
    data: {
      status: 'PROCESSING',
      executionStage: 'RESOLVING_REF',
      claimToken,
      leaseExpiresAt,
      attemptCount: { increment: 1 },
      startedAt: current.startedAt ?? now,
    },
  });

  if (claimed.count === 0) {
    const latest = await prisma.repositoryIngestion.findUnique({
      where: { id: payload.ingestionId },
    });

    if (latest && latest.status === 'PROCESSING' && latest.generation === payload.generation) {
      logger.warn(
        logCtx,
        'Ingestion is actively PROCESSING under an unexpired lease; refusing silent completion',
      );
      throw new ActiveLeaseHeldError(payload.ingestionId);
    }

    logger.info(logCtx, 'Ingestion already claimed or transitioned; skipping');
    return { status: 'skipped', reason: 'concurrent_claim' };
  }

  let activeRevisionId: string | null = null;
  let activeStorageKey: string | null = null;

  const abortController = new AbortController();
  const renewIntervalMs = options.leaseRenewIntervalMs ?? Math.max(50, Math.floor(leaseMs / 3));
  let leaseLost = false;
  let renewInFlight = false;
  let heartbeatStopped = false;

  const stopHeartbeat = () => {
    if (heartbeatStopped) return;
    heartbeatStopped = true;
    clearInterval(heartbeatTimer);
  };

  const heartbeatTimer = setInterval(() => {
    if (heartbeatStopped || renewInFlight || leaseLost) {
      return;
    }
    renewInFlight = true;
    void renewIngestionLease(prisma, {
      ingestionId: payload.ingestionId,
      generation: payload.generation,
      claimToken,
      leaseMs,
    })
      .then((ok) => {
        if (heartbeatStopped) return;
        if (!ok) {
          leaseLost = true;
          stopHeartbeat();
          logger.warn(logCtx, 'Lease renewal rejected (ownership lost); aborting execution');
          abortController.abort(new Error('Worker lease ownership lost during execution'));
        }
      })
      .catch((err) => {
        if (heartbeatStopped) return;
        leaseLost = true;
        stopHeartbeat();
        logger.error(
          { ...logCtx, err: err instanceof Error ? err.message : 'Unknown renewal error' },
          'Lease renewal failed; aborting execution',
        );
        abortController.abort(new Error('Worker lease renewal failed'));
      })
      .finally(() => {
        renewInFlight = false;
      });
  }, renewIntervalMs);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  try {
    const repository = await prisma.repository.findUnique({
      where: { id: payload.repositoryId },
    });
    if (!repository) {
      throw new GitExecutionError(
        'REPOSITORY_NOT_FOUND',
        `Repository ${payload.repositoryId} was not found`,
        false,
      );
    }
    if (repository.provider !== 'GITHUB') {
      throw new GitExecutionError(
        'UNSUPPORTED_PROVIDER',
        `Unsupported repository provider: ${repository.provider}`,
        false,
      );
    }
    if (repository.status !== 'ACTIVE') {
      throw new GitExecutionError(
        'REPOSITORY_INACTIVE',
        `Repository ${repository.id} is not active (${repository.status})`,
        false,
      );
    }

    const assertRemote = options.deps?.assertSafeRemote ?? assertSafeGitRemoteUrl;
    if (!options.allowLocalFileForTesting) {
      await assertRemote(repository.canonicalUrl);
    }

    const execOptions: GitExecOptions = {
      timeoutMs: config.gitFetchTimeoutMs,
      maxOutputBytes: config.gitMaxOutputBytes,
      signal: abortController.signal,
      ...(options.allowLocalFileForTesting !== undefined
        ? { allowLocalFileForTesting: options.allowLocalFileForTesting }
        : {}),
    };

    // Stage 1: Resolve requested ref to immutable commit SHA
    const resolveRefFn = options.deps?.resolveRef ?? resolveGitRef;
    const resolved = await resolveRefFn(repository.canonicalUrl, payload.requestedRef, execOptions);

    const revision = await findOrCreateRevision(prisma, {
      repositoryId: repository.id,
      commitSha: resolved.commitSha,
      requestedRef: payload.requestedRef,
    });
    activeRevisionId = revision.id;

    // Advance execution stage to FETCHING (fenced by claimToken & generation)
    const stageFetch = await prisma.repositoryIngestion.updateMany({
      where: {
        id: payload.ingestionId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        revisionId: revision.id,
        executionStage: 'FETCHING',
      },
    });
    if (stageFetch.count === 0) {
      logger.warn(logCtx, 'Ingestion lease lost before FETCHING stage');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    // Stage 2: Fetch or reuse immutable bare snapshot
    const storageKey = buildSnapshotStorageKey(repository.id, resolved.commitSha);
    activeStorageKey = storageKey;

    const existingSnapshot = await prisma.repositorySnapshot.findUnique({
      where: { revisionId: revision.id },
    });
    const existingVerifiedInDb = existingSnapshot?.status === 'VERIFIED';

    if (!existingSnapshot) {
      try {
        await prisma.repositorySnapshot.create({
          data: {
            revisionId: revision.id,
            status: 'FETCHING',
            storageKey,
            objectFormat: 'sha1',
          },
        });
      } catch (err) {
        if (!isPrismaUniqueConstraintError(err)) throw err;
      }
    }

    const ensureSnapshotFn = options.deps?.ensureSnapshot ?? ensureImmutableBareSnapshot;
    const snapshotResult = await ensureSnapshotFn({
      storageDir: config.snapshotStorageDir,
      repositoryId: repository.id,
      remoteUrl: repository.canonicalUrl,
      commitSha: resolved.commitSha,
      resolvedRef: resolved.resolvedRef,
      execOptions,
      maxSnapshotBytes: config.gitMaxSnapshotBytes,
      existingVerifiedInDb,
    });

    if (leaseLost || abortController.signal.aborted) {
      logger.warn(logCtx, 'Lease lost before snapshot verification persistence; aborting');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    // Stage 3: Verify & persist snapshot + revision + ingestion completion
    const stageVerify = await prisma.repositoryIngestion.updateMany({
      where: {
        id: payload.ingestionId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        executionStage: 'VERIFYING_SNAPSHOT',
      },
    });
    if (stageVerify.count === 0 || leaseLost || abortController.signal.aborted) {
      logger.warn(logCtx, 'Ingestion lease lost before VERIFYING_SNAPSHOT stage');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    stopHeartbeat();
    assertIngestionTransition('PROCESSING', 'COMPLETED');

    const finalizeTx = async (tx: PrismaClient): Promise<boolean> => {
      await tx.repositorySnapshot.update({
        where: { revisionId: revision.id },
        data: {
          status: 'VERIFIED',
          storageKey: snapshotResult.storageKey,
          objectFormat: snapshotResult.objectFormat,
          verifiedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      });

      await tx.repositoryRevision.update({
        where: { id: revision.id },
        data: {
          snapshotStatus: 'COMPLETED',
          snapshotError: null,
          completedAt: new Date(),
        },
      });

      const completed = await tx.repositoryIngestion.updateMany({
        where: {
          id: payload.ingestionId,
          status: 'PROCESSING',
          generation: payload.generation,
          claimToken,
        },
        data: {
          status: 'COMPLETED',
          executionStage: null,
          claimToken: null,
          leaseExpiresAt: null,
          completedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      });

      if (completed.count === 0) {
        return false;
      }

      // Atomically create or reuse RepositoryInventory and emit OutboxEvent
      const inventoryIdempotencyKey = `${revision.id}:${config.inventoryVersion}`;
      const existingInv = await tx.repositoryInventory.findUnique({
        where: { idempotencyKey: inventoryIdempotencyKey },
      });

      if (!existingInv) {
        const createdInv = await tx.repositoryInventory.create({
          data: {
            revisionId: revision.id,
            inventoryVersion: config.inventoryVersion,
            idempotencyKey: inventoryIdempotencyKey,
            status: 'QUEUED',
            generation: 1,
          },
        });

        const invPayload = OutboxInventoryRequestedPayloadSchema.parse({
          schemaVersion: REPOSITORY_CONTRACT_VERSION,
          inventoryId: createdInv.id,
          revisionId: revision.id,
          repositoryId: repository.id,
          commitSha: resolved.commitSha,
          inventoryVersion: config.inventoryVersion,
          generation: createdInv.generation,
        });

        await tx.outboxEvent.create({
          data: {
            eventType: OUTBOX_EVENT_INVENTORY_REQUESTED,
            aggregateType: 'RepositoryInventory',
            aggregateId: createdInv.id,
            payload: invPayload,
            status: 'PENDING',
          },
        });
      } else if (existingInv.status === 'FAILED') {
        const nextGen = existingInv.generation + 1;
        const retried = await tx.repositoryInventory.updateMany({
          where: {
            id: existingInv.id,
            status: 'FAILED',
            generation: existingInv.generation,
          },
          data: {
            status: 'QUEUED',
            generation: nextGen,
            errorCode: null,
            errorMessage: null,
          },
        });

        if (retried.count === 1) {
          const invPayload = OutboxInventoryRequestedPayloadSchema.parse({
            schemaVersion: REPOSITORY_CONTRACT_VERSION,
            inventoryId: existingInv.id,
            revisionId: revision.id,
            repositoryId: repository.id,
            commitSha: resolved.commitSha,
            inventoryVersion: config.inventoryVersion,
            generation: nextGen,
          });

          await tx.outboxEvent.create({
            data: {
              eventType: OUTBOX_EVENT_INVENTORY_REQUESTED,
              aggregateType: 'RepositoryInventory',
              aggregateId: existingInv.id,
              payload: invPayload,
              status: 'PENDING',
            },
          });
        }
      }

      return true;
    };

    const committed =
      typeof (prisma as { $transaction?: unknown }).$transaction === 'function'
        ? await prisma.$transaction((tx) => finalizeTx(tx as unknown as PrismaClient))
        : await finalizeTx(prisma);

    if (!committed) {
      logger.warn(logCtx, 'Ingestion lease lost or state changed before completion');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    logger.info(
      {
        ...logCtx,
        commitSha: resolved.commitSha,
        storageKey: snapshotResult.storageKey,
        reusedSnapshot: snapshotResult.reused,
      },
      'Completed commit-pinned repository snapshot ingestion',
    );
    return {
      status: 'completed',
      commitSha: resolved.commitSha,
      storageKey: snapshotResult.storageKey,
    };
  } catch (err) {
    stopHeartbeat();
    const rawMessage = err instanceof Error ? err.message : 'Unknown ingestion error';
    const message = sanitizeErrorMessage(rawMessage, config.snapshotStorageDir);
    const errorCode = err instanceof GitExecutionError ? err.code : 'INGESTION_PROCESSING_ERROR';
    const isNonRetryable =
      err instanceof UnrecoverableError || (err instanceof GitExecutionError && !err.retryable);

    const maxAttempts = job.opts?.attempts ?? 1;
    const currentAttempt = (job.attemptsMade ?? 0) + 1;
    const isFinalAttempt = isNonRetryable || currentAttempt >= maxAttempts;

    const nextStatus = isFinalAttempt ? 'FAILED' : 'QUEUED';
    assertIngestionTransition('PROCESSING', nextStatus);

    await prisma.repositoryIngestion.updateMany({
      where: {
        id: payload.ingestionId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        status: nextStatus,
        executionStage: null,
        claimToken: null,
        leaseExpiresAt: null,
        errorCode,
        errorMessage: message,
      },
    });

    if (isFinalAttempt && activeRevisionId && activeStorageKey) {
      await prisma.repositorySnapshot.updateMany({
        where: {
          revisionId: activeRevisionId,
          status: { not: 'VERIFIED' },
        },
        data: {
          status: 'FAILED',
          errorCode,
          errorMessage: message,
        },
      });
    }

    logger.error(
      { ...logCtx, errorCode, currentAttempt, maxAttempts, isFinalAttempt, err: message },
      isFinalAttempt
        ? 'Repository ingestion failed terminally'
        : 'Repository ingestion failed transiently; returned to QUEUED for BullMQ retry',
    );

    if (isNonRetryable && !(err instanceof UnrecoverableError)) {
      throw new UnrecoverableError(message);
    }
    throw err;
  } finally {
    stopHeartbeat();
  }
}
