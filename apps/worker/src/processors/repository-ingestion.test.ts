import { describe, expect, it } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';
import type { IngestionExecutionStage, IngestionStatus } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { GitExecutionError } from '../git/git-exec.js';
import {
  ActiveLeaseHeldError,
  type IngestionExecutionDeps,
  processRepositoryIngestion,
  renewIngestionLease,
} from './repository-ingestion.js';

interface MemoryIngestion {
  id: string;
  repositoryId: string;
  revisionId: string | null;
  requestedRef: string;
  status: IngestionStatus;
  executionStage: IngestionExecutionStage | null;
  attemptCount: number;
  generation: number;
  claimToken: string | null;
  leaseExpiresAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
  placeholderResult: unknown;
  startedAt: Date | null;
  completedAt: Date | null;
}

const VALID_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function createMockIngestionPrisma(initial: MemoryIngestion | null) {
  let record = initial ? { ...initial } : null;
  const revisions = new Map<
    string,
    { id: string; repositoryId: string; commitSha: string; snapshotStatus: string }
  >();
  const snapshots = new Map<
    string,
    { id: string; revisionId: string; status: string; storageKey: string }
  >();

  const prisma = {
    repository: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === '11111111-1111-4111-8111-111111111111'
          ? {
              id: where.id,
              canonicalUrl: 'https://github.com/forgelens/core',
              provider: 'GITHUB',
              owner: 'forgelens',
              name: 'core',
              status: 'ACTIVE',
            }
          : null,
    },
    repositoryRevision: {
      findUnique: async ({
        where,
      }: {
        where: { repositoryId_commitSha: { repositoryId: string; commitSha: string } };
      }) =>
        revisions.get(
          `${where.repositoryId_commitSha.repositoryId}:${where.repositoryId_commitSha.commitSha}`,
        ) ?? null,
      create: async ({
        data,
      }: {
        data: { repositoryId: string; commitSha: string; snapshotStatus: string };
      }) => {
        const rev = {
          id: '55555555-5555-4555-8555-555555555555',
          repositoryId: data.repositoryId,
          commitSha: data.commitSha,
          snapshotStatus: data.snapshotStatus,
        };
        revisions.set(`${data.repositoryId}:${data.commitSha}`, rev);
        return rev;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { snapshotStatus: string };
      }) => {
        for (const rev of revisions.values()) {
          if (rev.id === where.id) {
            rev.snapshotStatus = data.snapshotStatus;
            return rev;
          }
        }
        return null;
      },
    },
    repositorySnapshot: {
      findUnique: async ({ where }: { where: { revisionId: string } }) =>
        snapshots.get(where.revisionId) ?? null,
      create: async ({
        data,
      }: {
        data: { revisionId: string; status: string; storageKey: string };
      }) => {
        const snap = {
          id: '66666666-6666-4666-8666-666666666666',
          revisionId: data.revisionId,
          status: data.status,
          storageKey: data.storageKey,
        };
        snapshots.set(data.revisionId, snap);
        return snap;
      },
      update: async ({
        where,
        data,
      }: {
        where: { revisionId: string };
        data: { status: string };
      }) => {
        const snap = snapshots.get(where.revisionId);
        if (snap) snap.status = data.status;
        return snap;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { revisionId: string; status?: { not: string } };
        data: { status: string };
      }) => {
        const snap = snapshots.get(where.revisionId);
        if (!snap || snap.status === where.status?.not) return { count: 0 };
        snap.status = data.status;
        return { count: 1 };
      },
    },
    repositoryInventory: {
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: '77777777-7777-4777-8777-777777777777',
        ...data,
      }),
      updateMany: async () => ({ count: 1 }),
    },
    outboxEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: '88888888-8888-4888-8888-888888888888',
        ...data,
      }),
    },
    repositoryIngestion: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (!record || record.id !== where.id) return null;
        return { ...record };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id: string;
          status?: IngestionStatus;
          generation: number;
          claimToken?: string;
          OR?: Array<{ status: IngestionStatus; leaseExpiresAt?: { lt: Date } }>;
        };
        data: Record<string, unknown>;
      }) => {
        if (!record || record.id !== where.id || record.generation !== where.generation) {
          return { count: 0 };
        }
        if (where.claimToken !== undefined && record.claimToken !== where.claimToken) {
          return { count: 0 };
        }
        if (where.status !== undefined && record.status !== where.status) {
          return { count: 0 };
        }
        if (where.OR) {
          const matchesOr = where.OR.some((clause) => {
            if (record!.status !== clause.status) return false;
            if (clause.leaseExpiresAt?.lt) {
              return (
                record!.leaseExpiresAt !== null &&
                record!.leaseExpiresAt.getTime() < clause.leaseExpiresAt.lt.getTime()
              );
            }
            return true;
          });
          if (!matchesOr) return { count: 0 };
        }

        const nextAttempt =
          typeof data['attemptCount'] === 'object' &&
          data['attemptCount'] !== null &&
          'increment' in data['attemptCount']
            ? record.attemptCount + (data['attemptCount'] as { increment: number }).increment
            : record.attemptCount;
        record = {
          ...record,
          ...data,
          attemptCount: nextAttempt,
        } as MemoryIngestion;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  return { prisma, getRecord: () => record, snapshots };
}

