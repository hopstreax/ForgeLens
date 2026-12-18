import { randomUUID } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  aggregateSemanticStatus,
  type AnalyzeResourceLimits,
  type AnalyzeSymbolsRequest,
  type AnalyzeSymbolsResponse,
  type AnalyzerVersionInfo,
  computeCombinedEffectiveVersionHash,
  DEFAULT_SEMANTIC_RESOURCE_LIMITS,
  INDEXING_CONTRACT_VERSION,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OutboxIndexingRequestedPayloadSchema,
  RepositoryIndexingJobPayloadSchema,
  type SemanticResourceLimits,
  type SemanticStatusUnitResult,
  type SemanticVersionInfo,
  type SupportedSourceLanguage,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { GitExecutionError } from '../git/git-exec.js';
import { resolveSnapshotPath } from '../git/snapshot-store.js';
import { AnalyzerClient, AnalyzerClientError } from '../indexing/analyzer-client.js';
import {
  buildBoundedBatches,
  computeBatchDigest,
  computeSplitBatchIndex,
  findSplitTreeConflict,
  getRootBatchStrideRange,
  isSupportedLanguage,
  orderSymbolsParentsFirst,
  type PlannableSourceFile,
  splitBatchDeterministically,
} from '../indexing/batch-planner.js';
import {
  cleanupGenerationChildRows,
  cleanupOldGenerations,
  markGenerationForPurge,
} from '../indexing/cleanup.js';
import { type GitBlobEntry, readGitBlobsBatch } from '../indexing/git-blob-reader.js';
import {
  runSemanticEnrichmentPhase,
  type RunSemanticSubprocessFn,
  SemanticFenceLostError,
  SemanticOrchestrationError,
} from '../semantic/semantic-orchestrator.js';
import { getSemanticAdapterVersionInfo } from '../semantic/subprocess-contracts.js';
import { SemanticSubprocessError } from '../semantic/subprocess-runner.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';

export interface IndexingWorkerConfig {
  snapshotStorageDir: string;
  batchMaxFiles: number;
  batchMaxBytes: number;
  indexingTimeoutMs: number;
  parseTimeoutMs: number;
  compilerTimeoutMs: number;
  maxFileBytes: number;
  maxAstNodes: number;
  compilerMaxOldSpaceMb: number;
  enableCompilerEnrichment: boolean;
  leaseMs: number;
  cleanupBatchSize: number;
  maxLocalRetries: number;
  maxExecutionAttempts: number;
  retryBackoffBaseMs: number;
}

export const DEFAULT_INDEXING_WORKER_CONFIG: IndexingWorkerConfig = {
  snapshotStorageDir: './data/snapshots',
  batchMaxFiles: 50,
  batchMaxBytes: 2_097_152,
  indexingTimeoutMs: 120_000,
  parseTimeoutMs: 5_000,
  compilerTimeoutMs: 5_000,
  maxFileBytes: 1_048_576,
  maxAstNodes: 500_000,
  compilerMaxOldSpaceMb: 256,
  enableCompilerEnrichment: false,
  leaseMs: 60_000,
  cleanupBatchSize: 500,
  maxLocalRetries: 2,
  maxExecutionAttempts: 3,
  retryBackoffBaseMs: 25,
};

export type IndexingErrorCode =
  | 'INVENTORY_NOT_COMPLETED'
  | 'SNAPSHOT_NOT_VERIFIED'
  | 'REVISION_MISMATCH'
  | 'BATCH_DIGEST_CONFLICT'
  | 'SPLIT_PLAN_CONFLICT'
  | 'INDEX_COUNT_MISMATCH'
  | 'INDEX_COMPLETION_INCOMPLETE'
  | 'INDEX_TIMEOUT'
  | 'INDEX_CANCELLED'
  | 'INDEX_PERSISTENCE_ERROR';

export class IndexingError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly cancelled: boolean;

  constructor(code: string, message: string, retryable: boolean, cancelled = false) {
    super(message);
    this.name = 'IndexingError';
    this.code = code;
    this.retryable = retryable;
    this.cancelled = cancelled;
  }
}

class IndexFenceLostError extends Error {
  constructor() {
    super('Indexing lease ownership lost');
    this.name = 'IndexFenceLostError';
  }
}

