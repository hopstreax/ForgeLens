import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { buildApp } from '../../app.js';

const REPO_ID = '11111111-1111-4111-8111-111111111111';
const REV_ID = '22222222-2222-4222-8222-222222222222';
const SYM_ID = 'a'.repeat(64);

function createMockGraphPrisma(indexStatus: string = 'COMPLETED'): PrismaClient {
  return {
    $queryRaw: async () => [{ '?column?': 1 }],
    repositoryRevision: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === REV_ID ? { id: REV_ID, repositoryId: REPO_ID } : null,
    },
    repositoryIndex: {
      findUnique: async () => ({
        id: '33333333-3333-4333-8333-333333333333',
        revisionId: REV_ID,
        analyzerVersion: '0.1.0',
        generationCounter: 1,
        currentGenerationIndexId:
          indexStatus === 'COMPLETED' ? '33333333-3333-4333-8333-333333333333' : null,
        currentGeneration: indexStatus === 'COMPLETED' ? 1 : null,
      }),
    },
    repositoryIndexGeneration: {
      findUnique: async () => ({
        id: '44444444-4444-4444-8444-444444444444',
        indexId: '33333333-3333-4333-8333-333333333333',
        revisionId: REV_ID,
        inventoryId: '55555555-5555-4555-8555-555555555555',
        generation: 1,
        status: indexStatus,
        retentionStatus: 'RETAINED',
        effectiveVersionHash: 'b'.repeat(64),
        structuralVersionHash: 'c'.repeat(64),
        semanticVersionHash: 'd'.repeat(64),
        semanticStatus: 'SKIPPED',
        semanticFailureReason: null,
        eligibleFileCount: 0,
        indexedFileCount: 0,
        symbolCount: 0,
        edgeCount: 0,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        completedAt: new Date('2026-12-17T00:00:00Z'),
      }),
      findFirst: async ({ where }: { where?: { status?: string } }) => {
        if (where?.status && where.status !== indexStatus) {
          return null;
        }
        return {
          id: '44444444-4444-4444-8444-444444444444',
          indexId: '33333333-3333-4333-8333-333333333333',
          revisionId: REV_ID,
          inventoryId: '55555555-5555-4555-8555-555555555555',
          generation: 1,
          status: indexStatus,
          retentionStatus: 'RETAINED',
          effectiveVersionHash: 'b'.repeat(64),
          structuralVersionHash: 'c'.repeat(64),
          semanticVersionHash: 'd'.repeat(64),
          semanticStatus: 'SKIPPED',
          semanticFailureReason: null,
          eligibleFileCount: 0,
          indexedFileCount: 0,
          symbolCount: 0,
          edgeCount: 0,
          symbolEdgeCount: 0,
          semanticProjectCount: 0,
          semanticFailedProjectCount: 0,
          completedAt: new Date('2026-12-17T00:00:00Z'),
        };
      },
    },
    repositorySymbol: {
      findMany: async () => [],
      count: async () => 0,
      findUnique: async () => null,
    },
  } as unknown as PrismaClient;
}

describe('graph API route validation and error handling', () => {
  it('rejects invalid UUIDs, path traversal, Windows drive paths, null bytes, and excessive limits/depths with 400 VALIDATION_ERROR', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-graph-test', env: 'test' }),
      prisma: createMockGraphPrisma(),
    });

    const badRequests = [
      `/api/v1/repositories/not-a-uuid/revisions/${REV_ID}/symbols`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols?filePath=../secret.ts`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols?filePath=C:/Windows/win.ini`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols?filePath=/etc/passwd`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols?filePath=src%00.ts`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols?limit=101`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols/${SYM_ID}/callers?depth=4`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols/bad-symbol-id/callers`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/relationships?edgeKind=NOT_A_KIND`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/modules/dependencies?bindingLimit=101`,
      `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/modules/dependencies?bindingOffset=-1`,
    ];

    for (const url of badRequests) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }

    await app.close();
  });

  it('rejects incomplete index with 409 INDEX_NOT_COMPLETED and missing revision with 404 REVISION_NOT_FOUND', async () => {
    const appIncomplete = buildApp({
      logger: createLogger({ service: 'api-graph-test', env: 'test' }),
      prisma: createMockGraphPrisma('RUNNING'),
    });

    const incompleteRes = await appIncomplete.inject({
      method: 'GET',
      url: `/api/v1/repositories/${REPO_ID}/revisions/${REV_ID}/symbols`,
    });
    expect(incompleteRes.statusCode).toBe(409);
    expect(incompleteRes.json().error.code).toBe('INDEX_NOT_COMPLETED');

    const missingRevRes = await appIncomplete.inject({
      method: 'GET',
      url: `/api/v1/repositories/99999999-9999-4999-8999-999999999999/revisions/${REV_ID}/symbols`,
    });
    expect(missingRevRes.statusCode).toBe(404);
    expect(missingRevRes.json().error.code).toBe('REVISION_NOT_FOUND');

    await appIncomplete.close();
  });
});