function makeDeps(overrides?: Partial<IngestionExecutionDeps>): IngestionExecutionDeps {
  return {
    assertSafeRemote: async () => {},
    resolveRef: async () => ({
      commitSha: VALID_SHA,
      refType: 'branch',
      resolvedRef: 'refs/heads/main',
    }),
    ensureSnapshot: async ({ repositoryId, commitSha }) => ({
      storageKey: `repos/${repositoryId}/${commitSha}.git`,
      objectFormat: 'sha1',
      sizeBytes: 1024,
      reused: false,
    }),
    ...overrides,
  };
}

function makeJob(overrides?: {
  data?: Partial<Record<string, unknown>>;
  attemptsMade?: number;
  attempts?: number;
}): Job<unknown> {
  return {
    id: 'job-1',
    attemptsMade: overrides?.attemptsMade ?? 0,
    opts: { attempts: overrides?.attempts ?? 3 },
    data: {
      schemaVersion: 'v1',
      ingestionId: '22222222-2222-4222-8222-222222222222',
      repositoryId: '11111111-1111-4111-8111-111111111111',
      requestedRef: 'main',
      generation: 1,
      outboxEventId: '33333333-3333-4333-8333-333333333333',
      ...overrides?.data,
    },
  } as unknown as Job<unknown>;
}

