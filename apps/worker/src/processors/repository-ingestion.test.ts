import { describe, expect, it } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';
import type { IngestionStatus } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { ActiveLeaseHeldError, processRepositoryIngestion } from './repository-ingestion.js';

interface MemoryIngestion {
  id: string;
  repositoryId: string;
  requestedRef: string;
  status: IngestionStatus;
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

function createMockIngestionPrisma(initial: MemoryIngestion | null) {
  let record = initial ? { ...initial } : null;

  const prisma = {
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

  return { prisma, getRecord: () => record };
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
    requestedRef: 'main',
    status: 'QUEUED',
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

  it('processes a valid queued job through PROCESSING -> COMPLETED', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    const outcome = await processRepositoryIngestion(makeJob(), prisma, logger);
    expect(outcome).toEqual({ status: 'completed' });
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.attemptCount).toBe(1);
    expect(getRecord()?.claimToken).toBeNull();
    expect(getRecord()?.placeholderResult).toMatchObject({ mode: 'placeholder' });
  });

  it('allows BullMQ retry after transient failure and succeeds on second attempt', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    // Attempt 1 (attemptsMade: 0 of 3) fails transiently -> returns to QUEUED
    await expect(
      processRepositoryIngestion(
        makeJob({ attemptsMade: 0, attempts: 3 }),
        prisma,
        logger,
        async () => {
          throw new Error('Transient network blip');
        },
      ),
    ).rejects.toThrow('Transient network blip');

    expect(getRecord()?.status).toBe('QUEUED');
    expect(getRecord()?.attemptCount).toBe(1);
    expect(getRecord()?.errorMessage).toBe('Transient network blip');

    // Attempt 2 (attemptsMade: 1 of 3) succeeds -> COMPLETED
    const outcome = await processRepositoryIngestion(
      makeJob({ attemptsMade: 1, attempts: 3 }),
      prisma,
      logger,
    );
    expect(outcome).toEqual({ status: 'completed' });
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.attemptCount).toBe(2);
    expect(getRecord()?.errorMessage).toBeNull();
  });

  it('transitions to FAILED only when BullMQ retries are exhausted', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    // Attempt 1 of 2 -> QUEUED
    await expect(
      processRepositoryIngestion(
        makeJob({ attemptsMade: 0, attempts: 2 }),
        prisma,
        logger,
        async () => {
          throw new Error('Attempt 1 failed');
        },
      ),
    ).rejects.toThrow('Attempt 1 failed');
    expect(getRecord()?.status).toBe('QUEUED');

    // Attempt 2 of 2 (final) -> FAILED
    await expect(
      processRepositoryIngestion(
        makeJob({ attemptsMade: 1, attempts: 2 }),
        prisma,
        logger,
        async () => {
          throw new Error('Attempt 2 failed');
        },
      ),
    ).rejects.toThrow('Attempt 2 failed');
    expect(getRecord()?.status).toBe('FAILED');
    expect(getRecord()?.attemptCount).toBe(2);
    expect(getRecord()?.errorMessage).toBe('Attempt 2 failed');
  });

  it('recovers a stalled PROCESSING record after worker crash when lease expires', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const expiredLease = new Date('2026-12-10T11:58:00Z');
    const { prisma, getRecord } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'PROCESSING',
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
      undefined,
      { now },
    );

    expect(outcome).toEqual({ status: 'completed' });
    expect(getRecord()?.status).toBe('COMPLETED');
    expect(getRecord()?.attemptCount).toBe(2);
    expect(getRecord()?.claimToken).toBeNull();
  });

  it('throws UnrecoverableError on invalid payload', async () => {
    const { prisma } = createMockIngestionPrisma(null);
    await expect(
      processRepositoryIngestion(makeJob({ data: { ingestionId: 'not-a-uuid' } }), prisma, logger),
    ).rejects.toThrow(UnrecoverableError);
  });

  it('protects terminal states COMPLETED and CANCELLED from modification', async () => {
    for (const terminal of ['COMPLETED', 'CANCELLED'] as const) {
      const { prisma, getRecord } = createMockIngestionPrisma(
        makeQueuedRecord({
          status: terminal,
          attemptCount: 1,
          startedAt: new Date(),
          completedAt: new Date(),
        }),
      );

      const outcome = await processRepositoryIngestion(makeJob(), prisma, logger);
      expect(outcome).toEqual({ status: 'skipped', reason: 'terminal_state' });
      expect(getRecord()?.status).toBe(terminal);
      expect(getRecord()?.attemptCount).toBe(1);
    }
  });

  it('rejects stale job generations so old attempts cannot overwrite newer retries', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'QUEUED',
        attemptCount: 1,
        generation: 2,
      }),
    );

    const outcome = await processRepositoryIngestion(
      makeJob({ data: { generation: 1 } }),
      prisma,
      logger,
    );
    expect(outcome).toEqual({ status: 'skipped', reason: 'stale_generation' });
    expect(getRecord()?.status).toBe('QUEUED');
    expect(getRecord()?.attemptCount).toBe(1);
  });

  it('refuses silent completion on early redelivery while an active lease is unexpired', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const futureLease = new Date('2026-12-10T12:01:00Z');
    const { prisma, getRecord } = createMockIngestionPrisma(
      makeQueuedRecord({
        status: 'PROCESSING',
        attemptCount: 1,
        claimToken: 'active-worker-token',
        leaseExpiresAt: futureLease,
        startedAt: new Date('2026-12-10T11:59:50Z'),
      }),
    );

    await expect(
      processRepositoryIngestion(
        makeJob({ attemptsMade: 1, attempts: 3 }),
        prisma,
        logger,
        undefined,
        { now },
      ),
    ).rejects.toThrow(ActiveLeaseHeldError);

    // Must not touch or steal the live worker's lease
    expect(getRecord()?.status).toBe('PROCESSING');
    expect(getRecord()?.claimToken).toBe('active-worker-token');
    expect(getRecord()?.attemptCount).toBe(1);
  });

  it('handles duplicate/concurrent worker delivery safely via compare-and-set', async () => {
    const { prisma, getRecord } = createMockIngestionPrisma(makeQueuedRecord());

    const results = await Promise.allSettled([
      processRepositoryIngestion(makeJob(), prisma, logger),
      processRepositoryIngestion(makeJob(), prisma, logger),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ActiveLeaseHeldError);
    expect(getRecord()?.attemptCount).toBe(1);
    expect(getRecord()?.status).toBe('COMPLETED');
  });
});
