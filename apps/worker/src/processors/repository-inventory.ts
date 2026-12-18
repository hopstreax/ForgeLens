import { randomUUID } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  DEFAULT_ANALYZER_VERSION,
  INDEXING_CONTRACT_VERSION,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OutboxIndexingRequestedPayloadSchema,
  RepositoryInventoryJobPayloadSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { GitExecutionError } from '../git/git-exec.js';
import { resolveSnapshotPath, verifyBareSnapshot } from '../git/snapshot-store.js';
import {
  classifyInventoryEntry,
  type ClassifiedInventoryEntry,
} from '../inventory/file-classifier.js';
import { enumerateGitTree, type ParsedGitTreeEntry } from '../inventory/tree-enumerator.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';

export interface InventoryWorkerConfig {
  snapshotStorageDir: string;
  inventoryMaxFiles: number;
  inventoryMaxFileBytes: number;
  inventoryMaxTotalEligibleBytes: number;
  inventoryMaxTreeOutputBytes: number;
  inventoryTimeoutMs: number;
  gitMaxSnapshotBytes: number;
  leaseMs: number;
  batchSize: number;
  enableAutoIndexing?: boolean;
  analyzerVersion?: string;
}

export const DEFAULT_INVENTORY_WORKER_CONFIG: InventoryWorkerConfig = {
  snapshotStorageDir: './data/snapshots',
  inventoryMaxFiles: 25_000,
  inventoryMaxFileBytes: 1_048_576,
  inventoryMaxTotalEligibleBytes: 52_428_800,
  inventoryMaxTreeOutputBytes: 8_388_608,
  inventoryTimeoutMs: 30_000,
  gitMaxSnapshotBytes: 268_435_456,
  leaseMs: 60_000,
  batchSize: 500,
  enableAutoIndexing: true,
  analyzerVersion: DEFAULT_ANALYZER_VERSION,
};

export interface ProcessInventoryOutcome {
  status: 'completed' | 'skipped' | 'failed';
  reason?: string;
  discoveredCount?: number;
  eligibleCount?: number;
  excludedCount?: number;
  totalEligibleBytes?: number;
}

export interface InventoryExecutionDeps {
  verifySnapshot?: (bareRepoPath: string, commitSha: string) => Promise<void>;
  enumerateTree?: (
    bareRepoPath: string,
    commitSha: string,
    signal: AbortSignal,
  ) => Promise<ParsedGitTreeEntry[]>;
}

export interface ProcessInventoryOptions {
  leaseMs?: number;
  leaseRenewIntervalMs?: number;
  now?: Date;
  config?: Partial<InventoryWorkerConfig>;
  deps?: InventoryExecutionDeps;
}