export interface IndexingAnalyzerPort {
  getVersion(options?: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<AnalyzerVersionInfo>;
  analyzeSymbols(
    request: AnalyzeSymbolsRequest,
    options: { expectedEffectiveVersionHash: string; signal?: AbortSignal },
  ): Promise<AnalyzeSymbolsResponse>;
}

export interface ProcessIndexingDeps {
  analyzerClient?: IndexingAnalyzerPort;
  getSemanticVersion?: () => SemanticVersionInfo;
  runSemanticSubprocess?: RunSemanticSubprocessFn;
  readBlobs?: (options: {
    repoPath: string;
    objectShas: readonly string[];
    maxBlobBytes: number;
    maxTotalBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<GitBlobEntry[]>;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProcessIndexingOptions {
  leaseMs?: number;
  leaseRenewIntervalMs?: number;
  now?: Date;
  /** Explicit run cancellation signal (transitions RUNNING -> CANCELLED). */
  signal?: AbortSignal;
  /** Graceful worker shutdown signal (transitions RUNNING -> QUEUED for retry). */
  shutdownSignal?: AbortSignal;
  config?: Partial<IndexingWorkerConfig>;
  deps?: ProcessIndexingDeps;
}

export interface ProcessIndexingOutcome {
  status: 'completed' | 'skipped' | 'requeued';
  reason?: string;
  nextOutboxEventId?: string;
  eligibleFileCount?: number;
  indexedFileCount?: number;
  abortedFileCount?: number;
  skippedFileCount?: number;
  symbolCount?: number;
  edgeCount?: number;
  symbolEdgeCount?: number;
  semanticProjectCount?: number;
  semanticFailedProjectCount?: number;
  semanticStatus?: 'FULL' | 'DEGRADED' | 'SKIPPED';
  diagnosticCount?: number;
  batchCount?: number;
}

export async function renewIndexLease(
  prisma: PrismaClient,
  input: {
    generationId: string;
    claimToken: string;
    leaseMs: number;
  },
): Promise<boolean> {
  if (typeof (prisma as { $executeRaw?: unknown }).$executeRaw === 'function') {
    const leaseSeconds = Math.max(1, Math.ceil(input.leaseMs / 1000));
    const affected = await prisma.$executeRaw`
      UPDATE repository_index_generations
      SET
        lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
        updated_at = NOW()
      WHERE id = ${input.generationId}
        AND status = 'RUNNING'
        AND claim_token = ${input.claimToken}
    `;
    return affected === 1;
  }

  const updated = await prisma.repositoryIndexGeneration.updateMany({
    where: {
      id: input.generationId,
      status: 'RUNNING',
      claimToken: input.claimToken,
    },
    data: {
      leaseExpiresAt: new Date(Date.now() + input.leaseMs),
    },
  });
  return updated.count === 1;
}

interface PendingOutcomeRecord {
  path: string;
  objectSha: string;
  language: SupportedSourceLanguage | null;
  status: 'SKIPPED_UNSUPPORTED' | 'SKIPPED_ENCODING' | 'FAILED_BLOB' | 'ABORTED';
  errorCode: string;
  errorMessage: string;
}

function classifyBlobFailure(err: GitExecutionError): {
  status: 'SKIPPED_ENCODING' | 'FAILED_BLOB';
  errorCode: string;
} {
  if (err.code === 'GIT_BLOB_INVALID_UTF8') {
    return { status: 'SKIPPED_ENCODING', errorCode: err.code };
  }
  return { status: 'FAILED_BLOB', errorCode: err.code };
}

function isSingleBlobNonRetryableError(err: unknown): err is GitExecutionError {
  if (!(err instanceof GitExecutionError)) return false;
  if (err.retryable) return false;
  return (
    err.code === 'GIT_BLOB_INVALID_UTF8' ||
    err.code === 'GIT_BLOB_MISSING' ||
    err.code === 'GIT_OBJECT_NOT_BLOB' ||
    err.code === 'GIT_BLOB_TOO_LARGE'
  );
}

function isAbortedFileDiagnostic(code: string, severity: string): boolean {
  if (severity !== 'ERROR') return false;
  const upper = code.toUpperCase();
  return (
    upper.includes('ABORT') ||
    upper.includes('TIMEOUT') ||
    upper.includes('LIMIT') ||
    upper.includes('OVERSIZED') ||
    upper.includes('TOO_LARGE') ||
    upper.includes('FAILED')
  );
}

async function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Loads the currently visible completed index generation for `(revisionId, analyzerVersion)` along with
 * generation-matched child rows.
 */
export async function findVisibleCompletedIndex(
  prisma: PrismaClient,
  revisionId: string,
  analyzerVersion: string,
) {
  const aggregate = await prisma.repositoryIndex.findUnique({
    where: {
      revisionId_analyzerVersion: {
        revisionId,
        analyzerVersion,
      },
    },
  });
  if (!aggregate || aggregate.currentGeneration === null) return null;

  const index = await prisma.repositoryIndexGeneration.findUnique({
    where: {
      indexId_generation: {
        indexId: aggregate.id,
        generation: aggregate.currentGeneration,
      },
    },
  });
  if (!index || index.status !== 'COMPLETED' || index.retentionStatus !== 'RETAINED') {
    return null;
  }

  const [symbols, edges, symbolEdges, semanticProjects, fileOutcomes, diagnostics, batches] =
    await Promise.all([
      prisma.repositorySymbol.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositoryModuleEdge.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositorySymbolEdge.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositorySemanticProject.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositoryIndexFileOutcome.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositoryIndexDiagnostic.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
      prisma.repositoryIndexBatch.findMany({
        where: { indexId: aggregate.id, generation: index.generation },
      }),
    ]);

  return {
    aggregate,
    index,
    symbols,
    edges,
    symbolEdges,
    semanticProjects,
    fileOutcomes,
    diagnostics,
    batches,
  };
}

export async function processRepositoryIndexing(
  job: Job<unknown>,
  prisma: PrismaClient,
  logger: Logger,
  options: ProcessIndexingOptions = {},
): Promise<ProcessIndexingOutcome> {
  const startedMs = Date.now();
  const parsed = RepositoryIndexingJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    logger.error(
      { jobId: job.id, issues: parsed.error.issues },
      'Invalid repository-indexing job payload',
    );
    throw new UnrecoverableError('Invalid repository-indexing job payload');
  }

  const config: IndexingWorkerConfig = {
    ...DEFAULT_INDEXING_WORKER_CONFIG,
    ...options.config,
  };
  const payload = parsed.data;
  const leaseMs = options.leaseMs ?? config.leaseMs;
  const readBlobs = options.deps?.readBlobs ?? readGitBlobsBatch;
  const sleep = options.deps?.sleep ?? defaultSleep;
  const analyzerClient =
    options.deps?.analyzerClient ?? new AnalyzerClient({ baseUrl: 'http://localhost:8000' });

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
    indexId: payload.indexId,
    generationId: payload.generationId,
    inventoryId: payload.inventoryId,
    revisionId: payload.revisionId,
    repositoryId: payload.repositoryId,
    analyzerVersion: payload.analyzerVersion,
    generation: payload.generation,
    eventId: payload.outboxEventId,
    claimToken,
  };

  const current = await prisma.repositoryIndexGeneration.findUnique({
    where: { id: payload.generationId },
  });

  if (
    !current ||
    current.indexId !== payload.indexId ||
    current.generation !== payload.generation
  ) {
    logger.warn(logCtx, 'RepositoryIndexGeneration record not found or mismatched; skipping job');
    return { status: 'skipped', reason: 'not_found' };
  }

  if (current.retentionStatus !== 'RETAINED') {
    logger.info(logCtx, 'RepositoryIndexGeneration is PURGING; skipping job');
    return { status: 'skipped', reason: 'purging' };
  }

  if (current.status === 'COMPLETED') {
    logger.info(logCtx, 'RepositoryIndexGeneration already COMPLETED; skipping duplicate job');
    return { status: 'skipped', reason: 'already_completed' };
  }

  if (current.status === 'CANCELLED') {
    logger.info(logCtx, 'RepositoryIndexGeneration is CANCELLED; skipping job');
    return { status: 'skipped', reason: 'cancelled' };
  }

  if (current.status === 'FAILED') {
    logger.info(logCtx, 'RepositoryIndexGeneration is FAILED; skipping job');
    return { status: 'skipped', reason: 'failed' };
  }

  if (current.status === 'QUEUED' && current.queuedOutboxEventId !== payload.outboxEventId) {
    logger.warn(
      { ...logCtx, authorizedOutboxEventId: current.queuedOutboxEventId },
      'Stale indexing outbox event; skipping superseded job',
    );
    return { status: 'skipped', reason: 'stale_outbox_event' };
  }

  const claimed = await prisma.repositoryIndexGeneration.updateMany({
    where: {
      id: payload.generationId,
      indexId: payload.indexId,
      generation: payload.generation,
      status: 'QUEUED',
      retentionStatus: 'RETAINED',
      queuedOutboxEventId: payload.outboxEventId,
    },
    data: {
      status: 'RUNNING',
      claimToken,
      leaseExpiresAt,
      queuedOutboxEventId: null,
      attemptCount: { increment: 1 },
      startedAt: current.startedAt ?? now,
    },
  });

  if (claimed.count === 0) {
    const latest = await prisma.repositoryIndexGeneration.findUnique({
      where: { id: payload.generationId },
    });

    if (
      latest &&
      latest.status === 'RUNNING' &&
      latest.generation === payload.generation &&
      latest.leaseExpiresAt &&
      latest.leaseExpiresAt >= now
    ) {
      logger.warn(
        logCtx,
        'RepositoryIndexGeneration is actively RUNNING under an unexpired lease; refusing silent completion',
      );
      throw new ActiveLeaseHeldError(payload.generationId);
    }

    if (
      latest &&
      latest.status === 'QUEUED' &&
      latest.queuedOutboxEventId !== payload.outboxEventId
    ) {
      logger.info(logCtx, 'Stale indexing outbox event lost race to newer enqueue; skipping');
      return { status: 'skipped', reason: 'stale_outbox_event' };
    }

    logger.info(logCtx, 'RepositoryIndexGeneration already claimed or transitioned; skipping');
    return { status: 'skipped', reason: 'concurrent_claim' };
  }

  const abortController = new AbortController();
  const renewIntervalMs = options.leaseRenewIntervalMs ?? Math.max(50, Math.floor(leaseMs / 3));
  let leaseLost = false;
  let overallTimedOut = false;
  let callerCancelled = false;
  let shutdownRequested = false;
  let finalized = false;
  let inFlightRenewal: Promise<void> | null = null;
  let heartbeatStopped = false;

  const onExternalCancel = () => {
    if (finalized) return;
    callerCancelled = true;
    abortController.abort(new IndexingError('INDEX_CANCELLED', 'Indexing cancelled', false, true));
  };
  const onShutdown = () => {
    if (finalized) return;
    shutdownRequested = true;
    abortController.abort(
      new IndexingError('INDEX_WORKER_SHUTDOWN', 'Worker shutting down gracefully', true, false),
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
    clearTimeout(overallTimeoutTimer);
    options.signal?.removeEventListener('abort', onExternalCancel);
    options.shutdownSignal?.removeEventListener('abort', onShutdown);
  };

  const drainAndStopHeartbeat = async (): Promise<void> => {
    stopHeartbeat();
    if (inFlightRenewal) {
      await inFlightRenewal.catch(() => undefined);
    }
  };

  const overallTimeoutTimer = setTimeout(() => {
    if (finalized) return;
    overallTimedOut = true;
    stopHeartbeat();
    logger.warn(logCtx, 'Indexing overall processing timeout exceeded; aborting');
    abortController.abort(
      new IndexingError(
        'INDEX_TIMEOUT',
        `Indexing exceeded timeout of ${config.indexingTimeoutMs}ms`,
        true,
      ),
    );
  }, config.indexingTimeoutMs);
  if (typeof overallTimeoutTimer.unref === 'function') {
    overallTimeoutTimer.unref();
  }

  const heartbeatTimer = setInterval(() => {
    if (heartbeatStopped || finalized || inFlightRenewal !== null || leaseLost) {
      return;
    }
    inFlightRenewal = renewIndexLease(prisma, {
      generationId: payload.generationId,
      claimToken,
      leaseMs,
    })
      .then((ok) => {
        if (heartbeatStopped || finalized) return;
        if (!ok) {
          leaseLost = true;
          stopHeartbeat();
          logger.warn(logCtx, 'Indexing lease renewal rejected (ownership lost); aborting');
          abortController.abort(new IndexFenceLostError());
        }
      })
      .catch((err) => {
        if (heartbeatStopped || finalized) return;
        leaseLost = true;
        stopHeartbeat();
        logger.error(
          { ...logCtx, err: err instanceof Error ? err.message : 'Unknown renewal error' },
          'Indexing lease renewal failed; aborting',
        );
        abortController.abort(new IndexFenceLostError());
      })
      .finally(() => {
        inFlightRenewal = null;
      });
  }, renewIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  const checkControlState = () => {
    if (overallTimedOut) {
      throw new IndexingError(
        'INDEX_TIMEOUT',
        `Indexing exceeded timeout of ${config.indexingTimeoutMs}ms`,
        true,
      );
    }
    if (shutdownRequested) {
      throw new IndexingError(
        'INDEX_WORKER_SHUTDOWN',
        'Worker shutting down gracefully; re-queuing indexing run',
        true,
        false,
      );
    }
    if (callerCancelled) {
      throw new IndexingError('INDEX_CANCELLED', 'Indexing cancelled by caller', false, true);
    }
    if (leaseLost) {
      throw new IndexFenceLostError();
    }
  };

  try {
    checkControlState();

    // 1. Verify completed inventory & VERIFIED snapshot
    const inventory = await prisma.repositoryInventory.findUnique({
      where: { id: payload.inventoryId },
    });
    if (!inventory || inventory.status !== 'COMPLETED') {
      throw new IndexingError(
        'INVENTORY_NOT_COMPLETED',
        `Inventory ${payload.inventoryId} is missing or not COMPLETED`,
        false,
      );
    }

    const revision = await prisma.repositoryRevision.findUnique({
      where: { id: payload.revisionId },
      include: { snapshot: true },
    });
    if (
      !revision ||
      revision.repositoryId !== payload.repositoryId ||
      revision.commitSha !== payload.commitSha
    ) {
      throw new IndexingError(
        'REVISION_MISMATCH',
        'Revision missing or does not match indexing job payload',
        false,
      );
    }
    if (!revision.snapshot || revision.snapshot.status !== 'VERIFIED') {
      throw new IndexingError(
        'SNAPSHOT_NOT_VERIFIED',
        `Snapshot for revision ${revision.id} is missing or not VERIFIED`,
        false,
      );
    }

    // 2. Discover & pin structural, semantic, and combined effective version identities before batch 0
    const versionInfo = await analyzerClient.getVersion({
      signal: abortController.signal,
    });
    const structuralVersionHash = versionInfo.effectiveVersionHash;
    const semanticVersionInfo = (
      options.deps?.getSemanticVersion ?? getSemanticAdapterVersionInfo
    )();
    const semanticVersionHash = semanticVersionInfo.semanticVersionHash;
    const combinedEffectiveVersionHash = computeCombinedEffectiveVersionHash({
      contractVersion: INDEXING_CONTRACT_VERSION,
      structuralVersionHash,
      semanticVersionHash,
      enableCompilerEnrichment: config.enableCompilerEnrichment,
    });

    if (
      current.effectiveVersionHash !== null &&
      (current.effectiveVersionHash !== combinedEffectiveVersionHash ||
        (current.structuralVersionHash !== null &&
          current.structuralVersionHash !== structuralVersionHash) ||
        (current.semanticVersionHash !== null &&
          current.semanticVersionHash !== semanticVersionHash))
    ) {
      throw new AnalyzerClientError(
        'ANALYZER_VERSION_MISMATCH',
        'Analyzer version changed from the pinned effectiveVersionHash for this run',
        { retryable: false, retryDisposition: 'NON_RETRYABLE' },
      );
    }

    if (current.effectiveVersionHash === null) {
      const pinned = await prisma.repositoryIndexGeneration.updateMany({
        where: {
          id: payload.generationId,
          status: 'RUNNING',
          claimToken,
        },
        data: {
          effectiveVersionHash: combinedEffectiveVersionHash,
          structuralVersionHash,
          semanticVersionHash,
        },
      });
      if (pinned.count !== 1) {
        throw new IndexFenceLostError();
      }
    }

    checkControlState();

    // 3. Load eligible inventory files in deterministic path order
    const inventoryFiles = await prisma.repositoryInventoryFile.findMany({
      where: {
        inventoryId: inventory.id,
        generation: inventory.generation,
        included: true,
      },
      orderBy: { path: 'asc' },
    });

    const supportedInventoryFiles: Array<{
      path: string;
      objectSha: string;
      language: SupportedSourceLanguage;
      sizeBytes: number | null;
    }> = [];
    const nonIndexedOutcomes: PendingOutcomeRecord[] = [];

    for (const file of inventoryFiles) {
      if (!isSupportedLanguage(file.language)) {
        nonIndexedOutcomes.push({
          path: file.path,
          objectSha: file.objectSha,
          language: null,
          status: 'SKIPPED_UNSUPPORTED',
          errorCode: 'UNSUPPORTED_LANGUAGE',
          errorMessage: `Language '${file.language ?? 'unknown'}' is not supported by analyzer ${payload.analyzerVersion}`,
        });
        continue;
      }
      supportedInventoryFiles.push({
        path: file.path,
        objectSha: file.objectSha,
        language: file.language,
        sizeBytes: file.sizeBytes,
      });
    }

    // 4. Read blobs from verified bare Git snapshot
    const bareRepoPath = resolveSnapshotPath(
      config.snapshotStorageDir,
      revision.snapshot.storageKey,
    );
    const plannableFiles: PlannableSourceFile[] = [];

    for (let i = 0; i < supportedInventoryFiles.length; i += config.batchMaxFiles) {
      checkControlState();
      const slice = supportedInventoryFiles.slice(i, i + config.batchMaxFiles);
      const uniqueShas = [...new Set(slice.map((f) => f.objectSha))];

      let blobMap = new Map<string, GitBlobEntry>();
      try {
        const blobs = await readBlobs({
          repoPath: bareRepoPath,
          objectShas: uniqueShas,
          maxBlobBytes: config.maxFileBytes,
          maxTotalBytes: Math.max(config.batchMaxBytes, config.maxFileBytes * 2),
          timeoutMs: config.indexingTimeoutMs,
          signal: abortController.signal,
        });
        blobMap = new Map(blobs.map((b) => [b.objectSha, b]));
      } catch (err) {
        if (err instanceof GitExecutionError && err.code === 'GIT_BLOB_READ_ABORTED') {
          throw new IndexingError('INDEX_CANCELLED', err.message, false, true);
        }
        if (!isSingleBlobNonRetryableError(err)) {
          throw err;
        }
        // Fall back to per-blob reads so only bad blobs fail/skip
        for (const f of slice) {
          if (blobMap.has(f.objectSha)) continue;
          try {
            const [single] = await readBlobs({
              repoPath: bareRepoPath,
              objectShas: [f.objectSha],
              maxBlobBytes: config.maxFileBytes,
              maxTotalBytes: config.maxFileBytes,
              timeoutMs: config.indexingTimeoutMs,
              signal: abortController.signal,
            });
            if (single) {
              blobMap.set(f.objectSha, single);
            }
          } catch (singleErr) {
            if (
              singleErr instanceof GitExecutionError &&
              singleErr.code === 'GIT_BLOB_READ_ABORTED'
            ) {
              throw new IndexingError('INDEX_CANCELLED', singleErr.message, false, true);
            }
            if (isSingleBlobNonRetryableError(singleErr)) {
              const classified = classifyBlobFailure(singleErr);
              nonIndexedOutcomes.push({
                path: f.path,
                objectSha: f.objectSha,
                language: f.language,
                status: classified.status,
                errorCode: classified.errorCode,
                errorMessage: singleErr.message.slice(0, 500),
              });
              continue;
            }
            throw singleErr;
          }
        }
      }

      for (const f of slice) {
        const blob = blobMap.get(f.objectSha);
        if (!blob) {
          continue;
        }
        plannableFiles.push({
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          content: blob.content,
          byteLength: blob.sizeBytes,
        });
      }
    }

    const limits: AnalyzeResourceLimits = {
      parseTimeoutMs: config.parseTimeoutMs,
      compilerTimeoutMs: config.compilerTimeoutMs,
      maxFileBytes: config.maxFileBytes,
      maxAstNodes: config.maxAstNodes,
      compilerMaxOldSpaceMb: config.compilerMaxOldSpaceMb,
    };

    // 5. Build bounded root batches and execute each using deterministic split-tree node indices
    const initialBatches = buildBoundedBatches(plannableFiles, {
      maxFiles: config.batchMaxFiles,
      maxBytes: config.batchMaxBytes,
    });

    const persistTerminalFileOutcome = async (
      rootIndex: number,
      nodeIndex: number,
      batchIndex: number,
      batchDigest: string,
      outcome: PendingOutcomeRecord,
    ): Promise<void> => {
      const strideRange = getRootBatchStrideRange(rootIndex);
      await prisma.$transaction(async (tx) => {
        const owned = await tx.repositoryIndexGeneration.updateMany({
          where: {
            id: payload.generationId,
            status: 'RUNNING',
            claimToken,
          },
          data: { updatedAt: new Date() },
        });
        if (owned.count !== 1) {
          throw new IndexFenceLostError();
        }

        const existingBatch = await tx.repositoryIndexBatch.findUnique({
          where: {
            indexId_generation_batchIndex: {
              indexId: payload.indexId,
              generation: payload.generation,
              batchIndex,
            },
          },
        });
        if (existingBatch) {
          if (existingBatch.batchDigest === batchDigest) {
            return;
          }
          throw new IndexingError(
            'BATCH_DIGEST_CONFLICT',
            `Batch digest conflict at index=${payload.indexId} gen=${payload.generation} batch=${batchIndex}`,
            false,
          );
        }

        const siblingBatches = await tx.repositoryIndexBatch.findMany({
          where: {
            indexId: payload.indexId,
            generation: payload.generation,
            batchIndex: { gte: strideRange.start, lte: strideRange.end },
          },
          select: { batchIndex: true },
        });
        const conflict = findSplitTreeConflict(
          siblingBatches.map((b) => b.batchIndex),
          rootIndex,
          nodeIndex,
        );
        if (conflict.hasAncestor || conflict.hasDescendant) {
          throw new IndexingError(
            'SPLIT_PLAN_CONFLICT',
            `Split-plan conflict at index=${payload.indexId} gen=${payload.generation} batch=${batchIndex} conflicts with batch=${conflict.conflictBatchIndex}`,
            false,
          );
        }

        await tx.repositoryIndexFileOutcome.create({
          data: {
            indexId: payload.indexId,
            generation: payload.generation,
            path: outcome.path,
            objectSha: outcome.objectSha,
            language: outcome.language,
            status: outcome.status,
            symbolCount: 0,
            edgeCount: 0,
            diagnosticCount: 1,
            errorCode: outcome.errorCode,
            errorMessage: outcome.errorMessage.slice(0, 500),
          },
        });

        await tx.repositoryIndexDiagnostic.create({
          data: {
            indexId: payload.indexId,
            generation: payload.generation,
            filePath: outcome.path,
            severity: 'ERROR',
            code: outcome.errorCode,
            message: outcome.errorMessage.slice(0, 500),
            startLine: null,
            startColumn: null,
            source: 'READER',
          },
        });

        await tx.repositoryIndexBatch.create({
          data: {
            indexId: payload.indexId,
            generation: payload.generation,
            batchIndex,
            batchDigest,
            fileCount: 1,
            symbolCount: 0,
            edgeCount: 0,
            diagnosticCount: 1,
            status: 'COMPLETED',
          },
        });
      });
    };

    const executeBatch = async (
      files: PlannableSourceFile[],
      rootIndex: number,
      nodeIndex: number,
    ): Promise<void> => {
      checkControlState();
      const batchIndex = computeSplitBatchIndex(rootIndex, nodeIndex);

      const batchDigest = computeBatchDigest({
        contractVersion: INDEXING_CONTRACT_VERSION,
        analyzerVersion: payload.analyzerVersion,
        effectiveVersionHash: structuralVersionHash,
        enableCompilerEnrichment: config.enableCompilerEnrichment,
        limits,
        files,
        configFiles: [],
      });

      // Exact replay check before contacting analyzer
      const preExisting = await prisma.repositoryIndexBatch.findUnique({
        where: {
          indexId_generation_batchIndex: {
            indexId: payload.indexId,
            generation: payload.generation,
            batchIndex,
          },
        },
      });
      if (preExisting) {
        if (preExisting.batchDigest === batchDigest) {
          logger.info(
            { ...logCtx, batchIndex, batchDigest },
            'Exact batch replay detected; skipping analyzer call',
          );
          return;
        }
        throw new IndexingError(
          'BATCH_DIGEST_CONFLICT',
          `Conflicting batch digest for index=${payload.indexId} gen=${payload.generation} batch=${batchIndex}`,
          false,
        );
      }

      // Split-plan consistency check: refuse mixing ancestors and descendants in the same root stride.
      // If descendants already exist for a multi-file node, follow the persisted split deterministically
      // without calling the analyzer for this ancestor node.
      const strideRange = getRootBatchStrideRange(rootIndex);
      const existingInStride = await prisma.repositoryIndexBatch.findMany({
        where: {
          indexId: payload.indexId,
          generation: payload.generation,
          batchIndex: { gte: strideRange.start, lte: strideRange.end },
        },
        select: { batchIndex: true },
      });
      const preConflict = findSplitTreeConflict(
        existingInStride.map((b) => b.batchIndex),
        rootIndex,
        nodeIndex,
      );
      if (preConflict.hasAncestor) {
        throw new IndexingError(
          'SPLIT_PLAN_CONFLICT',
          `Cannot execute split node ${batchIndex}; ancestor batch ${preConflict.conflictBatchIndex} already persisted`,
          false,
        );
      }
      if (preConflict.hasDescendant) {
        if (files.length > 1) {
          const [left, right] = splitBatchDeterministically(files);
          logger.info(
            { ...logCtx, rootIndex, nodeIndex, batchIndex },
            'Following persisted split-tree descendants without re-analyzing parent batch',
          );
          await executeBatch(left, rootIndex, nodeIndex * 2);
          await executeBatch(right, rootIndex, nodeIndex * 2 + 1);
          return;
        }
        throw new IndexingError(
          'SPLIT_PLAN_CONFLICT',
          `Cannot persist leaf batch ${batchIndex}; descendant batch ${preConflict.conflictBatchIndex} already persisted`,
          false,
        );
      }

      // Single file larger than maxFileBytes receives terminal ABORTED outcome without calling analyzer
      if (files.length === 1 && files[0]!.byteLength > config.maxFileBytes) {
        const f = files[0]!;
        await persistTerminalFileOutcome(rootIndex, nodeIndex, batchIndex, batchDigest, {
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          status: 'ABORTED',
          errorCode: 'ANALYZER_FILE_TOO_LARGE',
          errorMessage: `File byte length ${f.byteLength} exceeds maxFileBytes ${config.maxFileBytes}`,
        });
        return;
      }

      const request: AnalyzeSymbolsRequest = {
        contractVersion: INDEXING_CONTRACT_VERSION,
        revisionId: payload.revisionId,
        commitSha: payload.commitSha,
        indexId: payload.indexId,
        generation: payload.generation,
        analyzerVersion: payload.analyzerVersion,
        enableCompilerEnrichment: config.enableCompilerEnrichment,
        files: files.map((f) => ({
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          content: f.content,
        })),
        configFiles: [],
        limits,
      };

      let response: AnalyzeSymbolsResponse | null = null;
      let attempt = 0;

      while (true) {
        try {
          response = await analyzerClient.analyzeSymbols(request, {
            expectedEffectiveVersionHash: structuralVersionHash,
            signal: abortController.signal,
          });
          break;
        } catch (err) {
          if (err instanceof AnalyzerClientError) {
            if (err.retryDisposition === 'SPLIT_BATCH') {
              if (files.length > 1) {
                const [left, right] = splitBatchDeterministically(files);
                logger.warn(
                  {
                    ...logCtx,
                    rootIndex,
                    nodeIndex,
                    originalCount: files.length,
                    leftCount: left.length,
                    rightCount: right.length,
                  },
                  'Analyzer response exceeded byte cap; splitting batch deterministically',
                );
                await executeBatch(left, rootIndex, nodeIndex * 2);
                await executeBatch(right, rootIndex, nodeIndex * 2 + 1);
                return;
              }

              const single = files[0]!;
              await persistTerminalFileOutcome(rootIndex, nodeIndex, batchIndex, batchDigest, {
                path: single.path,
                objectSha: single.objectSha,
                language: single.language,
                status: 'ABORTED',
                errorCode: err.code,
                errorMessage: err.message,
              });
              return;
            }

            if (err.retryDisposition === 'RETRY_SAME_REQUEST' && attempt < config.maxLocalRetries) {
              attempt += 1;
              await sleep(config.retryBackoffBaseMs * 2 ** (attempt - 1));
              checkControlState();
              continue;
            }
          }
          throw err;
        }
      }

      // Derive per-file outcomes and verify counts match response.indexedFileCount
      const symbolsByFile = new Map<string, number>();
      const edgesByFile = new Map<string, number>();
      const diagsByFile = new Map<string, number>();
      const abortedByFile = new Map<string, { code: string; message: string }>();

      for (const s of response.symbols) {
        symbolsByFile.set(s.filePath, (symbolsByFile.get(s.filePath) ?? 0) + 1);
      }
      for (const e of response.moduleEdges) {
        edgesByFile.set(e.sourcePath, (edgesByFile.get(e.sourcePath) ?? 0) + 1);
      }
      for (const d of response.diagnostics) {
        diagsByFile.set(d.filePath, (diagsByFile.get(d.filePath) ?? 0) + 1);
        if (isAbortedFileDiagnostic(d.code, d.severity) && !abortedByFile.has(d.filePath)) {
          abortedByFile.set(d.filePath, { code: d.code, message: d.message });
        }
      }

      const fileOutcomes = files.map((f) => {
        const aborted = abortedByFile.get(f.path);
        const status = aborted ? ('ABORTED' as const) : ('INDEXED' as const);
        return {
          indexId: payload.indexId,
          generation: payload.generation,
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          status,
          symbolCount: symbolsByFile.get(f.path) ?? 0,
          edgeCount: edgesByFile.get(f.path) ?? 0,
          diagnosticCount: diagsByFile.get(f.path) ?? 0,
          errorCode: aborted?.code ?? null,
          errorMessage: aborted ? aborted.message.slice(0, 500) : null,
        };
      });

      const derivedIndexedCount = fileOutcomes.filter((o) => o.status === 'INDEXED').length;
      if (derivedIndexedCount !== response.indexedFileCount) {
        throw new IndexingError(
          'INDEX_COUNT_MISMATCH',
          `Analyzer reported indexedFileCount=${response.indexedFileCount} but derived ${derivedIndexedCount} INDEXED outcomes`,
          false,
        );
      }

      const orderedSymbols = orderSymbolsParentsFirst(response.symbols);

      // Persist batch ledger and all child records atomically with generation fencing
      await prisma.$transaction(async (tx) => {
        const owned = await tx.repositoryIndexGeneration.updateMany({
          where: {
            id: payload.generationId,
            status: 'RUNNING',
            claimToken,
          },
          data: { updatedAt: new Date() },
        });
        if (owned.count !== 1) {
          throw new IndexFenceLostError();
        }

        const existingBatch = await tx.repositoryIndexBatch.findUnique({
          where: {
            indexId_generation_batchIndex: {
              indexId: payload.indexId,
              generation: payload.generation,
              batchIndex,
            },
          },
        });
        if (existingBatch) {
          if (existingBatch.batchDigest === batchDigest) {
            return;
          }
          throw new IndexingError(
            'BATCH_DIGEST_CONFLICT',
            `Conflicting batch digest for index=${payload.indexId} gen=${payload.generation} batch=${batchIndex}`,
            false,
          );
        }

        const siblingBatches = await tx.repositoryIndexBatch.findMany({
          where: {
            indexId: payload.indexId,
            generation: payload.generation,
            batchIndex: { gte: strideRange.start, lte: strideRange.end },
          },
          select: { batchIndex: true },
        });
        const txConflict = findSplitTreeConflict(
          siblingBatches.map((b) => b.batchIndex),
          rootIndex,
          nodeIndex,
        );
        if (txConflict.hasAncestor || txConflict.hasDescendant) {
          throw new IndexingError(
            'SPLIT_PLAN_CONFLICT',
            `Split-plan conflict at index=${payload.indexId} gen=${payload.generation} batch=${batchIndex} conflicts with batch=${txConflict.conflictBatchIndex}`,
            false,
          );
        }

        if (fileOutcomes.length > 0) {
          await tx.repositoryIndexFileOutcome.createMany({ data: fileOutcomes });
        }

        if (orderedSymbols.length > 0) {
          await tx.repositorySymbol.createMany({
            data: orderedSymbols.map((s) => ({
              indexId: payload.indexId,
              generation: payload.generation,
              symbolId: s.symbolId,
              filePath: s.filePath,
              name: s.name,
              fullyQualifiedName: s.fullyQualifiedName,
              kind: s.kind,
              visibility: s.visibility,
              isExported: s.isExported,
              isDefaultExport: s.isDefaultExport,
              parentSymbolId: s.parentSymbolId,
              overloadIndex: s.overloadIndex,
              signature: s.signature,
              parametersJson: s.parameters,
              returnType: s.returnType,
              startLine: s.startLine,
              startColumn: s.startColumn,
              endLine: s.endLine,
              endColumn: s.endColumn,
              language: s.language,
              syntaxSource: s.syntaxSource,
              semanticSource: s.semanticSource,
            })),
          });
        }

        if (response.moduleEdges.length > 0) {
          await tx.repositoryModuleEdge.createMany({
            data: response.moduleEdges.map((e) => ({
              indexId: payload.indexId,
              generation: payload.generation,
              edgeKind: e.edgeKind,
              sourcePath: e.sourcePath,
              rawSpecifier: e.rawSpecifier,
              importedNames: e.importedNames,
              resolutionStatus: e.resolutionStatus,
              resolvedTargetPath: e.resolvedTargetPath,
              startLine: e.startLine,
              startColumn: e.startColumn,
              endLine: e.endLine,
              endColumn: e.endColumn,
              syntaxSource: e.syntaxSource,
              semanticSource: e.semanticSource,
            })),
          });
        }

        if (response.diagnostics.length > 0) {
          await tx.repositoryIndexDiagnostic.createMany({
            data: response.diagnostics.map((d) => ({
              indexId: payload.indexId,
              generation: payload.generation,
              filePath: d.filePath,
              severity: d.severity,
              code: d.code,
              message: d.message.slice(0, 1000),
              startLine: d.startLine,
              startColumn: d.startColumn,
              source: d.source,
            })),
          });
        }

        await tx.repositoryIndexBatch.create({
          data: {
            indexId: payload.indexId,
            generation: payload.generation,
            batchIndex,
            batchDigest,
            fileCount: files.length,
            symbolCount: orderedSymbols.length,
            edgeCount: response.moduleEdges.length,
            diagnosticCount: response.diagnostics.length,
            status: 'COMPLETED',
          },
        });
      });
    };

    for (let rootIndex = 0; rootIndex < initialBatches.length; rootIndex += 1) {
      await executeBatch(initialBatches[rootIndex]!, rootIndex, 1);
    }

    // 5b. Project-scoped TypeScript Compiler API semantic enrichment (runs only after
    // all structural batches complete and structural symbols are durable in PostgreSQL).
    const maxAttempts = config.maxExecutionAttempts;
    const currentAttempt = current.attemptCount + 1;
    const hasRemainingAttempts = currentAttempt < maxAttempts;

    let semanticProjectUnits: SemanticStatusUnitResult[] = [];
    if (config.enableCompilerEnrichment) {
      const semanticLimits: SemanticResourceLimits = {
        ...DEFAULT_SEMANTIC_RESOURCE_LIMITS,
        projectTimeoutMs:
          options.config?.compilerTimeoutMs ?? DEFAULT_SEMANTIC_RESOURCE_LIMITS.projectTimeoutMs,
        maxFileBytes: config.maxFileBytes,
        maxOldSpaceMb:
          options.config?.compilerMaxOldSpaceMb ?? DEFAULT_SEMANTIC_RESOURCE_LIMITS.maxOldSpaceMb,
      };
      const semanticResult = await runSemanticEnrichmentPhase({
        prisma,
        logger,
        indexId: payload.indexId,
        generationId: payload.generationId,
        generation: payload.generation,
        claimToken,
        bareRepoPath,
        semanticVersionHash,
        limits: semanticLimits,
        inventoryFiles: inventoryFiles.map((f) => ({
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          category: f.category,
          included: f.included,
          sizeBytes: f.sizeBytes,
        })),
        signal: abortController.signal,
        checkControlState,
        readBlobs,
        ...(options.deps?.runSemanticSubprocess
          ? { runSubprocess: options.deps.runSemanticSubprocess }
          : {}),
        sleep,
        maxLocalRetries: config.maxLocalRetries,
        retryBackoffBaseMs: config.retryBackoffBaseMs,
        hasRemainingAttempts,
      });
      semanticProjectUnits = semanticResult.projectUnits;
    }

    // 6. Finalize while heartbeat remains active so a slow finalization cannot expire its lease.
    // The finalization tx fences on (id, status='RUNNING', generation, claimToken), and
    // once committed we set `finalized = true` and drain any in-flight renewal cleanly.
    checkControlState();
    const durationMs = Math.max(0, Date.now() - startedMs);

    const summary = await prisma.$transaction(async (tx) => {
      // Global lock order: 1. RepositoryIndex aggregate -> 2. RepositoryIndexGeneration
      await tx.$queryRaw`
        SELECT id
        FROM repository_indexes
        WHERE id = ${payload.indexId}
        FOR UPDATE
      `;

      const owned = await tx.repositoryIndexGeneration.updateMany({
        where: {
          id: payload.generationId,
          status: 'RUNNING',
          claimToken,
        },
        data: { updatedAt: new Date() },
      });
      if (owned.count !== 1) {
        throw new IndexFenceLostError();
      }

      if (nonIndexedOutcomes.length > 0) {
        for (const o of nonIndexedOutcomes) {
          const existing = await tx.repositoryIndexFileOutcome.findUnique({
            where: {
              indexId_generation_path: {
                indexId: payload.indexId,
                generation: payload.generation,
                path: o.path,
              },
            },
          });
          if (!existing) {
            await tx.repositoryIndexFileOutcome.create({
              data: {
                indexId: payload.indexId,
                generation: payload.generation,
                path: o.path,
                objectSha: o.objectSha,
                language: o.language,
                status: o.status,
                symbolCount: 0,
                edgeCount: 0,
                diagnosticCount: 1,
                errorCode: o.errorCode,
                errorMessage: o.errorMessage.slice(0, 500),
              },
            });
            await tx.repositoryIndexDiagnostic.create({
              data: {
                indexId: payload.indexId,
                generation: payload.generation,
                filePath: o.path,
                severity: 'ERROR',
                code: o.errorCode,
                message: o.errorMessage.slice(0, 500),
                startLine: null,
                startColumn: null,
                source: 'READER',
              },
            });
          }
        }
      }

      const [
        outcomes,
        symbolCount,
        edgeCount,
        symbolEdgeCount,
        persistedSemanticProjects,
        diagnosticCount,
        batchCount,
      ] = await Promise.all([
        tx.repositoryIndexFileOutcome.findMany({
          where: { indexId: payload.indexId, generation: payload.generation },
          select: { status: true },
        }),
        tx.repositorySymbol.count({
          where: { indexId: payload.indexId, generation: payload.generation },
        }),
        tx.repositoryModuleEdge.count({
          where: { indexId: payload.indexId, generation: payload.generation },
        }),
        tx.repositorySymbolEdge.count({
          where: { indexId: payload.indexId, generation: payload.generation },
        }),
        tx.repositorySemanticProject.findMany({
          where: { indexId: payload.indexId, generation: payload.generation },
          select: {
            projectKey: true,
            status: true,
            failureReason: true,
            edgeCount: true,
          },
          orderBy: { projectKey: 'asc' },
        }),
        tx.repositoryIndexDiagnostic.count({
          where: { indexId: payload.indexId, generation: payload.generation },
        }),
        tx.repositoryIndexBatch.count({
          where: { indexId: payload.indexId, generation: payload.generation },
        }),
      ]);

      if (outcomes.length !== inventoryFiles.length) {
        throw new IndexingError(
          'INDEX_COMPLETION_INCOMPLETE',
          `Expected ${inventoryFiles.length} file outcomes but persisted ${outcomes.length}`,
          false,
        );
      }

      if (!config.enableCompilerEnrichment) {
        if (persistedSemanticProjects.length > 0 || symbolEdgeCount > 0) {
          throw new IndexingError(
            'INDEX_COMPLETION_INCOMPLETE',
            `Unexpected persisted semantic rows (${persistedSemanticProjects.length} projects, ${symbolEdgeCount} edges) while compiler enrichment is disabled`,
            false,
          );
        }
      } else {
        const expectedKeys = new Set(semanticProjectUnits.map((u) => u.key));
        const persistedKeys = new Set(persistedSemanticProjects.map((p) => p.projectKey));
        if (
          persistedSemanticProjects.length !== expectedKeys.size ||
          persistedKeys.size !== persistedSemanticProjects.length ||
          [...expectedKeys].some((k) => !persistedKeys.has(k)) ||
          [...persistedKeys].some((k) => !expectedKeys.has(k))
        ) {
          throw new IndexingError(
            'INDEX_COMPLETION_INCOMPLETE',
            `Expected ${expectedKeys.size} persisted semantic projects but found ${persistedSemanticProjects.length}`,
            false,
          );
        }

        const ledgerEdgeSum = persistedSemanticProjects.reduce((sum, p) => sum + p.edgeCount, 0);
        if (symbolEdgeCount !== ledgerEdgeSum) {
          throw new IndexingError(
            'INDEX_COUNT_MISMATCH',
            `Persisted symbolEdgeCount=${symbolEdgeCount} does not match semantic project ledger sum=${ledgerEdgeSum}`,
            false,
          );
        }
      }

      const indexedFileCount = outcomes.filter((o) => o.status === 'INDEXED').length;
      const abortedFileCount = outcomes.filter((o) => o.status === 'ABORTED').length;
      const skippedFileCount = outcomes.length - indexedFileCount - abortedFileCount;

      const authoritativeSemanticUnits: SemanticStatusUnitResult[] = config.enableCompilerEnrichment
        ? persistedSemanticProjects.map((p) => ({
            key: p.projectKey,
            status: p.status,
            failureReason: p.failureReason,
          }))
        : [];

      const aggregatedSemantic = aggregateSemanticStatus(authoritativeSemanticUnits, {
        enabled: config.enableCompilerEnrichment,
      });

      const updated = await tx.repositoryIndexGeneration.updateMany({
        where: {
          id: payload.generationId,
          status: 'RUNNING',
          claimToken,
        },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          queuedOutboxEventId: null,
          effectiveVersionHash: combinedEffectiveVersionHash,
          structuralVersionHash,
          semanticVersionHash,
          semanticStatus: aggregatedSemantic.semanticStatus,
          semanticFailureReason: aggregatedSemantic.semanticFailureReason,
          eligibleFileCount: inventoryFiles.length,
          indexedFileCount,
          abortedFileCount,
          skippedFileCount,
          symbolCount,
          edgeCount,
          symbolEdgeCount,
          semanticProjectCount: aggregatedSemantic.projectCount,
          semanticFailedProjectCount: aggregatedSemantic.failedProjectCount,
          diagnosticCount,
          durationMs,
          completedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      });
      if (updated.count !== 1) {
        throw new IndexFenceLostError();
      }

      await tx.repositoryIndex.updateMany({
        where: {
          id: payload.indexId,
          OR: [{ currentGeneration: null }, { currentGeneration: { lt: payload.generation } }],
        },
        data: {
          currentGenerationIndexId: payload.indexId,
          currentGeneration: payload.generation,
        },
      });

      return {
        eligibleFileCount: inventoryFiles.length,
        indexedFileCount,
        abortedFileCount,
        skippedFileCount,
        symbolCount,
        edgeCount,
        symbolEdgeCount,
        semanticProjectCount: aggregatedSemantic.projectCount,
        semanticFailedProjectCount: aggregatedSemantic.failedProjectCount,
        semanticStatus: aggregatedSemantic.semanticStatus,
        diagnosticCount,
        batchCount,
      };
    });

    // Mark finalized before draining heartbeat so any in-flight renewal returning false
    // after COMPLETED committed cannot falsely trigger lease-loss handling.
    finalized = true;
    await drainAndStopHeartbeat();

    // 7. Bounded, idempotent cleanup of old generations after COMPLETED is durable.
    // Any failure here is automatically retried by LeaseRecoverySweeper's durable sweeper.
    await cleanupOldGenerations(prisma, logger, {
      indexId: payload.indexId,
      keepGeneration: payload.generation,
      batchSize: config.cleanupBatchSize,
    }).catch((cleanupErr) => {
      logger.warn(
        {
          ...logCtx,
          err: cleanupErr instanceof Error ? cleanupErr.message : 'Unknown cleanup error',
        },
        'Old-generation cleanup deferred; durable cleanup sweeper will retry automatically',
      );
    });

    logger.info({ ...logCtx, ...summary, durationMs }, 'Completed repository indexing');
    return { status: 'completed', ...summary };
  } catch (err) {
    await drainAndStopHeartbeat();

    if (err instanceof IndexFenceLostError || err instanceof SemanticFenceLostError) {
      logger.warn(logCtx, 'Indexing ownership lost; exiting without mutating row');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    const rawMessage = err instanceof Error ? err.message : 'Unknown indexing error';
    const message = rawMessage
      .replaceAll(config.snapshotStorageDir, '<snapshot-root>')
      .slice(0, 500);

    const isShutdown =
      shutdownRequested || (err instanceof IndexingError && err.code === 'INDEX_WORKER_SHUTDOWN');

    const isCancelled =
      !isShutdown &&
      (callerCancelled ||
        (err instanceof IndexingError && err.cancelled) ||
        (err instanceof AnalyzerClientError && err.code === 'ANALYZER_CANCELLED') ||
        (err instanceof SemanticSubprocessError && err.code === 'SEMANTIC_CANCELLED') ||
        (err instanceof GitExecutionError && err.code === 'GIT_BLOB_READ_ABORTED'));

    const errorCode =
      err instanceof IndexingError ||
      err instanceof AnalyzerClientError ||
      err instanceof SemanticSubprocessError ||
      err instanceof SemanticOrchestrationError ||
      err instanceof GitExecutionError
        ? err.code
        : 'INDEX_PROCESSING_ERROR';

    const isRetryable =
      isShutdown ||
      (!isCancelled &&
        !(err instanceof UnrecoverableError) &&
        ((err instanceof IndexingError && err.retryable) ||
          (err instanceof AnalyzerClientError && err.retryDisposition === 'RETRY_SAME_REQUEST') ||
          (err instanceof SemanticSubprocessError && err.retryable) ||
          (err instanceof SemanticOrchestrationError && err.retryable) ||
          (err instanceof GitExecutionError && err.retryable)));

    const maxAttempts = config.maxExecutionAttempts;
    const currentAttempt = current.attemptCount + 1;
    const isFinalAttempt =
      !isShutdown && (isCancelled || !isRetryable || currentAttempt >= maxAttempts);

    const nextStatus = isCancelled ? 'CANCELLED' : isFinalAttempt ? 'FAILED' : 'QUEUED';

    if (nextStatus === 'QUEUED') {
      const nextOutboxEventId = randomUUID();
      const requeued = await prisma.$transaction(async (tx) => {
        const updated = await tx.repositoryIndexGeneration.updateMany({
          where: {
            id: payload.generationId,
            status: 'RUNNING',
            claimToken,
          },
          data: {
            status: 'QUEUED',
            claimToken: null,
            leaseExpiresAt: null,
            queuedOutboxEventId: nextOutboxEventId,
            durationMs: Math.max(0, Date.now() - startedMs),
            errorCode,
            errorMessage: message,
          },
        });
        if (updated.count !== 1) {
          return false;
        }
        await tx.outboxEvent.create({
          data: {
            id: nextOutboxEventId,
            eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
            aggregateType: 'RepositoryIndexGeneration',
            aggregateId: payload.generationId,
            payload: OutboxIndexingRequestedPayloadSchema.parse({
              schemaVersion: 'v1',
              indexId: payload.indexId,
              generationId: payload.generationId,
              repositoryId: payload.repositoryId,
              revisionId: payload.revisionId,
              commitSha: payload.commitSha,
              inventoryId: payload.inventoryId,
              generation: payload.generation,
              analyzerVersion: payload.analyzerVersion,
            }),
          },
        });
        return true;
      });

      if (!requeued) {
        logger.warn(logCtx, 'Indexing ownership lost before retry requeue; exiting cleanly');
        return { status: 'skipped', reason: 'lease_lost' };
      }

      logger.error(
        {
          ...logCtx,
          errorCode,
          nextStatus,
          currentAttempt,
          maxAttempts,
          isShutdown,
          isCancelled,
          isFinalAttempt,
          nextOutboxEventId,
          err: message,
        },
        isShutdown
          ? 'Repository indexing interrupted by graceful shutdown; returned to QUEUED for outbox retry'
          : 'Repository indexing failed transiently; returned to QUEUED for outbox retry',
      );

      return {
        status: 'requeued',
        reason: isShutdown ? 'shutdown' : errorCode,
        nextOutboxEventId,
      };
    }

    const terminalUpdated = await prisma.repositoryIndexGeneration.updateMany({
      where: {
        id: payload.generationId,
        status: 'RUNNING',
        claimToken,
      },
      data: {
        status: nextStatus,
        claimToken: null,
        leaseExpiresAt: null,
        queuedOutboxEventId: null,
        durationMs: Math.max(0, Date.now() - startedMs),
        errorCode,
        errorMessage: message,
        completedAt: new Date(),
      },
    });

    if (terminalUpdated.count === 1 && isFinalAttempt) {
      await markGenerationForPurge(prisma, {
        indexId: payload.indexId,
        generation: payload.generation,
      })
        .then((marked) => {
          if (marked !== 'marked' && marked !== 'already_purging') return;
          return cleanupGenerationChildRows(prisma, {
            indexId: payload.indexId,
            generation: payload.generation,
            batchSize: config.cleanupBatchSize,
            verifyParentEligibility: true,
          });
        })
        .catch((cleanupErr) => {
          logger.warn(
            {
              ...logCtx,
              err: cleanupErr instanceof Error ? cleanupErr.message : 'Unknown cleanup error',
            },
            'Terminal failure cleanup deferred; durable cleanup sweeper will retry automatically',
          );
        });
    }

    logger.error(
      {
        ...logCtx,
        errorCode,
        nextStatus,
        currentAttempt,
        maxAttempts,
        isShutdown,
        isCancelled,
        isFinalAttempt,
        err: message,
      },
      isCancelled ? 'Repository indexing cancelled' : 'Repository indexing failed terminally',
    );

    if (isFinalAttempt && !(err instanceof UnrecoverableError)) {
      throw new UnrecoverableError(message);
    }
    throw err;
  } finally {
    await drainAndStopHeartbeat();
  }
}