function makeQueuedRecord(overrides?: Partial<MemoryIngestion>): MemoryIngestion {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    repositoryId: '11111111-1111-4111-8111-111111111111',
    revisionId: null,
    requestedRef: 'main',
    status: 'QUEUED',
    executionStage: null,
    attemptCount: 0,
    generation: 1,
    claimToken: null,
    leaseExpiresAt: null,
    errorCode: null,
    errorMessage: null,
    placeholderResult: null,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

describe('processRepositoryIngestion', () => {
  const logger = createLogger({ service: 'worker-test', env: 'test' });

  it('completes commit-pinned ingestion and marks snapshot VERIFIED', async () => {
    const { prisma, getRecord, snapshots } = createMockIngestionPrisma(makeQueuedRecord());

    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
      deps: makeDeps(),
    });

    expect(outcome).toEqual({
      status: 'completed',
      commitSha: VALID_SHA,
      storageKey: `repos/11111111-1111-4111-8111-111111111111/${VALID_SHA}.git`,
    });
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.executionStage).toBeNull();
    expect(getRecord()?.attemptCount).toBe(1);
    expect(snapshots.get('55555555-5555-4555-8555-555555555555')?.status).toBe('VERIFIED');
  });

  it('allows BullMQ retry after transient Git failure and succeeds on second attempt', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    await expect(
      processRepositoryIngestion(makeJob({ attemptsMade: 0, attempts: 3 }), prisma, logger, {
        deps: makeDeps({
          ensureSnapshot: async () => {
            throw new GitExecutionError('GIT_TIMEOUT', 'Transient network timeout', true);
          },
        }),
      }),
    ).rejects.toThrow('Transient network timeout');

    expect(getRecord()?.status).toBe('QUEUED');
    expect(getRecord()?.attemptCount).toBe(1);
    expect(getRecord()?.errorCode).toBe('GIT_TIMEOUT');

    const outcome = await processRepositoryIngestion(
      makeJob({ attemptsMade: 1, attempts: 3 }),
      prisma,
      logger,
      { deps: makeDeps() },
    );
    expect(outcome.status).toBe('completed');
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.attemptCount).toBe(2);
  });

  it('fails terminally with UnrecoverableError on missing ref without retrying', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    await expect(
      processRepositoryIngestion(makeJob({ attemptsMade: 0, attempts: 3 }), prisma, logger, {
        deps: makeDeps({
          resolveRef: async () => {
            throw new GitExecutionError('REF_NOT_FOUND', 'Reference not found', false);
          },
        }),
      }),
    ).rejects.toThrow(UnrecoverableError);

    expect(getRecord()?.status).toBe('FAILED');
    expect(getRecord()?.errorCode).toBe('REF_NOT_FOUND');
  });

  it('recovers a stalled PROCESSING record after worker crash when lease expires', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const expiredLease = new Date('2026-12-10T11:58:00Z');
    const { prisma, getRecord } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'PROCESSING',
        executionStage: 'FETCHING',
        attemptCount: 1,
        claimToken: 'crashed-worker-token',
        leaseExpiresAt: expiredLease,
        startedAt: new Date('2026-12-10T11:57:00Z'),
      }),
    );

    const outcome = await processRepositoryIngestion(
      makeJob({ attemptsMade: 1, attempts: 3 }),
      prisma,
      logger,
      { now, deps: makeDeps() },
    );

    expect(outcome.status).toBe('completed');
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.attemptCount).toBe(2);
    expect(getRecord()?.claimToken).toBeNull();
  });

  it('refuses silent completion on early redelivery while an active lease is unexpired', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const futureLease = new Date('2026-12-10T12:01:00Z');
    const { prisma, getRecord } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'PROCESSING',
        executionStage: 'FETCHING',
        attemptCount: 1,
        claimToken: 'active-worker-token',
        leaseExpiresAt: futureLease,
        startedAt: new Date('2026-12-10T11:59:50Z'),
      }),
    );

    await expect(
      processRepositoryIngestion(makeJob({ attemptsMade: 1, attempts: 3 }), prisma, logger, {
        now,
        deps: makeDeps(),
      }),
    ).rejects.toThrow(ActiveLeaseHeldError);

    expect(getRecord()?.status).toBe('PROCESSING');
    expect(getRecord()?.claimToken).toBe('active-worker-token');
  });

  it('protects terminal states COMPLETED and CANCELLED and stale generations', async () => {
    for (const terminal of ['COMPLETED', 'CANCELLED'] as const) {
      const { prisma, getRecord } = createMockIngestionPrisma(
        makeQueuedRecord({ status: terminal, attemptCount: 1 }),
      );
      const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
        deps: makeDeps(),
      });
      expect(outcome).toEqual({ status: 'skipped', reason: 'terminal_state' });
      expect(getRecord()?.status).toBe(terminal);
    }

    const { prisma: stalePrisma } = createMockIngestionPrisma(
      makeQueuedRecord({ status: 'QUEUED', generation: 2 }),
    );
    const staleOutcome = await processRepositoryIngestion(
      makeJob({ data: { generation: 1 } }),
      stalePrisma,
      logger,
      { deps: makeDeps() },
    );
    expect(staleOutcome).toEqual({ status: 'skipped', reason: 'stale_generation' });
  });

  it('renews lease during a fetch longer than leaseMs and stops heartbeat on completion and error', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());
    const initialNow = new Date('2026-12-10T12:00:00Z');
    let renewCount = 0;
    const origUpdateMany = prisma.repositoryIngestion.updateMany;
    prisma.repositoryIngestion.updateMany = (async (args: {
      where?: { claimToken?: string };
      data?: Record<string, unknown>;
    }) => {
      if (
        args.where &&
        'claimToken' in args.where &&
        args.data &&
        'leaseExpiresAt' in args.data &&
        !('status' in args.data)
      ) {
        renewCount += 1;
      }
      return (origUpdateMany as (a: unknown) => Promise<{ count: number }>)(args);
    }) as unknown as typeof origUpdateMany;

    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
      now: initialNow,
      leaseMs: 120,
      leaseRenewIntervalMs: 30,
      deps: makeDeps({
        ensureSnapshot: async ({ repositoryId, commitSha }) => {
          await new Promise((r) => setTimeout(r, 200));
          return {
            storageKey: `repos/${repositoryId}/${commitSha}.git`,
            objectFormat: 'sha1',
            sizeBytes: 1024,
            reused: false,
          };
        },
      }),
    });

    expect(outcome.status).toBe('completed');
    expect(renewCount).toBeGreaterThanOrEqual(2);
    expect(getRecord()?.status).toBe('COMPLETED');

    const countAtEnd = renewCount;
    await new Promise((r) => setTimeout(r, 80));
    expect(renewCount).toBe(countAtEnd);
  });

  it('rejects lease renewal for stale claimToken and stale generation', async () => {
    const { prisma } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'PROCESSING',
        generation: 2,
        claimToken: 'valid-token',
      }),
    );

    expect(
      await renewIngestionLease(prisma, {
        ingestionId: '22222222-2222-4222-8222-222222222222',
        generation: 2,
        claimToken: 'stale-token',
        leaseMs: 60_000,
      }),
    ).toBe(false);

    expect(
      await renewIngestionLease(prisma, {
        ingestionId: '22222222-2222-4222-8222-222222222222',
        generation: 1,
        claimToken: 'valid-token',
        leaseMs: 60_000,
      }),
    ).toBe(false);

    expect(
      await renewIngestionLease(prisma, {
        ingestionId: '22222222-2222-4222-8222-222222222222',
        generation: 2,
        claimToken: 'valid-token',
        leaseMs: 60_000,
      }),
    ).toBe(true);
  });

  it('aborts fetch and prevents completion when lease renewal fails', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());
    const origUpdateMany = prisma.repositoryIngestion.updateMany;
    prisma.repositoryIngestion.updateMany = (async (args: { data?: Record<string, unknown> }) => {
      if (args.data && 'leaseExpiresAt' in args.data && !('status' in args.data)) {
        return { count: 0 }; // Simulate ownership lost
      }
      return (origUpdateMany as (a: unknown) => Promise<{ count: number }>)(args);
    }) as unknown as typeof origUpdateMany;

    let observedAborted = false;
    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
      leaseMs: 90,
      leaseRenewIntervalMs: 25,
      deps: makeDeps({
        ensureSnapshot: async ({ repositoryId, commitSha, execOptions }) => {
          await new Promise((r) => setTimeout(r, 120));
          observedAborted = execOptions.signal?.aborted ?? false;
          return {
            storageKey: `repos/${repositoryId}/${commitSha}.git`,
            objectFormat: 'sha1',
            sizeBytes: 1024,
            reused: false,
          };
        },
      }),
    });

    expect(observedAborted).toBe(true);
    expect(outcome).toEqual({ status: 'skipped', reason: 'lease_lost' });
    expect(getRecord()?.status).not.toBe('COMPLETED');
  });

  it('renews lease during slow ref resolution and aborts if lease is lost during RESOLVING_REF', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());
    let renewCount = 0;
    const origUpdateMany = prisma.repositoryIngestion.updateMany;
    prisma.repositoryIngestion.updateMany = (async (args: { data?: Record<string, unknown> }) => {
      if (args.data && 'leaseExpiresAt' in args.data && !('status' in args.data)) {
        renewCount += 1;
      }
      return (origUpdateMany as (a: unknown) => Promise<{ count: number }>)(args);
    }) as unknown as typeof origUpdateMany;

    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
      leaseMs: 120,
      leaseRenewIntervalMs: 30,
      deps: makeDeps({
        resolveRef: async () => {
          await new Promise((r) => setTimeout(r, 180));
          return {
            commitSha: VALID_SHA,
            refType: 'branch',
            resolvedRef: 'refs/heads/main',
          };
        },
      }),
    });

    expect(outcome.status).toBe('completed');
    expect(renewCount).toBeGreaterThanOrEqual(2);
    expect(getRecord()?.status).toBe('COMPLETED');

    // Lease loss during RESOLVING_REF must prevent ensureSnapshot and DB completion
    const { prisma: lostPrisma, getRecord: getLostRecord } =
      createMockIngestionPrisma(makeQueuedRecord());
    const origLostUpdateMany = lostPrisma.repositoryIngestion.updateMany;
    lostPrisma.repositoryIngestion.updateMany = (async (args: {
      data?: Record<string, unknown>;
    }) => {
      if (args.data && 'leaseExpiresAt' in args.data && !('status' in args.data)) {
        return { count: 0 };
      }
      return (origLostUpdateMany as (a: unknown) => Promise<{ count: number }>)(args);
    }) as unknown as typeof origLostUpdateMany;

    let ensureSnapshotCalled = false;
    await expect(
      processRepositoryIngestion(makeJob(), lostPrisma, logger, {
        leaseMs: 90,
        leaseRenewIntervalMs: 25,
        deps: makeDeps({
          resolveRef: async (_u, _r, execOpts) => {
            await new Promise((r) => setTimeout(r, 120));
            if (execOpts.signal?.aborted) {
              throw new Error('aborted during ref resolution');
            }
            return {
              commitSha: VALID_SHA,
              refType: 'branch',
              resolvedRef: 'refs/heads/main',
            };
          },
          ensureSnapshot: async () => {
            ensureSnapshotCalled = true;
            return {
              storageKey: 'x',
              objectFormat: 'sha1',
              sizeBytes: 1,
              reused: false,
            };
          },
        }),
      }),
    ).rejects.toThrow('aborted during ref resolution');

    expect(ensureSnapshotCalled).toBe(false);
    expect(getLostRecord()?.status).not.toBe('COMPLETED');
  });

  it('prevents overlapping lease renewals when a renewal call is delayed', async () => {
    const { prisma } = createMockIngestionPrisma(makeQueuedRecord());
    let inFlight = 0;
    let maxConcurrent = 0;
    const origUpdateMany = prisma.repositoryIngestion.updateMany;
    prisma.repositoryIngestion.updateMany = (async (args: { data?: Record<string, unknown> }) => {
      if (args.data && 'leaseExpiresAt' in args.data && !('status' in args.data)) {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 70));
        inFlight -= 1;
      }
      return (origUpdateMany as (a: unknown) => Promise<{ count: number }>)(args);
    }) as unknown as typeof origUpdateMany;

    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger, {
      leaseMs: 120,
      leaseRenewIntervalMs: 15,
      deps: makeDeps({
        ensureSnapshot: async ({ repositoryId, commitSha }) => {
          await new Promise((r) => setTimeout(r, 180));
          return {
            storageKey: `repos/${repositoryId}/${commitSha}.git`,
            objectFormat: 'sha1',
            sizeBytes: 1024,
            reused: false,
          };
        },
      }),
    });

    expect(outcome.status).toBe('completed');
    expect(maxConcurrent).toBe(1);
  });
});
