import { describe, expect, it } from 'vitest';
import { createLogger } from '@forgelens/logger';
import type { PrismaClient } from '@forgelens/database';
import { buildApp } from '../../app.js';
import type { RepositoryIngestionRecord } from './ingestion.service.js';

interface OutboxRecord {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  status: string;
}

function createInMemoryIngestionPrisma(options?: { failOutboxCreate?: boolean }) {
  const repos = new Map<string, { id: string }>();
  const ingestions = new Map<string, RepositoryIngestionRecord>();
  const outboxEvents: OutboxRecord[] = [];
  let seq = 0;

  const repoId = '11111111-1111-4111-8111-111111111111';
  repos.set(repoId, { id: repoId });

  function makeTx(txIngestions: Map<string, RepositoryIngestionRecord>, txOutbox: OutboxRecord[]) {
    return {
      repository: {
        findUnique: async ({ where }: { where: { id: string } }) => repos.get(where.id) ?? null,
      },
      repositoryIngestion: {
        findUnique: async ({
          where,
        }: {
          where: {
            id?: string;
            repositoryId_idempotencyKey?: { repositoryId: string; idempotencyKey: string };
          };
        }) => {
          if (where.id) return txIngestions.get(where.id) ?? null;
          if (where.repositoryId_idempotencyKey) {
            for (const rec of txIngestions.values()) {
              if (
                rec.repositoryId === where.repositoryId_idempotencyKey.repositoryId &&
                rec.idempotencyKey === where.repositoryId_idempotencyKey.idempotencyKey
              ) {
                return rec;
              }
            }
          }
          return null;
        },
        findFirst: async ({
          where,
        }: {
          where: { repositoryId: string; requestedRef: string; status: { in: string[] } };
        }) => {
          for (const rec of txIngestions.values()) {
            if (
              rec.repositoryId === where.repositoryId &&
              rec.requestedRef === where.requestedRef &&
              where.status.in.includes(rec.status)
            ) {
              return rec;
            }
          }
          return null;
        },
        create: async ({
          data,
        }: {
          data: {
            repositoryId: string;
            requestedRef: string;
            idempotencyKey: string | null;
            status: RepositoryIngestionRecord['status'];
            attemptCount: number;
            generation: number;
          };
        }) => {
          seq += 1;
          const now = new Date('2026-12-10T00:00:00Z');
          const rec: RepositoryIngestionRecord = {
            id: `22222222-2222-4222-8222-${String(seq).padStart(12, '0')}`,
            repositoryId: data.repositoryId,
            revisionId: null,
            requestedRef: data.requestedRef,
            idempotencyKey: data.idempotencyKey,
            status: data.status,
            attemptCount: data.attemptCount,
            generation: data.generation,
            errorCode: null,
            errorMessage: null,
            startedAt: null,
            completedAt: null,
            createdAt: now,
            updatedAt: now,
          };
          txIngestions.set(rec.id, rec);
          return rec;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { id: string; status: string; generation: number };
          data: Partial<RepositoryIngestionRecord>;
        }) => {
          const rec = txIngestions.get(where.id);
          if (!rec || rec.status !== where.status || rec.generation !== where.generation) {
            return { count: 0 };
          }
          Object.assign(rec, data, { updatedAt: new Date() });
          return { count: 1 };
        },
      },
      outboxEvent: {
        create: async ({ data }: { data: Omit<OutboxRecord, 'id'> }) => {
          if (options?.failOutboxCreate) {
            throw new Error('Simulated outbox insert failure');
          }
          seq += 1;
          const ev: OutboxRecord = {
            id: `33333333-3333-4333-8333-${String(seq).padStart(12, '0')}`,
            ...data,
          };
          txOutbox.push(ev);
          return ev;
        },
      },
    };
  }

  const prisma = {
    ...makeTx(ingestions, outboxEvents),
    $transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>): Promise<T> => {
      // Snapshot & commit only if fn succeeds (simulates PostgreSQL transaction rollback)
      const stagedIngestions = new Map(
        Array.from(ingestions.entries()).map(([k, v]) => [k, { ...v }]),
      );
      const stagedOutbox = [...outboxEvents];
      const result = await fn(makeTx(stagedIngestions, stagedOutbox));
      ingestions.clear();
      for (const [k, v] of stagedIngestions.entries()) ingestions.set(k, v);
      outboxEvents.length = 0;
      outboxEvents.push(...stagedOutbox);
      return result;
    },
  } as unknown as PrismaClient;

  return { prisma, repoId, ingestions, outboxEvents };
}

