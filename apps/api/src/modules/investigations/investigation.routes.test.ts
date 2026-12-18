import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const REV_ID = '22222222-2222-4222-8222-222222222222';
const INDEX_ID = '33333333-3333-4333-8333-333333333333';
const GEN_ID = '44444444-4444-4444-8444-444444444444';

function makeMockPrisma(repoExists = true): PrismaClient {
  const tx = {
    repository: {
      findUnique: async () => (repoExists ? { id: REPO_ID } : null),
    },
    investigation: {
      findUnique: async () => null,
    },
    $queryRaw: async () => [],
  };

  return {
    $transaction: async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx),
  } as unknown as PrismaClient;
}

describe('investigation API route validation', () => {
  it('rejects invalid repository UUID, empty bugReport/symptoms, and missing fields with 400 VALIDATION_ERROR', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-investigation-test', level: 'silent', env: 'test' }),
      prisma: makeMockPrisma(true),
    });

    const invalidCases = [
      {
        url: '/api/v1/repositories/not-a-uuid/investigations',
        body: {
          idempotencyKey: 'k1',
          revisionId: REV_ID,
          indexId: INDEX_ID,
          generationId: GEN_ID,
          generation: 1,
          bugReport: 'crash',
          symptoms: ['s1'],
        },
      },
      {
        url: `/api/v1/repositories/${REPO_ID}/investigations`,
        body: {
          idempotencyKey: '   ',
          revisionId: REV_ID,
          indexId: INDEX_ID,
          generationId: GEN_ID,
          generation: 1,
          bugReport: 'crash',
          symptoms: ['s1'],
        },
      },
      {
        url: `/api/v1/repositories/${REPO_ID}/investigations`,
        body: {
          idempotencyKey: 'k1',
          revisionId: REV_ID,
          indexId: INDEX_ID,
          generationId: GEN_ID,
          generation: 1,
          bugReport: '   \n ',
          symptoms: ['s1'],
        },
      },
      {
        url: `/api/v1/repositories/${REPO_ID}/investigations`,
        body: {
          idempotencyKey: 'k1',
          revisionId: REV_ID,
          indexId: INDEX_ID,
          generationId: GEN_ID,
          generation: 1,
          bugReport: 'crash',
          symptoms: [],
        },
      },
      {
        url: `/api/v1/repositories/${REPO_ID}/investigations`,
        body: {
          idempotencyKey: 'k1',
          revisionId: REV_ID,
          indexId: INDEX_ID,
          generationId: GEN_ID,
          generation: 0,
          bugReport: 'crash',
          symptoms: ['s1'],
        },
      },
    ];

    for (const testCase of invalidCases) {
      const res = await app.inject({
        method: 'POST',
        url: testCase.url,
        payload: testCase.body,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }

    await app.close();
  });

  it('returns 404 REPOSITORY_NOT_FOUND when repository does not exist', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-investigation-test', level: 'silent', env: 'test' }),
      prisma: makeMockPrisma(false),
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/repositories/${REPO_ID}/investigations`,
      payload: {
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'NullPointer in auth',
        symptoms: ['500 on login'],
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('REPOSITORY_NOT_FOUND');

    await app.close();
  });
});