export async function renewInventoryLease(
  prisma: PrismaClient,
  input: {
    inventoryId: string;
    generation: number;
    claimToken: string;
    leaseMs: number;
  },
): Promise<boolean> {
  if (typeof (prisma as { $executeRaw?: unknown }).$executeRaw === 'function') {
    const leaseSeconds = Math.max(1, Math.ceil(input.leaseMs / 1000));
    const affected = await prisma.$executeRaw`
      UPDATE repository_inventories
      SET
        lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
        updated_at = NOW()
      WHERE id = ${input.inventoryId}
        AND status = 'PROCESSING'
        AND generation = ${input.generation}
        AND claim_token = ${input.claimToken}
    `;
    return affected === 1;
  }

  const updated = await prisma.repositoryInventory.updateMany({
    where: {
      id: input.inventoryId,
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

/**
 * Processes a BullMQ repository-inventory job:
 * 1. Claims QUEUED or expired PROCESSING row with claimToken & PostgreSQL NOW() lease.
 * 2. Validates VERIFIED RepositorySnapshot & bare Git object database.
 * 3. Enumerates tree via `git ls-tree -r -l -z` and classifies entries outside DB transactions.
 * 4. Stages RepositoryInventoryFile rows by generation in bounded batches.
 * 5. Purges prior generation rows and marks COMPLETED atomically in one transaction.
 */
export async function processRepositoryInventory(
  job: Job<unknown>,
  prisma: PrismaClient,
  logger: Logger,
  options: ProcessInventoryOptions = {},
): Promise<ProcessInventoryOutcome> {
  const startedMs = Date.now();
  const parsed = RepositoryInventoryJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    logger.error(
      { jobId: job.id, issues: parsed.error.issues },
      'Invalid repository-inventory job payload',
    );
    throw new UnrecoverableError('Invalid repository-inventory job payload');
  }

  const config: InventoryWorkerConfig = {
    ...DEFAULT_INVENTORY_WORKER_CONFIG,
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
    inventoryId: payload.inventoryId,
    revisionId: payload.revisionId,
    repositoryId: payload.repositoryId,
    inventoryVersion: payload.inventoryVersion,
    generation: payload.generation,
    eventId: payload.outboxEventId,
    claimToken,
  };

  const current = await prisma.repositoryInventory.findUnique({
    where: { id: payload.inventoryId },
  });

  if (!current) {
    logger.warn(logCtx, 'Inventory record not found; skipping job');
    return { status: 'skipped', reason: 'not_found' };
  }

  if (current.status === 'COMPLETED') {
    logger.info(logCtx, 'Inventory already COMPLETED; skipping duplicate job');
    return { status: 'skipped', reason: 'already_completed' };
  }

  if (current.generation !== payload.generation) {
    logger.warn(
      { ...logCtx, currentGeneration: current.generation },
      'Stale inventory job generation; skipping',
    );
    return { status: 'skipped', reason: 'stale_generation' };
  }

  const claimed = await prisma.repositoryInventory.updateMany({
    where: {
      id: payload.inventoryId,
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
      claimToken,
      leaseExpiresAt,
      attemptCount: { increment: 1 },
      startedAt: current.startedAt ?? now,
    },
  });

  if (claimed.count === 0) {
    const latest = await prisma.repositoryInventory.findUnique({
      where: { id: payload.inventoryId },
    });

    if (latest && latest.status === 'PROCESSING' && latest.generation === payload.generation) {
      logger.warn(
        logCtx,
        'Inventory is actively PROCESSING under an unexpired lease; refusing silent completion',
      );
      throw new ActiveLeaseHeldError(payload.inventoryId);
    }

    logger.info(logCtx, 'Inventory already claimed or transitioned; skipping');
    return { status: 'skipped', reason: 'concurrent_claim' };
  }

  const abortController = new AbortController();
  const renewIntervalMs = options.leaseRenewIntervalMs ?? Math.max(50, Math.floor(leaseMs / 3));
  let leaseLost = false;
  let overallTimedOut = false;
  let renewInFlight = false;
  let heartbeatStopped = false;

  const stopHeartbeat = () => {
    if (heartbeatStopped) return;
    heartbeatStopped = true;
    clearInterval(heartbeatTimer);
    clearTimeout(overallTimeoutTimer);
  };

  const overallTimeoutTimer = setTimeout(() => {
    overallTimedOut = true;
    stopHeartbeat();
    logger.warn(logCtx, 'Inventory overall processing timeout exceeded; aborting');
    abortController.abort(
      new GitExecutionError(
        'INVENTORY_TIMEOUT',
        `Inventory processing exceeded timeout of ${config.inventoryTimeoutMs}ms`,
        true,
      ),
    );
  }, config.inventoryTimeoutMs);
  if (typeof overallTimeoutTimer.unref === 'function') {
    overallTimeoutTimer.unref();
  }

  const heartbeatTimer = setInterval(() => {
    if (heartbeatStopped || renewInFlight || leaseLost) {
      return;
    }
    renewInFlight = true;
    void renewInventoryLease(prisma, {
      inventoryId: payload.inventoryId,
      generation: payload.generation,
      claimToken,
      leaseMs,
    })
      .then((ok) => {
        if (heartbeatStopped) return;
        if (!ok) {
          leaseLost = true;
          stopHeartbeat();
          logger.warn(logCtx, 'Inventory lease renewal rejected (ownership lost); aborting');
          abortController.abort(new Error('Inventory lease ownership lost'));
        }
      })
      .catch((err) => {
        if (heartbeatStopped) return;
        leaseLost = true;
        stopHeartbeat();
        logger.error(
          { ...logCtx, err: err instanceof Error ? err.message : 'Unknown renewal error' },
          'Inventory lease renewal failed; aborting',
        );
        abortController.abort(new Error('Inventory lease renewal failed'));
      })
      .finally(() => {
        renewInFlight = false;
      });
  }, renewIntervalMs);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  try {
    // 1. Validate revision & VERIFIED snapshot
    const revision = await prisma.repositoryRevision.findUnique({
      where: { id: payload.revisionId },
      include: { snapshot: true },
    });

    if (!revision) {
      throw new GitExecutionError(
        'REVISION_NOT_FOUND',
        `Revision ${payload.revisionId} was not found`,
        false,
      );
    }
    if (
      revision.repositoryId !== payload.repositoryId ||
      revision.commitSha !== payload.commitSha
    ) {
      throw new GitExecutionError(
        'REVISION_MISMATCH',
        'Revision repositoryId or commitSha does not match inventory payload',
        false,
      );
    }
    if (!revision.snapshot || revision.snapshot.status !== 'VERIFIED') {
      throw new GitExecutionError(
        'SNAPSHOT_NOT_VERIFIED',
        `Snapshot for revision ${revision.id} is missing or not VERIFIED`,
        false,
      );
    }

    const bareRepoPath = resolveSnapshotPath(
      config.snapshotStorageDir,
      revision.snapshot.storageKey,
    );

    if (options.deps?.verifySnapshot) {
      await options.deps.verifySnapshot(bareRepoPath, revision.commitSha);
    } else {
      await verifyBareSnapshot(
        bareRepoPath,
        revision.commitSha,
        {
          timeoutMs: config.inventoryTimeoutMs,
          maxOutputBytes: config.inventoryMaxTreeOutputBytes,
          signal: abortController.signal,
        },
        config.gitMaxSnapshotBytes,
      );
    }

    // 2. Enumerate tree & classify outside database transactions
    const treeEntries = options.deps?.enumerateTree
      ? await options.deps.enumerateTree(bareRepoPath, revision.commitSha, abortController.signal)
      : await enumerateGitTree(bareRepoPath, revision.commitSha, {
          maxFiles: config.inventoryMaxFiles,
          maxTreeOutputBytes: config.inventoryMaxTreeOutputBytes,
          timeoutMs: config.inventoryTimeoutMs,
          signal: abortController.signal,
        });

    const classified: ClassifiedInventoryEntry[] = [];
    let eligibleCount = 0;
    let excludedCount = 0;
    let totalEligibleBytes = 0;

    for (const entry of treeEntries) {
      const item = classifyInventoryEntry(entry, {
        maxFileBytes: config.inventoryMaxFileBytes,
      });
      classified.push(item);
      if (item.included) {
        eligibleCount += 1;
        totalEligibleBytes += item.sizeBytes ?? 0;
        if (totalEligibleBytes > config.inventoryMaxTotalEligibleBytes) {
          throw new GitExecutionError(
            'INVENTORY_TOTAL_BYTES_LIMIT_EXCEEDED',
            `Total eligible inventory bytes exceeded limit of ${config.inventoryMaxTotalEligibleBytes}`,
            false,
          );
        }
      } else {
        excludedCount += 1;
      }
    }

    if (overallTimedOut) {
      throw new GitExecutionError(
        'INVENTORY_TIMEOUT',
        `Inventory processing exceeded timeout of ${config.inventoryTimeoutMs}ms`,
        true,
      );
    }
    if (leaseLost || abortController.signal.aborted) {
      logger.warn(logCtx, 'Inventory lease lost before persistence; aborting');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    // 3. Stage files in bounded batches under current generation, fenced inside each tx
    for (let i = 0; i < classified.length; i += config.batchSize) {
      if (overallTimedOut) {
        throw new GitExecutionError(
          'INVENTORY_TIMEOUT',
          `Inventory processing exceeded timeout of ${config.inventoryTimeoutMs}ms`,
          true,
        );
      }
      if (leaseLost || abortController.signal.aborted) {
        logger.warn(logCtx, 'Inventory lease lost during batch staging; aborting');
        return { status: 'skipped', reason: 'lease_lost' };
      }

      const batch = classified.slice(i, i + config.batchSize);
      const batchCommitted = await prisma.$transaction(async (tx) => {
        const stillOwned = await tx.repositoryInventory.updateMany({
          where: {
            id: payload.inventoryId,
            status: 'PROCESSING',
            generation: payload.generation,
            claimToken,
          },
          data: {
            updatedAt: new Date(),
          },
        });
        if (stillOwned.count !== 1) {
          return false;
        }

        await tx.repositoryInventoryFile.createMany({
          data: batch.map((f) => ({
            inventoryId: payload.inventoryId,
            generation: payload.generation,
            path: f.path,
            objectSha: f.objectSha,
            objectType: f.objectType,
            fileMode: f.fileMode,
            sizeBytes: f.sizeBytes,
            isExecutable: f.isExecutable,
            language: f.language,
            category: f.category,
            included: f.included,
            exclusionReason: f.exclusionReason,
          })),
          skipDuplicates: true,
        });
        return true;
      });

      if (!batchCommitted) {
        logger.warn(logCtx, 'Inventory ownership lost during batch staging; aborting');
        return { status: 'skipped', reason: 'lease_lost' };
      }
    }

    if (overallTimedOut) {
      throw new GitExecutionError(
        'INVENTORY_TIMEOUT',
        `Inventory processing exceeded timeout of ${config.inventoryTimeoutMs}ms`,
        true,
      );
    }

    // 4. Fence COMPLETED transition FIRST and purge stale generation rows in the same atomic tx.
    // Throwing on fence failure guarantees Prisma rolls back any deleteMany/changes.
    const durationMs = Math.max(0, Date.now() - startedMs);
    stopHeartbeat();

    class InventoryFenceLostError extends Error {}
    let finalized = false;
    try {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.repositoryInventory.updateMany({
          where: {
            id: payload.inventoryId,
            status: 'PROCESSING',
            generation: payload.generation,
            claimToken,
          },
          data: {
            status: 'COMPLETED',
            claimToken: null,
            leaseExpiresAt: null,
            discoveredCount: classified.length,
            eligibleCount,
            excludedCount,
            totalEligibleBytes,
            durationMs,
            completedAt: new Date(),
            errorCode: null,
            errorMessage: null,
          },
        });

        if (updated.count !== 1) {
          throw new InventoryFenceLostError('Inventory fence lost during finalization');
        }

        await tx.repositoryInventoryFile.deleteMany({
          where: {
            inventoryId: payload.inventoryId,
            generation: { not: payload.generation },
          },
        });

        // Atomically create or reuse RepositoryIndex + RepositoryIndexGeneration + OutboxEvent.
        // If a COMPLETED generation already exists, reuse it conservatively (even if analyzer is offline).
        const enableAutoIndexing = config.enableAutoIndexing ?? true;
        const analyzerVersion = config.analyzerVersion ?? DEFAULT_ANALYZER_VERSION;
        if (
          enableAutoIndexing &&
          tx.repositoryIndex &&
          tx.repositoryIndexGeneration &&
          tx.outboxEvent
        ) {
          const indexIdempotencyKey = `${payload.revisionId}:${analyzerVersion}`;
          const existingIndex = await tx.repositoryIndex.findUnique({
            where: { idempotencyKey: indexIdempotencyKey },
          });

          if (!existingIndex) {
            const evtId = randomUUID();
            const createdIndex = await tx.repositoryIndex.create({
              data: {
                revisionId: payload.revisionId,
                analyzerVersion,
                idempotencyKey: indexIdempotencyKey,
                generationCounter: 1,
                currentGenerationIndexId: null,
                currentGeneration: null,
              },
            });

            const createdGeneration = await tx.repositoryIndexGeneration.create({
              data: {
                indexId: createdIndex.id,
                generation: 1,
                inventoryId: payload.inventoryId,
                revisionId: payload.revisionId,
                status: 'QUEUED',
                retentionStatus: 'RETAINED',
                queuedOutboxEventId: evtId,
                eligibleFileCount: eligibleCount,
              },
            });

            const indexPayload = OutboxIndexingRequestedPayloadSchema.parse({
              schemaVersion: INDEXING_CONTRACT_VERSION,
              indexId: createdIndex.id,
              generationId: createdGeneration.id,
              inventoryId: payload.inventoryId,
              revisionId: payload.revisionId,
              repositoryId: payload.repositoryId,
              commitSha: payload.commitSha,
              analyzerVersion,
              generation: 1,
            });

            await tx.outboxEvent.create({
              data: {
                id: evtId,
                eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
                aggregateType: 'RepositoryIndexGeneration',
                aggregateId: createdGeneration.id,
                payload: indexPayload,
                status: 'PENDING',
              },
            });
          } else if (existingIndex.currentGeneration === null) {
            const activeGen = await tx.repositoryIndexGeneration.findFirst({
              where: {
                indexId: existingIndex.id,
                status: { in: ['PENDING', 'QUEUED', 'RUNNING'] },
              },
              select: { id: true },
            });
            const latestGen = await tx.repositoryIndexGeneration.findFirst({
              where: { indexId: existingIndex.id },
              orderBy: { generation: 'desc' },
              select: { generation: true, status: true },
            });

            if (!activeGen && latestGen?.status === 'FAILED') {
              const nextGen = existingIndex.generationCounter + 1;
              const allocated = await tx.repositoryIndex.updateMany({
                where: {
                  id: existingIndex.id,
                  generationCounter: existingIndex.generationCounter,
                },
                data: {
                  generationCounter: nextGen,
                },
              });

              if (allocated.count === 1) {
                const evtId = randomUUID();
                const createdGeneration = await tx.repositoryIndexGeneration.create({
                  data: {
                    indexId: existingIndex.id,
                    generation: nextGen,
                    inventoryId: payload.inventoryId,
                    revisionId: payload.revisionId,
                    status: 'QUEUED',
                    retentionStatus: 'RETAINED',
                    queuedOutboxEventId: evtId,
                    supersededFromGeneration: latestGen.generation,
                    eligibleFileCount: eligibleCount,
                  },
                });

                const indexPayload = OutboxIndexingRequestedPayloadSchema.parse({
                  schemaVersion: INDEXING_CONTRACT_VERSION,
                  indexId: existingIndex.id,
                  generationId: createdGeneration.id,
                  inventoryId: payload.inventoryId,
                  revisionId: payload.revisionId,
                  repositoryId: payload.repositoryId,
                  commitSha: payload.commitSha,
                  analyzerVersion,
                  generation: nextGen,
                });

                await tx.outboxEvent.create({
                  data: {
                    id: evtId,
                    eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
                    aggregateType: 'RepositoryIndexGeneration',
                    aggregateId: createdGeneration.id,
                    payload: indexPayload,
                    status: 'PENDING',
                  },
                });
              }
            }
          }
        }
      });
      finalized = true;
    } catch (txErr) {
      if (txErr instanceof InventoryFenceLostError) {
        finalized = false;
      } else {
        throw txErr;
      }
    }

    if (!finalized) {
      logger.warn(logCtx, 'Inventory lease lost before final COMPLETED transition');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    logger.info(
      {
        ...logCtx,
        discoveredCount: classified.length,
        eligibleCount,
        excludedCount,
        totalEligibleBytes,
        durationMs,
      },
      'Completed deterministic repository inventory',
    );

    return {
      status: 'completed',
      discoveredCount: classified.length,
      eligibleCount,
      excludedCount,
      totalEligibleBytes,
    };
  } catch (err) {
    stopHeartbeat();
    const rawMessage = err instanceof Error ? err.message : 'Unknown inventory error';
    const message = rawMessage
      .replaceAll(config.snapshotStorageDir, '<snapshot-root>')
      .slice(0, 500);
    const errorCode = err instanceof GitExecutionError ? err.code : 'INVENTORY_PROCESSING_ERROR';
    const isNonRetryable =
      err instanceof UnrecoverableError || (err instanceof GitExecutionError && !err.retryable);

    const maxAttempts = job.opts?.attempts ?? 1;
    const currentAttempt = (job.attemptsMade ?? 0) + 1;
    const isFinalAttempt = isNonRetryable || currentAttempt >= maxAttempts;

    const nextStatus = isFinalAttempt ? 'FAILED' : 'QUEUED';

    await prisma.repositoryInventory.updateMany({
      where: {
        id: payload.inventoryId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        status: nextStatus,
        claimToken: null,
        leaseExpiresAt: null,
        durationMs: Math.max(0, Date.now() - startedMs),
        errorCode,
        errorMessage: message,
      },
    });

    logger.error(
      {
        ...logCtx,
        errorCode,
        currentAttempt,
        maxAttempts,
        isFinalAttempt,
        durationMs: Math.max(0, Date.now() - startedMs),
        err: message,
      },
      isFinalAttempt
        ? 'Repository inventory failed terminally'
        : 'Repository inventory failed transiently; returned to QUEUED for BullMQ retry',
    );

    if (isNonRetryable && !(err instanceof UnrecoverableError)) {
      throw new UnrecoverableError(message);
    }
    throw err;
  } finally {
    stopHeartbeat();
  }
}
