import { describe, expect, it } from 'vitest';
import { createLogger } from '@forgelens/logger';
import type { PrismaClient } from '@forgelens/database';
import { buildApp } from '../../app.js';
import type { RepositoryRecord } from './repository.service.js';

function createInMemoryRepositoryPrisma(options?: { simulateP2002Race?: boolean }): PrismaClient {
  const records = new Map<string, RepositoryRecord>();
  let counter = 0;

  return {
    $queryRaw: async () => [{ '?column?': 1 }],
    repository: {
      findUnique: async ({ where }: { where: { id?: string; canonicalUrl?: string } }) => {
        if (where.id) {
          return records.get(where.id) ?? null;
        }
        if (where.canonicalUrl) {
          for (const rec of records.values()) {
            if (rec.canonicalUrl === where.canonicalUrl) {
              return rec;
            }
          }
        }
        return null;
      },
      create: async ({
        data,
      }: {
        data: {
          canonicalUrl: string;
          provider: RepositoryRecord['provider'];
          owner: string;
          name: string;
          defaultBranch: string | null;
          status: RepositoryRecord['status'];
        };
      }) => {
        counter += 1;
        const now = new Date('2026-12-10T00:00:00Z');
        const created: RepositoryRecord = {
          id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
          canonicalUrl: data.canonicalUrl,
          provider: data.provider,
          owner: data.owner,
          name: data.name,
          defaultBranch: data.defaultBranch,
          status: data.status,
          createdAt: now,
          updatedAt: now,
        };

        if (options?.simulateP2002Race) {
          // Simulate another concurrent request inserting the same canonicalUrl right before create
          records.set(created.id, created);
          const err = new Error('Unique constraint failed') as Error & { code: string };
          err.code = 'P2002';
          throw err;
        }

        records.set(created.id, created);
        return created;
      },
      findMany: async ({ take, skip }: { take: number; skip: number }) => {
        return Array.from(records.values()).slice(skip, skip + take);
      },
      count: async () => records.size,
    },
  } as unknown as PrismaClient;
}

describe('repository API routes', () => {
  it('registers a valid GitHub URL and returns existing record for equivalent URLs', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createInMemoryRepositoryPrisma(),
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      payload: {
        url: 'https://github.com/ForgeLens/Core.git/',
        defaultBranch: 'main',
      },
    });

    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json() as {
      contractVersion: string;
      repository: { id: string; canonicalUrl: string; owner: string; name: string };
    };
    expect(createdBody.contractVersion).toBe('v1');
    expect(createdBody.repository.canonicalUrl).toBe('https://github.com/forgelens/core');
    expect(createdBody.repository.owner).toBe('forgelens');
    expect(createdBody.repository.name).toBe('core');

    const duplicateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      payload: {
        url: 'https://github.com/forgelens/core',
      },
    });

    expect(duplicateRes.statusCode).toBe(200);
    expect(duplicateRes.json()).toEqual(createdBody);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${createdBody.repository.id}`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toEqual(createdBody);

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/repositories?limit=10&offset=0',
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toMatchObject({
      contractVersion: 'v1',
      total: 1,
    });

    await app.close();
  });

  it('handles concurrent P2002 unique-constraint race gracefully', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createInMemoryRepositoryPrisma({ simulateP2002Race: true }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      payload: { url: 'https://github.com/forgelens/race-test' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      contractVersion: 'v1',
      repository: {
        canonicalUrl: 'https://github.com/forgelens/race-test',
      },
    });

    await app.close();
  });

  it('returns 404 for missing repository and 400 for invalid payloads/URLs', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createInMemoryRepositoryPrisma(),
    });

    const notFoundRes = await app.inject({
      method: 'GET',
      url: '/api/v1/repositories/11111111-1111-4111-8111-111111111111',
    });
    expect(notFoundRes.statusCode).toBe(404);
    expect(notFoundRes.json()).toMatchObject({
      error: { code: 'REPOSITORY_NOT_FOUND' },
    });

    const invalidUuidRes = await app.inject({
      method: 'GET',
      url: '/api/v1/repositories/not-a-uuid',
    });
    expect(invalidUuidRes.statusCode).toBe(400);
    expect(invalidUuidRes.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });

    const invalidPayloadRes = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      payload: {},
    });
    expect(invalidPayloadRes.statusCode).toBe(400);
    expect(invalidPayloadRes.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });

    const badUrlRes = await app.inject({
      method: 'POST',
      url: '/api/v1/repositories',
      payload: { url: 'http://github.com/forgelens/core' },
    });
    expect(badUrlRes.statusCode).toBe(400);
    expect(badUrlRes.json()).toMatchObject({
      error: { code: 'UNSUPPORTED_PROTOCOL' },
    });

    await app.close();
  });
});
