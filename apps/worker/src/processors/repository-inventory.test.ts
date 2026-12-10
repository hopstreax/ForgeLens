import { describe, expect, it } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';
import type { InventoryStatus } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { GitExecutionError } from '../git/git-exec.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';
import { processRepositoryInventory } from './repository-inventory.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const REV_ID = '55555555-5555-4555-8555-555555555555';
const INV_ID = '77777777-7777-4777-8777-777777777777';
const COMMIT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

interface MemoryInventory {
  id: string;
  revisionId: string;
  inventoryVersion: string;
  idempotencyKey: string;
  status: InventoryStatus;
  generation: number;
  attemptCount: number;
  claimToken: string | null;
  leaseExpiresAt: Date | null;
  discoveredCount: number;
  eligibleCount: number;
  excludedCount: number;
  totalEligibleBytes: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
}

function createMockInventoryPrisma(options?: {
  initial?: Partial<MemoryInventory>;
  snapshotStatus?: string | null;
  revisionSha?: string;
}) {
  let inv: MemoryInventory = {
    id: INV_ID,
    revisionId: REV_ID,
    inventoryVersion: '1.0.0',
    idempotencyKey: `${REV_ID}:1.0.0`,
    status: 'QUEUED',
    generation: 1,
    attemptCount: 0,
    claimToken: null,
    leaseExpiresAt: null,
    discoveredCount: 0,
    eligibleCount: 0,
    excludedCount: 0,
    totalEligibleBytes: 0,
    errorCode: null,
    errorMessage: null,
    startedAt: null,
    completedAt: null,
    ...options?.initial,
  };

  let stagedFiles: Array<{ generation: number; path: string }> = [
    { generation: 0, path: 'stale-from-prev-gen.ts' },
  ];

  const delegate = {
    repositoryInventory: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        inv.id === where.id ? { ...inv } : null,
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id: string;
          status?: InventoryStatus;
          generation: number;
          claimToken?: string;
          OR?: Array<{ status: InventoryStatus; leaseExpiresAt?: { lt: Date } }>;
        };
        data: Record<string, unknown>;
      }) => {
        if (inv.id !== where.id || inv.generation !== where.generation) return { count: 0 };
        if (where.claimToken !== undefined && inv.claimToken !== where.claimToken) {
          return { count: 0 };
        }
        if (where.status !== undefined && inv.status !== where.status) return { count: 0 };
        if (where.OR) {
          const ok = where.OR.some((c) => {
            if (inv.status !== c.status) return false;
            if (c.leaseExpiresAt?.lt) {
              return (
                inv.leaseExpiresAt !== null &&
                inv.leaseExpiresAt.getTime() < c.leaseExpiresAt.lt.getTime()
              );
            }
            return true;
          });
          if (!ok) return { count: 0 };
        }

        const nextAttempt =
          typeof data['attemptCount'] === 'object' &&
          data['attemptCount'] !== null &&
          'increment' in data['attemptCount']
            ? inv.attemptCount + (data['attemptCount'] as { increment: number }).increment
            : inv.attemptCount;
        inv = { ...inv, ...data, attemptCount: nextAttempt } as MemoryInventory;
        return { count: 1 };
      },
    },
    repositoryRevision: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === REV_ID
          ? {
              id: REV_ID,
              repositoryId: REPO_ID,
              commitSha: options?.revisionSha ?? COMMIT_SHA,
              snapshot:
                options?.snapshotStatus === null
                  ? null
                  : {
                      id: '66666666-6666-4666-8666-666666666666',
                      revisionId: REV_ID,
                      status: options?.snapshotStatus ?? 'VERIFIED',
                      storageKey: `repos/${REPO_ID}/${COMMIT_SHA}.git`,
                    },
            }
          : null,
    },
    repositoryInventoryFile: {
      createMany: async ({ data }: { data: Array<{ generation: number; path: string }> }) => {
        stagedFiles.push(...data.map((d) => ({ generation: d.generation, path: d.path })));
        return { count: data.length };
      },
      deleteMany: async ({
        where,
      }: {
        where: { inventoryId: string; generation: { not: number } };
      }) => {
        const before = stagedFiles.length;
        stagedFiles = stagedFiles.filter((f) => f.generation === where.generation.not);
        return { count: before - stagedFiles.length };
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const invSnapshot = { ...inv };
      const filesSnapshot = stagedFiles.map((f) => ({ ...f }));
      try {
        return await fn(delegate);
      } catch (err) {
        inv = invSnapshot;
        stagedFiles = filesSnapshot;
        throw err;
      }
    },
  };

  return {
    prisma: delegate as unknown as PrismaClient,
    getInventory: () => inv,
    setInventory: (next: MemoryInventory) => {
      inv = next;
    },
    getStagedFiles: () => stagedFiles,
    setStagedFiles: (next: Array<{ generation: number; path: string }>) => {
      stagedFiles = next;
    },
  };
}

