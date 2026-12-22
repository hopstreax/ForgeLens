import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { encodeEvidenceCursor } from './evidence-read.service.js';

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

describe('investigation evidence GET routes', () => {
  const INV_ID = '55555555-5555-4555-8555-555555555555';
  const SYMP_ID = '66666666-6666-4666-8666-666666666666';
  const OTHER_REPO_ID = '77777777-7777-4777-8777-777777777777';
  const OTHER_INV_ID = '88888888-8888-4888-8888-888888888888';
  const OTHER_SYMP_ID = '99999999-9999-4999-8999-999999999999';
  const ITEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const EDGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const PROV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const now = new Date('2026-12-22T12:00:00.000Z');

  function makeReadPrisma(status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED') {
    const invRow = {
      id: INV_ID,
      repositoryId: REPO_ID,
      revisionId: REV_ID,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 1,
      idempotencyKey: 'k1',
      requestDigest: 'a'.repeat(64),
      bugReport: 'bug',
      status,
      attemptCount: 1,
      localizationOutcome: status === 'COMPLETED' ? 'EXACT' : null,
      localizationTruncated: false,
      localizationExhaustedBudgetsJson: [],
      evidenceStatus: status === 'COMPLETED' ? 'COMPLETE' : null,
      evidenceTruncated: false,
      evidenceExhaustedBudgetsJson: [],
      evidenceBuildDigest: status === 'COMPLETED' ? 'b'.repeat(64) : null,
      startedAt: now,
      completedAt:
        status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED' ? now : null,
      durationMs: status === 'COMPLETED' ? 100 : null,
      errorCode: status === 'FAILED' ? 'ERR' : null,
      errorMessage: status === 'FAILED' ? 'failed' : null,
      createdAt: now,
      updatedAt: now,
      symptoms: [
        {
          id: SYMP_ID,
          investigationId: INV_ID,
          ordinal: 0,
          description: 'symptom 0',
          createdAt: now,
        },
      ],
    };

    const itemRow = {
      id: ITEM_ID,
      investigationId: INV_ID,
      indexId: INDEX_ID,
      generation: 1,
      evidenceKey: 'c'.repeat(64),
      itemKind: 'SYMBOL',
      factStatus: 'VERIFIED_PRESENT',
      attributionSummary: 'EXACT_SEED',
      hopDistance: 0,
      relevanceScore: 1000,
      label: 'Auth.login',
      filePath: 'src/auth.ts',
      externalPackage: null,
      symbolId: 'd'.repeat(64),
      diagnosticId: null,
      fileOutcomeId: null,
      createdAt: now,
    };

    const edgeRow = {
      id: EDGE_ID,
      investigationId: INV_ID,
      indexId: INDEX_ID,
      generation: 1,
      edgeKey: 'e'.repeat(64),
      sourceItemId: ITEM_ID,
      targetItemId: ITEM_ID,
      sourceItem: { evidenceKey: itemRow.evidenceKey },
      targetItem: { evidenceKey: itemRow.evidenceKey },
      relationType: 'CALLS',
      factStatus: 'VERIFIED_PRESENT',
      directionFromSeed: 'OUTGOING',
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: null,
      hopDistance: 1,
      symbolEdgeId: 'f'.repeat(64),
      moduleEdgeId: null,
      createdAt: now,
    };

    return {
      investigation: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === INV_ID ? invRow : null,
      },
      investigationEvidenceItem: {
        count: async () => 1,
        findMany: async () => [itemRow],
      },
      investigationEvidenceEdge: {
        count: async () => 1,
        findMany: async () => [edgeRow],
      },
      investigationEvidenceProvenance: {
        count: async () => 1,
      },
      $queryRaw: async () => [
        {
          id: PROV_ID,
          evidenceItemId: ITEM_ID,
          symptomId: SYMP_ID,
          localizationId: null,
          provenanceKey: '1'.repeat(64),
          role: 'LOCALIZATION_SEED',
          attributionCertainty: 'EXACT_SEED',
          hopDistance: 0,
          createdAt: now,
          totalCount: 1,
          maxAttrRank: 6,
          locId: null,
          locKey: null,
          locFilePath: null,
          locStartLine: null,
          locStartColumn: null,
          locMatchKind: null,
          locCertainty: null,
          locScore: null,
        },
      ],
    } as unknown as PrismaClient;
  }

  it('wires all four GET endpoints and returns validated envelopes', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-investigation-test', level: 'silent', env: 'test' }),
      prisma: makeReadPrisma('COMPLETED'),
    });

    const sumRes = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}`,
    });
    expect(sumRes.statusCode).toBe(200);
    expect(sumRes.json().investigation.evidenceCounts).toEqual({
      items: 1,
      edges: 1,
      provenance: 1,
    });

    const itemsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?limit=10`,
    });
    expect(itemsRes.statusCode).toBe(200);
    expect(itemsRes.json().items).toHaveLength(1);
    expect(itemsRes.json().items[0].provenanceCount).toBe(1);

    const edgesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/edges?limit=10`,
    });
    expect(edgesRes.statusCode).toBe(200);
    expect(edgesRes.json().edges).toHaveLength(1);
    expect(edgesRes.json().edges[0].sourceItemKey).toBe('c'.repeat(64));

    const symRes = await app.inject({
      method: 'GET',
      url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/symptoms/${SYMP_ID}/evidence?limit=10`,
    });
    expect(symRes.statusCode).toBe(200);
    expect(symRes.json().symptomId).toBe(SYMP_ID);
    expect(symRes.json().items).toHaveLength(1);

    await app.close();
  });

  it('rejects invalid params, limits, malformed/strict cursors, cross-endpoint/investigation/symptom cursors, and cross-repo access', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-investigation-test', level: 'silent', env: 'test' }),
      prisma: makeReadPrisma('COMPLETED'),
    });

    // Invalid UUIDs & limits -> 400 VALIDATION_ERROR
    for (const url of [
      `/api/v1/repositories/not-a-uuid/investigations/${INV_ID}`,
      `/api/v1/repositories/${REPO_ID}/investigations/not-a-uuid/evidence/items`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?limit=0`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/edges?limit=101`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/symptoms/not-a-uuid/evidence`,
    ]) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe('VALIDATION_ERROR');
    }

    // Malformed, unknown-field (.strict), cross-endpoint, cross-investigation, cross-symptom cursors -> 400 INVALID_CURSOR
    const baseItemCursor = {
      v: 1,
      endpoint: 'EVIDENCE_ITEMS',
      investigationId: INV_ID,
      filters: {
        itemKind: null,
        factStatus: null,
        attributionSummary: null,
        hopDistance: null,
      },
      hopDistance: 0,
      relevanceScore: 1000,
      evidenceKey: 'c'.repeat(64),
    };

    const cursorTests = [
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?cursor=bad-base64`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?cursor=${encodeEvidenceCursor({ ...baseItemCursor, extra: 1 })}`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?cursor=${encodeEvidenceCursor({ ...baseItemCursor, filters: { ...baseItemCursor.filters, extra: 1 } })}`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/edges?cursor=${encodeEvidenceCursor(baseItemCursor)}`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/evidence/items?cursor=${encodeEvidenceCursor({ ...baseItemCursor, investigationId: OTHER_INV_ID })}`,
      `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/symptoms/${SYMP_ID}/evidence?cursor=${encodeEvidenceCursor(
        {
          v: 1,
          endpoint: 'SYMPTOM_EVIDENCE',
          investigationId: INV_ID,
          symptomId: OTHER_SYMP_ID,
          filters: { itemKind: null, factStatus: null },
          hopDistance: 0,
          relevanceScore: 1000,
          evidenceKey: 'c'.repeat(64),
        },
      )}`,
    ];

    for (const url of cursorTests) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe('INVALID_CURSOR');
    }

    // Cross-repository & missing investigation -> 404 INVESTIGATION_NOT_FOUND
    for (const url of [
      `/api/v1/repositories/${OTHER_REPO_ID}/investigations/${INV_ID}`,
      `/api/v1/repositories/${OTHER_REPO_ID}/investigations/${INV_ID}/evidence/items`,
      `/api/v1/repositories/${REPO_ID}/investigations/${OTHER_INV_ID}/evidence/edges`,
    ]) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe('INVESTIGATION_NOT_FOUND');
    }

    await app.close();
  });

  it('enforces summary readability and 409 evidence lifecycle guards across QUEUED, RUNNING, FAILED, and CANCELLED', async () => {
    for (const [status, expectedCode] of [
      ['QUEUED', 'EVIDENCE_NOT_READY'],
      ['RUNNING', 'EVIDENCE_NOT_READY'],
      ['FAILED', 'EVIDENCE_UNAVAILABLE'],
      ['CANCELLED', 'EVIDENCE_UNAVAILABLE'],
    ] as const) {
      const app = buildApp({
        logger: createLogger({ service: 'api-investigation-test', level: 'silent', env: 'test' }),
        prisma: makeReadPrisma(status),
      });

      const sumRes = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}`,
      });
      expect(sumRes.statusCode).toBe(200);
      expect(sumRes.json().investigation.status).toBe(status);
      expect(sumRes.json().investigation.evidenceCounts).toBeNull();

      for (const suffix of ['evidence/items', 'evidence/edges', `symptoms/${SYMP_ID}/evidence`]) {
        const evRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${REPO_ID}/investigations/${INV_ID}/${suffix}`,
        });
        expect(evRes.statusCode).toBe(409);
        expect(evRes.json().error.code).toBe(expectedCode);
      }

      await app.close();
    }
  });
});