describe('ingestion API routes', () => {
  it('creates an ingestion and outbox event atomically and supports status retrieval', async () => {
    const { prisma, repoId, outboxEvents } = createInMemoryIngestionPrisma();
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${repoId}/ingestions`,
      payload: { requestedRef: 'main', idempotencyKey: 'req-1' },
    });

    expect(createRes.statusCode).toBe(201);
    const body = createRes.json() as {
      contractVersion: string;
      ingestion: { id: string; status: string; generation: number; requestedRef: string };
    };
    expect(body.contractVersion).toBe('v1');
    expect(body.ingestion.status).toBe('QUEUED');
    expect(body.ingestion.generation).toBe(1);
    expect(outboxEvents).toHaveLength(1);

    // Duplicate request with same idempotencyKey returns existing 200 and no extra outbox event
    const dupRes = await app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${repoId}/ingestions`,
      payload: { requestedRef: 'main', idempotencyKey: 'req-1' },
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toEqual(body);
    expect(outboxEvents).toHaveLength(1);

    // Status retrieval
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/ingestions/${body.ingestion.id}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toEqual(body);

    await app.close();
  });

  it('rolls back ingestion creation if outbox insertion fails', async () => {
    const { prisma, repoId, ingestions, outboxEvents } = createInMemoryIngestionPrisma({
      failOutboxCreate: true,
    });
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${repoId}/ingestions`,
      payload: { requestedRef: 'main' },
    });

    expect(res.statusCode).toBe(500);
    expect(ingestions.size).toBe(0);
    expect(outboxEvents).toHaveLength(0);

    await app.close();
  });

  it('rejects invalid repository ID, unknown repository, invalid ref, and unknown ingestion', async () => {
    const { prisma, repoId } = createInMemoryIngestionPrisma();
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma,
    });

    const badRepoId = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories/not-a-uuid/ingestions',
      payload: { requestedRef: 'main' },
    });
    expect(badRepoId.statusCode).toBe(400);

    const unknownRepo = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories/99999999-9999-4999-8999-999999999999/ingestions',
      payload: { requestedRef: 'main' },
    });
    expect(unknownRepo.statusCode).toBe(404);

    for (const badRef of ['', 'branch with spaces', 'refs/../evil', 'main\nfeature']) {
      const badRefRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${repoId}/ingestions`,
        payload: { requestedRef: badRef },
      });
      expect(badRefRes.statusCode).toBe(400);
    }

    const notFoundIngestion = await app.inject({
      method: 'GET',
      url: '/api/v1/ingestions/99999999-9999-4999-8999-999999999999',
    });
    expect(notFoundIngestion.statusCode).toBe(404);

    await app.close();
  });

  it('supports retrying FAILED ingestions and blocks retry on COMPLETED', async () => {
    const { prisma, repoId, ingestions, outboxEvents } = createInMemoryIngestionPrisma();
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${repoId}/ingestions`,
      payload: { requestedRef: 'main' },
    });
    const ingestionId = (createRes.json() as { ingestion: { id: string } }).ingestion.id;

    // Simulate worker failure
    const rec = ingestions.get(ingestionId)!;
    rec.status = 'FAILED';
    rec.errorCode = 'ERR';
    rec.errorMessage = 'boom';

    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/ingestions/${ingestionId}/retry`,
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json()).toMatchObject({
      ingestion: { id: ingestionId, status: 'QUEUED', generation: 2, errorCode: null },
    });
    expect(outboxEvents).toHaveLength(2);

    // Terminal COMPLETED cannot be retried
    ingestions.get(ingestionId)!.status = 'COMPLETED';
    const badRetry = await app.inject({
      method: 'POST',
      url: `/api/v1/ingestions/${ingestionId}/retry`,
    });
    expect(badRetry.statusCode).toBe(409);

    await app.close();
  });
});