function makeJob(overrides?: {
  attemptsMade?: number;
  attempts?: number;
  generation?: number;
}): Job<unknown> {
  return {
    id: 'inv-job-1',
    attemptsMade: overrides?.attemptsMade ?? 0,
    opts: { attempts: overrides?.attempts ?? 3 },
    data: {
      schemaVersion: 'v1',
      inventoryId: INV_ID,
      revisionId: REV_ID,
      repositoryId: REPO_ID,
      commitSha: COMMIT_SHA,
      inventoryVersion: '1.0.0',
      generation: overrides?.generation ?? 1,
      outboxEventId: '88888888-8888-4888-8888-888888888888',
    },
  } as unknown as Job<unknown>;
}

describe('processRepositoryInventory', () => {
  const logger = createLogger({ service: 'worker-test', env: 'test' });

  it('completes inventory, stages files in batches, purges stale generation rows, and records metrics', async () => {
    const { prisma, getInventory, getStagedFiles } = createMockInventoryPrisma();

    const outcome = await processRepositoryInventory(makeJob(), prisma, logger, {
      config: { batchSize: 1 },
      deps: {
        verifySnapshot: async () => {},
        enumerateTree: async () => [
          {
            path: 'src/index.ts',
            objectSha: COMMIT_SHA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 250,
            isExecutable: false,
          },
          {
            path: 'node_modules/x/index.js',
            objectSha: COMMIT_SHA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 900,
            isExecutable: false,
          },
        ],
      },
    });

    expect(outcome).toEqual({
      status: 'completed',
      discoveredCount: 2,
      eligibleCount: 1,
      excludedCount: 1,
      totalEligibleBytes: 250,
    });
    expect(getInventory().status).toBe('COMPLETED');
    expect(getStagedFiles()).toEqual([
      { generation: 1, path: 'src/index.ts' },
      { generation: 1, path: 'node_modules/x/index.js' },
    ]);
  });

  it('skips duplicate job delivery when inventory is already COMPLETED and rejects stale generations', async () => {
    const { prisma: completedPrisma } = createMockInventoryPrisma({
      initial: { status: 'COMPLETED' },
    });
    expect(await processRepositoryInventory(makeJob(), completedPrisma, logger)).toEqual({
      status: 'skipped',
      reason: 'already_completed',
    });

    const { prisma: stalePrisma } = createMockInventoryPrisma({
      initial: { status: 'QUEUED', generation: 2 },
    });
    expect(
      await processRepositoryInventory(makeJob({ generation: 1 }), stalePrisma, logger),
    ).toEqual({
      status: 'skipped',
      reason: 'stale_generation',
    });
  });

  it('recovers expired PROCESSING lease and refuses early redelivery under active lease', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const { prisma: activePrisma } = createMockInventoryPrisma({
      initial: {
        status: 'PROCESSING',
        claimToken: 'active-tok',
        leaseExpiresAt: new Date('2026-12-10T12:01:00Z'),
      },
    });
    await expect(
      processRepositoryInventory(makeJob(), activePrisma, logger, { now }),
    ).rejects.toThrow(ActiveLeaseHeldError);

    const { prisma: expiredPrisma, getInventory } = createMockInventoryPrisma({
      initial: {
        status: 'PROCESSING',
        attemptCount: 1,
        claimToken: 'crashed-tok',
        leaseExpiresAt: new Date('2026-12-10T11:58:00Z'),
      },
    });
    const recovered = await processRepositoryInventory(makeJob(), expiredPrisma, logger, {
      now,
      deps: {
        verifySnapshot: async () => {},
        enumerateTree: async () => [],
      },
    });
    expect(recovered.status).toBe('completed');
    expect(getInventory().attemptCount).toBe(2);
  });

  it('fails terminally when snapshot is missing/unverified, SHA mismatches, or total eligible bytes exceed limit', async () => {
    const { prisma: noSnapPrisma, getInventory: getNoSnap } = createMockInventoryPrisma({
      snapshotStatus: null,
    });
    await expect(processRepositoryInventory(makeJob(), noSnapPrisma, logger)).rejects.toThrow(
      UnrecoverableError,
    );
    expect(getNoSnap().status).toBe('FAILED');
    expect(getNoSnap().errorCode).toBe('SNAPSHOT_NOT_VERIFIED');

    const { prisma: mismatchPrisma, getInventory: getMismatch } = createMockInventoryPrisma({
      revisionSha: 'b'.repeat(40),
    });
    await expect(processRepositoryInventory(makeJob(), mismatchPrisma, logger)).rejects.toThrow(
      UnrecoverableError,
    );
    expect(getMismatch().errorCode).toBe('REVISION_MISMATCH');

    const { prisma: limitPrisma, getInventory: getLimit } = createMockInventoryPrisma();
    await expect(
      processRepositoryInventory(makeJob(), limitPrisma, logger, {
        config: { inventoryMaxTotalEligibleBytes: 100 },
        deps: {
          verifySnapshot: async () => {},
          enumerateTree: async () => [
            {
              path: 'src/big.ts',
              objectSha: COMMIT_SHA,
              objectType: 'BLOB',
              fileMode: '100644',
              sizeBytes: 200,
              isExecutable: false,
            },
          ],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);
    expect(getLimit().status).toBe('FAILED');
    expect(getLimit().errorCode).toBe('INVENTORY_TOTAL_BYTES_LIMIT_EXCEEDED');
  });

  it('returns to QUEUED on transient failure and retries cleanly', async () => {
    const { prisma, getInventory } = createMockInventoryPrisma();

    await expect(
      processRepositoryInventory(makeJob({ attemptsMade: 0, attempts: 3 }), prisma, logger, {
        deps: {
          verifySnapshot: async () => {
            throw new GitExecutionError('GIT_TIMEOUT', 'Timed out', true);
          },
        },
      }),
    ).rejects.toThrow('Timed out');
    expect(getInventory().status).toBe('QUEUED');

    const ok = await processRepositoryInventory(
      makeJob({ attemptsMade: 1, attempts: 3 }),
      prisma,
      logger,
      {
        deps: {
          verifySnapshot: async () => {},
          enumerateTree: async () => [],
        },
      },
    );
    expect(ok.status).toBe('completed');
    expect(getInventory().attemptCount).toBe(2);
  });

  it('transitions to FAILED when BullMQ retries are exhausted', async () => {
    const { prisma, getInventory } = createMockInventoryPrisma();

    await expect(
      processRepositoryInventory(makeJob({ attemptsMade: 1, attempts: 2 }), prisma, logger, {
        deps: {
          verifySnapshot: async () => {
            throw new GitExecutionError('GIT_TIMEOUT', 'Final timeout', true);
          },
        },
      }),
    ).rejects.toThrow('Final timeout');
    expect(getInventory().status).toBe('FAILED');
  });

  it('fences stale worker batch writes and rolls back finalization when generation 2 has completed', async () => {
    const { prisma, getInventory, setInventory, getStagedFiles, setStagedFiles } =
      createMockInventoryPrisma();

    // Intercept createMany to simulate Worker B (gen 2) completing right after Worker A's batch 1
    const origCreateMany = (
      prisma as unknown as {
        repositoryInventoryFile: {
          createMany: (args: unknown) => Promise<{ count: number }>;
        };
      }
    ).repositoryInventoryFile.createMany;

    let batchCalls = 0;
    (
      prisma as unknown as {
        repositoryInventoryFile: {
          createMany: (args: unknown) => Promise<{ count: number }>;
        };
      }
    ).repositoryInventoryFile.createMany = async (args: unknown) => {
      batchCalls += 1;
      const res = await origCreateMany(args);
      if (batchCalls === 1) {
        // Worker B recovers and completes generation 2
        setInventory({
          ...getInventory(),
          status: 'COMPLETED',
          generation: 2,
          claimToken: null,
          leaseExpiresAt: null,
          discoveredCount: 2,
        });
        setStagedFiles([
          ...getStagedFiles(),
          { generation: 2, path: 'gen2-a.ts' },
          { generation: 2, path: 'gen2-b.ts' },
        ]);
      }
      return res;
    };

    const outcome = await processRepositoryInventory(makeJob({ generation: 1 }), prisma, logger, {
      config: { batchSize: 1 },
      deps: {
        verifySnapshot: async () => {},
        enumerateTree: async () => [
          {
            path: 'gen1-a.ts',
            objectSha: COMMIT_SHA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 100,
            isExecutable: false,
          },
          {
            path: 'gen1-b.ts',
            objectSha: COMMIT_SHA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 100,
            isExecutable: false,
          },
        ],
      },
    });

    expect(outcome).toEqual({ status: 'skipped', reason: 'lease_lost' });
    // Batch 2 was never written, and generation 2 rows + COMPLETED status remain intact
    expect(getInventory().status).toBe('COMPLETED');
    expect(getInventory().generation).toBe(2);
    expect(getStagedFiles().filter((f) => f.generation === 2)).toHaveLength(2);
    expect(getStagedFiles().some((f) => f.path === 'gen1-b.ts')).toBe(false);
  });

  it('enforces overall INVENTORY_TIMEOUT_MS across slow processing without marking COMPLETED', async () => {
    const { prisma, getInventory } = createMockInventoryPrisma();

    await expect(
      processRepositoryInventory(makeJob({ attemptsMade: 0, attempts: 3 }), prisma, logger, {
        config: { inventoryTimeoutMs: 60 },
        deps: {
          verifySnapshot: async () => {},
          enumerateTree: async (_path, _sha, signal) => {
            await new Promise((r) => setTimeout(r, 120));
            if (signal.aborted) {
              throw new GitExecutionError('INVENTORY_TIMEOUT', 'Timed out overall', true);
            }
            return [];
          },
        },
      }),
    ).rejects.toThrow('Timed out overall');

    expect(getInventory().status).toBe('QUEUED');
    expect(getInventory().errorCode).toBe('INVENTORY_TIMEOUT');
  });

  it('fails terminally on INVALID_UTF8_PATH without marking inventory COMPLETED', async () => {
    const { prisma, getInventory } = createMockInventoryPrisma();

    await expect(
      processRepositoryInventory(makeJob(), prisma, logger, {
        deps: {
          verifySnapshot: async () => {},
          enumerateTree: async () => {
            throw new GitExecutionError(
              'INVALID_UTF8_PATH',
              'Git tree entry contains invalid UTF-8 path bytes',
              false,
            );
          },
        },
      }),
    ).rejects.toThrow(UnrecoverableError);

    expect(getInventory().status).toBe('FAILED');
    expect(getInventory().errorCode).toBe('INVALID_UTF8_PATH');
  });
});
