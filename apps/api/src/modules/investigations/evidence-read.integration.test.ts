import { createHash, randomUUID } from 'node:crypto';
import {
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
  computeInvestigationLocalizationKey,
  computeInvestigationRequestDigest,
  GetInvestigationResponseSchema,
  ListEvidenceEdgesResponseSchema,
  ListEvidenceItemsResponseSchema,
  ListSymptomEvidenceResponseSchema,
  MAX_INLINE_PROVENANCE_PER_ITEM,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import {
  encodeEvidenceCursor,
  getInvestigationSummary,
  listInvestigationEvidenceEdges,
  listInvestigationEvidenceItems,
  listSymptomEvidence,
} from './evidence-read.service.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

describe('evidence-read.service PostgreSQL integration', () => {
  let prisma: PrismaClient;
  const createdRepoIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient(DB_URL);
  });

  afterAll(async () => {
    for (const repoId of createdRepoIds) {
      await prisma.investigation.deleteMany({ where: { repositoryId: repoId } });
      const indexes = await prisma.repositoryIndex.findMany({
        where: { revision: { repositoryId: repoId } },
        select: { id: true },
      });
      const indexIds = indexes.map((i) => i.id);
      if (indexIds.length > 0) {
        await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: { in: indexIds } } });
        await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
        await prisma.repositoryIndex.updateMany({
          where: { id: { in: indexIds } },
          data: { currentGenerationIndexId: null, currentGeneration: null },
        });
        await prisma.repositoryIndexGeneration.updateMany({
          where: { indexId: { in: indexIds }, retentionStatus: 'RETAINED' },
          data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
        });
        await prisma.repositoryIndexGeneration.deleteMany({ where: { indexId: { in: indexIds } } });
        await prisma.repositoryIndex.deleteMany({ where: { id: { in: indexIds } } });
      }
      await prisma.repository.deleteMany({ where: { id: repoId } });
    }
    await prisma.$disconnect();
  });

  async function seedEvidenceFixture() {
    const repoId = randomUUID();
    const otherRepoId = randomUUID();
    createdRepoIds.push(repoId, otherRepoId);

    const revId = randomUUID();
    const invId = randomUUID();
    const indexId = randomUUID();
    const gen1Id = randomUUID();
    const gen2Id = randomUUID();
    const investigationId = randomUUID();
    const sym1Id = randomUUID();
    const sym2Id = randomUUID();
    const loc1Id = randomUUID();
    const loc2Id = randomUUID();

    await prisma.repository.createMany({
      data: [
        {
          id: repoId,
          canonicalUrl: `https://github.com/forgelens/ev-read-${repoId.slice(0, 8)}`,
          provider: 'GITHUB',
          owner: 'forgelens',
          name: `ev-read-${repoId.slice(0, 8)}`,
        },
        {
          id: otherRepoId,
          canonicalUrl: `https://github.com/forgelens/ev-read-other-${otherRepoId.slice(0, 8)}`,
          provider: 'GITHUB',
          owner: 'forgelens',
          name: `ev-read-other-${otherRepoId.slice(0, 8)}`,
        },
      ],
    });

    await prisma.repositoryRevision.create({
      data: {
        id: revId,
        repositoryId: repoId,
        commitSha: sha40(`rev-${repoId}`),
        requestedRef: 'main',
        snapshotStatus: 'COMPLETED',
      },
    });

    await prisma.repositoryInventory.create({
      data: {
        id: invId,
        revisionId: revId,
        inventoryVersion: '1.1.0',
        idempotencyKey: `${revId}:1.1.0`,
        status: 'COMPLETED',
        generation: 1,
        completedAt: new Date(),
      },
    });

    await prisma.repositoryIndex.create({
      data: {
        id: indexId,
        revisionId: revId,
        analyzerVersion: '1.0.0',
        idempotencyKey: `${revId}:1.0.0`,
        generationCounter: 2,
      },
    });

    await prisma.repositoryIndexGeneration.create({
      data: {
        id: gen1Id,
        indexId,
        generation: 1,
        inventoryId: invId,
        revisionId: revId,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        completedAt: new Date(),
      },
    });

    // Newer generation 2 exists; pinned investigation on gen 1 must never resolve gen 2
    await prisma.repositoryIndexGeneration.create({
      data: {
        id: gen2Id,
        indexId,
        generation: 2,
        inventoryId: invId,
        revisionId: revId,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        completedAt: new Date(),
      },
    });

    await prisma.repositoryIndex.update({
      where: { id: indexId },
      data: { currentGenerationIndexId: indexId, currentGeneration: 2 },
    });

    const symIds = Array.from({ length: 5 }, (_, i) => sha64(`sym-${repoId}-${i}`));
    await prisma.repositorySymbol.createMany({
      data: symIds.map((symbolId, i) => ({
        indexId,
        generation: 1,
        symbolId,
        filePath: `src/file${i}.ts`,
        name: `fn${i}`,
        kind: 'FUNCTION',
        isExported: true,
        overloadIndex: 0,
        parametersJson: [],
        startLine: i + 1,
        startColumn: 1,
        endLine: i + 2,
        endColumn: 1,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      })),
    });

    const edgeIds = Array.from({ length: 4 }, (_, i) => sha64(`edge-${repoId}-${i}`));
    await prisma.repositorySymbolEdge.createMany({
      data: edgeIds.map((edgeId, i) => ({
        indexId,
        generation: 1,
        edgeId,
        edgeKind: 'CALLS',
        sourceFilePath: 'src/file0.ts',
        sourceSymbolId: symIds[0]!,
        targetFilePath: `src/file${i + 1}.ts`,
        targetSymbolId: symIds[i + 1]!,
        rawName: `fn${i + 1}`,
        resolutionStatus: 'RESOLVED_INTERNAL',
        startLine: i + 1,
        startColumn: 1,
        endLine: i + 1,
        endColumn: 10,
        semanticSource: 'TS_COMPILER_API',
      })),
    });

    await prisma.investigation.create({
      data: {
        id: investigationId,
        repositoryId: repoId,
        revisionId: revId,
        indexId,
        generationId: gen1Id,
        generation: 1,
        idempotencyKey: `idem-${investigationId}`,
        requestDigest: computeInvestigationRequestDigest({
          revisionId: revId,
          indexId,
          generationId: gen1Id,
          generation: 1,
          bugReport: 'Bug report',
          symptoms: ['sym1', 'sym2'],
        }),
        bugReport: 'Bug report',
        status: 'COMPLETED',
        attemptCount: 1,
        localizationOutcome: 'EXACT',
        evidenceStatus: 'PARTIAL',
        evidenceTruncated: true,
        evidenceExhaustedBudgetsJson: ['MAX_EVIDENCE_PROVENANCE'],
        evidenceBuildDigest: sha64(`build-${investigationId}`),
        startedAt: new Date(Date.now() - 500),
        completedAt: new Date(),
        durationMs: 500,
        symptoms: {
          create: [
            { id: sym1Id, ordinal: 0, description: 'sym1' },
            { id: sym2Id, ordinal: 1, description: 'sym2' },
          ],
        },
      },
    });

    await prisma.investigationLocalization.createMany({
      data: [
        {
          id: loc1Id,
          investigationId,
          symptomId: sym1Id,
          indexId,
          generation: 1,
          symbolId: symIds[0]!,
          localizationKey: computeInvestigationLocalizationKey({
            symptomId: sym1Id,
            matchKind: 'EXACT_SYMBOL',
            filePath: 'src/file0.ts',
            symbolId: symIds[0]!,
            startLine: 1,
            startColumn: 1,
          }),
          filePath: 'src/file0.ts',
          startLine: 1,
          startColumn: 1,
          matchKind: 'EXACT_SYMBOL',
          score: 1000,
          matchedToken: 'fn0',
          certainty: 'EXACT',
          evidenceGroupIdsJson: [`${sym1Id}::SYMBOL_NAME::fn0`],
        },
        {
          id: loc2Id,
          investigationId,
          symptomId: sym1Id,
          indexId,
          generation: 1,
          symbolId: symIds[1]!,
          localizationKey: computeInvestigationLocalizationKey({
            symptomId: sym1Id,
            matchKind: 'QUALIFIED_NAME',
            filePath: 'src/file1.ts',
            symbolId: symIds[1]!,
            startLine: 2,
            startColumn: 1,
          }),
          filePath: 'src/file1.ts',
          startLine: 2,
          startColumn: 1,
          matchKind: 'QUALIFIED_NAME',
          score: 800,
          matchedToken: 'fn1',
          certainty: 'AMBIGUOUS',
          ambiguityReason: 'MULTIPLE_SYMBOLS_MATCH_QUALIFIED_NAME',
          evidenceGroupIdsJson: [`${sym1Id}::QUALIFIED_NAME::fn1`],
        },
      ],
    });

    // 5 items: two with equal hopDistance=1 & relevanceScore=500 to test tie-breaker on evidenceKey
    const itemConfigs = [
      { idx: 0, hop: 0, score: 1000, attr: 'EXACT_SEED' as const },
      { idx: 1, hop: 1, score: 500, attr: 'TRAVERSAL_FROM_EXACT' as const },
      { idx: 2, hop: 1, score: 500, attr: 'TRAVERSAL_FROM_EXACT' as const },
      { idx: 3, hop: 1, score: 400, attr: 'TRAVERSAL_FROM_EXACT' as const },
      { idx: 4, hop: 2, score: 300, attr: 'CONTEXT_ONLY' as const },
    ];

    const itemIds: string[] = [];
    const itemKeys: string[] = [];
    for (const cfg of itemConfigs) {
      const id = randomUUID();
      const key = computeEvidenceItemKey({
        investigationId,
        itemKind: 'SYMBOL',
        symbolId: symIds[cfg.idx]!,
      });
      itemIds.push(id);
      itemKeys.push(key);
      await prisma.investigationEvidenceItem.create({
        data: {
          id,
          investigationId,
          indexId,
          generation: 1,
          evidenceKey: key,
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: cfg.attr,
          hopDistance: cfg.hop,
          relevanceScore: cfg.score,
          label: `fn${cfg.idx}`,
          filePath: `src/file${cfg.idx}.ts`,
          symbolId: symIds[cfg.idx]!,
        },
      });
    }

    // 4 edges
    for (let i = 0; i < 4; i += 1) {
      await prisma.investigationEvidenceEdge.create({
        data: {
          id: randomUUID(),
          investigationId,
          indexId,
          generation: 1,
          edgeKey: computeEvidenceEdgeKey({
            investigationId,
            sourceItemKey: itemKeys[0]!,
            targetItemKey: itemKeys[i + 1]!,
            relationType: 'CALLS',
            canonicalEdgeRef: edgeIds[i]!,
          }),
          sourceItemId: itemIds[0]!,
          targetItemId: itemIds[i + 1]!,
          relationType: 'CALLS',
          factStatus: 'VERIFIED_PRESENT',
          directionFromSeed: 'OUTGOING',
          resolutionStatus: 'RESOLVED_INTERNAL',
          hopDistance: i === 3 ? 2 : 1,
          symbolEdgeId: edgeIds[i]!,
        },
      });
    }

    // Item 0 gets 30 provenance rows (28 on sym2 + 2 on sym1) to test MAX_INLINE_PROVENANCE_PER_ITEM=25
    // and attribution precedence (EXACT_SEED wins even if stored column were lower)
    // and symptom deduplication (sym1 has 2 provenance records for item 0 -> item 0 returned once!)
    const provData: Array<{
      id: string;
      investigationId: string;
      indexId: string;
      generation: number;
      evidenceItemId: string;
      symptomId: string;
      localizationId: string | null;
      provenanceKey: string;
      role: 'LOCALIZATION_SEED' | 'GRAPH_NEIGHBOR';
      attributionCertainty: 'EXACT_SEED' | 'TRAVERSAL_FROM_EXACT' | 'CONTEXT_ONLY';
      hopDistance: number;
    }> = [
      {
        id: randomUUID(),
        investigationId,
        indexId,
        generation: 1,
        evidenceItemId: itemIds[0]!,
        symptomId: sym1Id,
        localizationId: loc1Id,
        provenanceKey: computeEvidenceProvenanceKey({
          investigationId,
          evidenceItemKey: itemKeys[0]!,
          symptomId: sym1Id,
          localizationId: loc1Id,
          role: 'LOCALIZATION_SEED',
        }),
        role: 'LOCALIZATION_SEED' as const,
        attributionCertainty: 'EXACT_SEED' as const,
        hopDistance: 0,
      },
      {
        id: randomUUID(),
        investigationId,
        indexId,
        generation: 1,
        evidenceItemId: itemIds[0]!,
        symptomId: sym1Id,
        localizationId: loc2Id,
        provenanceKey: computeEvidenceProvenanceKey({
          investigationId,
          evidenceItemKey: itemKeys[0]!,
          symptomId: sym1Id,
          localizationId: loc2Id,
          role: 'GRAPH_NEIGHBOR',
        }),
        role: 'GRAPH_NEIGHBOR' as const,
        attributionCertainty: 'TRAVERSAL_FROM_EXACT' as const,
        hopDistance: 1,
      },
    ];

    for (let i = 0; i < 28; i += 1) {
      provData.push({
        id: randomUUID(),
        investigationId,
        indexId,
        generation: 1,
        evidenceItemId: itemIds[0]!,
        symptomId: sym2Id,
        localizationId: null,
        provenanceKey: sha64(`prov-extra-${investigationId}-${i}`),
        role: 'GRAPH_NEIGHBOR' as const,
        attributionCertainty: 'CONTEXT_ONLY' as const,
        hopDistance: 2,
      });
    }

    // Also link item 1 to sym1 with localizationId=null
    provData.push({
      id: randomUUID(),
      investigationId,
      indexId,
      generation: 1,
      evidenceItemId: itemIds[1]!,
      symptomId: sym1Id,
      localizationId: null,
      provenanceKey: computeEvidenceProvenanceKey({
        investigationId,
        evidenceItemKey: itemKeys[1]!,
        symptomId: sym1Id,
        localizationId: null,
        role: 'GRAPH_NEIGHBOR',
      }),
      role: 'GRAPH_NEIGHBOR' as const,
      attributionCertainty: 'TRAVERSAL_FROM_EXACT' as const,
      hopDistance: 1,
    });

    await prisma.investigationEvidenceProvenance.createMany({ data: provData });

    return {
      repoId,
      otherRepoId,
      indexId,
      gen1Id,
      investigationId,
      sym1Id,
      sym2Id,
      itemIds,
      itemKeys,
    };
  }

  it('returns summary with exact counts, pinned generation=1, and rejects cross-repository access', async () => {
    const f = await seedEvidenceFixture();
    const summary = await getInvestigationSummary(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
    });

    GetInvestigationResponseSchema.parse(summary);
    expect(summary.investigation.generation).toBe(1);
    expect(summary.investigation.evidenceCounts).toEqual({
      items: 5,
      edges: 4,
      provenance: 31,
    });
    expect(summary.investigation).not.toHaveProperty('claimToken');
    expect(summary.investigation).not.toHaveProperty('queuedOutboxEventId');

    await expect(
      getInvestigationSummary(prisma, {
        repositoryId: f.otherRepoId,
        investigationId: f.investigationId,
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'INVESTIGATION_NOT_FOUND' });
  });

  it('enforces lifecycle visibility guards on summary and evidence endpoints', async () => {
    const f = await seedEvidenceFixture();
    const queuedInvId = randomUUID();
    const failedInvId = randomUUID();

    await prisma.investigation.createMany({
      data: [
        {
          id: queuedInvId,
          repositoryId: f.repoId,
          revisionId: (
            await prisma.investigation.findUniqueOrThrow({ where: { id: f.investigationId } })
          ).revisionId,
          indexId: f.indexId,
          generationId: f.gen1Id,
          generation: 1,
          idempotencyKey: `q-${queuedInvId}`,
          requestDigest: sha64(`dq-${queuedInvId}`),
          bugReport: 'queued',
          status: 'QUEUED',
          queuedOutboxEventId: randomUUID(),
        },
        {
          id: failedInvId,
          repositoryId: f.repoId,
          revisionId: (
            await prisma.investigation.findUniqueOrThrow({ where: { id: f.investigationId } })
          ).revisionId,
          indexId: f.indexId,
          generationId: f.gen1Id,
          generation: 1,
          idempotencyKey: `f-${failedInvId}`,
          requestDigest: sha64(`df-${failedInvId}`),
          bugReport: 'failed',
          status: 'FAILED',
          completedAt: new Date(),
          errorCode: 'ERR',
        },
      ],
    });

    const qSum = await getInvestigationSummary(prisma, {
      repositoryId: f.repoId,
      investigationId: queuedInvId,
    });
    expect(qSum.investigation.evidenceCounts).toBeNull();

    await expect(
      listInvestigationEvidenceItems(prisma, {
        repositoryId: f.repoId,
        investigationId: queuedInvId,
        query: { limit: 50 },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EVIDENCE_NOT_READY' });

    await expect(
      listInvestigationEvidenceEdges(prisma, {
        repositoryId: f.repoId,
        investigationId: failedInvId,
        query: { limit: 50 },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EVIDENCE_UNAVAILABLE' });
  });

  it('paginates items and edges via keyset without gaps, caps inline provenance at 25, and avoids N+1', async () => {
    const f = await seedEvidenceFixture();
    let rawQueryCount = 0;
    const countedPrisma = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === '$queryRaw') {
          return (...args: Parameters<typeof target.$queryRaw>) => {
            rawQueryCount += 1;
            return target.$queryRaw(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    // Items: page 1 (2 items), page 2 (2 items), page 3 (1 item)
    const p1 = await listInvestigationEvidenceItems(countedPrisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2 },
    });
    ListEvidenceItemsResponseSchema.parse(p1);
    expect(p1.hasMore).toBe(true);
    expect(p1.items).toHaveLength(2);
    expect(p1.items[0]!.provenance).toHaveLength(MAX_INLINE_PROVENANCE_PER_ITEM);
    expect(p1.items[0]!.provenanceCount).toBe(30);
    expect(p1.items[0]!.provenanceTruncated).toBe(true);
    expect(p1.items[0]!.attributionSummary).toBe('EXACT_SEED');
    // Only 1 $queryRaw provenance batch for the entire page (no N+1)
    expect(rawQueryCount).toBe(1);

    const p2 = await listInvestigationEvidenceItems(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2, cursor: p1.nextCursor! },
    });
    const p3 = await listInvestigationEvidenceItems(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2, cursor: p2.nextCursor! },
    });
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeNull();

    const allKeys = [...p1.items, ...p2.items, ...p3.items].map((i) => i.evidenceKey);
    expect(allKeys).toHaveLength(5);
    expect(new Set(allKeys).size).toBe(5);

    // Equal hop=1, score=500 items must be ordered strictly by evidenceKey ASC
    const tiedItems = [...p1.items, ...p2.items].filter(
      (i) => i.hopDistance === 1 && i.relevanceScore === 500,
    );
    expect(tiedItems).toHaveLength(2);
    expect(tiedItems[0]!.evidenceKey < tiedItems[1]!.evidenceKey).toBe(true);

    // Edges keyset pagination (limit=2 -> 2 pages of 2)
    const e1 = await listInvestigationEvidenceEdges(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2 },
    });
    ListEvidenceEdgesResponseSchema.parse(e1);
    expect(e1.hasMore).toBe(true);
    expect(e1.edges[0]!.sourceItemKey).toBe(f.itemKeys[0]);

    const e2 = await listInvestigationEvidenceEdges(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2, cursor: e1.nextCursor! },
    });
    expect(e2.hasMore).toBe(false);
    const allEdgeKeys = [...e1.edges, ...e2.edges].map((e) => e.edgeKey);
    expect(new Set(allEdgeKeys).size).toBe(4);
  });

  it('deduplicates symptom evidence, attaches localization context, and rejects tampered/mismatched cursors', async () => {
    const f = await seedEvidenceFixture();

    const symRes = await listSymptomEvidence(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      symptomId: f.sym1Id,
      query: { limit: 10 },
    });
    ListSymptomEvidenceResponseSchema.parse(symRes);
    // Item 0 has 2 provenance records for sym1Id + Item 1 has 1 -> 2 distinct items returned
    expect(symRes.items).toHaveLength(2);
    expect(symRes.items[0]!.provenanceCount).toBe(2);
    expect(symRes.items[0]!.provenance[0]!.localization?.localizationId).toBeDefined();
    expect(symRes.items[1]!.provenance[0]!.localization).toBeNull();

    // Non-member symptom -> 404
    await expect(
      listSymptomEvidence(prisma, {
        repositoryId: f.repoId,
        investigationId: f.investigationId,
        symptomId: randomUUID(),
        query: { limit: 10 },
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'SYMPTOM_NOT_FOUND' });

    // Malformed cursor -> 400 INVALID_CURSOR
    await expect(
      listInvestigationEvidenceItems(prisma, {
        repositoryId: f.repoId,
        investigationId: f.investigationId,
        query: { limit: 10, cursor: 'not-valid-base64!!!' },
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CURSOR' });

    // Cursor from another investigation -> 400 INVALID_CURSOR
    const wrongInvCursor = encodeEvidenceCursor({
      v: 1,
      endpoint: 'EVIDENCE_ITEMS',
      investigationId: randomUUID(),
      filters: {
        itemKind: null,
        factStatus: null,
        attributionSummary: null,
        hopDistance: null,
      },
      hopDistance: 0,
      relevanceScore: 1000,
      evidenceKey: 'a'.repeat(64),
    });
    await expect(
      listInvestigationEvidenceItems(prisma, {
        repositoryId: f.repoId,
        investigationId: f.investigationId,
        query: { limit: 10, cursor: wrongInvCursor },
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CURSOR' });

    // Cursor with mismatched filter -> 400 INVALID_CURSOR
    const p1 = await listInvestigationEvidenceItems(prisma, {
      repositoryId: f.repoId,
      investigationId: f.investigationId,
      query: { limit: 2 },
    });
    await expect(
      listInvestigationEvidenceItems(prisma, {
        repositoryId: f.repoId,
        investigationId: f.investigationId,
        query: { limit: 2, itemKind: 'SYMBOL', cursor: p1.nextCursor! },
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CURSOR' });

    // Symptom cursor reused on wrong symptom -> 400 INVALID_CURSOR
    const symCursorForSym1 = encodeEvidenceCursor({
      v: 1,
      endpoint: 'SYMPTOM_EVIDENCE',
      investigationId: f.investigationId,
      symptomId: f.sym1Id,
      filters: { itemKind: null, factStatus: null },
      hopDistance: 0,
      relevanceScore: 1000,
      evidenceKey: f.itemKeys[0]!,
    });
    await expect(
      listSymptomEvidence(prisma, {
        repositoryId: f.repoId,
        investigationId: f.investigationId,
        symptomId: f.sym2Id,
        query: { limit: 10, cursor: symCursorForSym1 },
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_CURSOR' });
  });

  describe('Fastify HTTP app.inject end-to-end over PostgreSQL', () => {
    const httpLogger = createLogger({
      service: 'api-evidence-http-int-test',
      level: 'silent',
      env: 'test',
    });

    it('serves all four GET endpoints end-to-end with pagination, filters, empty pages, and pinned generation', async () => {
      const f = await seedEvidenceFixture();
      const app = buildApp({ logger: httpLogger, prisma });

      try {
        // 1. Summary endpoint
        const sumRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}`,
        });
        expect(sumRes.statusCode).toBe(200);
        const sumBody = GetInvestigationResponseSchema.parse(sumRes.json());
        expect(sumBody.investigation.generation).toBe(1);
        expect(sumBody.investigation.evidenceCounts).toEqual({
          items: 5,
          edges: 4,
          provenance: 31,
        });
        expect(sumBody.investigation).not.toHaveProperty('claimToken');
        expect(sumBody.investigation).not.toHaveProperty('queuedOutboxEventId');

        // 2. Evidence items multi-page pagination
        const itemPage1Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?limit=2`,
        });
        expect(itemPage1Res.statusCode).toBe(200);
        const itemPage1 = ListEvidenceItemsResponseSchema.parse(itemPage1Res.json());
        expect(itemPage1.generation).toBe(1);
        expect(itemPage1.hasMore).toBe(true);
        expect(itemPage1.items).toHaveLength(2);
        expect(itemPage1.items[0]!.provenanceCount).toBe(30);
        expect(itemPage1.items[0]!.provenanceTruncated).toBe(true);
        expect(itemPage1.items[0]!.provenance).toHaveLength(MAX_INLINE_PROVENANCE_PER_ITEM);

        const itemPage2Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?limit=2&cursor=${encodeURIComponent(itemPage1.nextCursor!)}`,
        });
        const itemPage2 = ListEvidenceItemsResponseSchema.parse(itemPage2Res.json());
        const itemPage3Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?limit=2&cursor=${encodeURIComponent(itemPage2.nextCursor!)}`,
        });
        const itemPage3 = ListEvidenceItemsResponseSchema.parse(itemPage3Res.json());
        expect(itemPage3.hasMore).toBe(false);
        expect(itemPage3.nextCursor).toBeNull();
        const collectedItemKeys = [...itemPage1.items, ...itemPage2.items, ...itemPage3.items].map(
          (i) => i.evidenceKey,
        );
        expect(new Set(collectedItemKeys).size).toBe(5);

        // Item filters & empty page
        const filteredItemsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?itemKind=SYMBOL&factStatus=VERIFIED_PRESENT&attributionSummary=EXACT_SEED&hopDistance=0`,
        });
        expect(filteredItemsRes.statusCode).toBe(200);
        const filteredItems = ListEvidenceItemsResponseSchema.parse(filteredItemsRes.json());
        expect(filteredItems.items).toHaveLength(1);
        expect(filteredItems.items[0]!.evidenceKey).toBe(f.itemKeys[0]);

        const emptyItemsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?itemKind=EXTERNAL_PACKAGE`,
        });
        expect(emptyItemsRes.statusCode).toBe(200);
        const emptyItems = ListEvidenceItemsResponseSchema.parse(emptyItemsRes.json());
        expect(emptyItems.items).toEqual([]);
        expect(emptyItems.hasMore).toBe(false);
        expect(emptyItems.nextCursor).toBeNull();

        // 3. Evidence edges multi-page pagination, filters & empty page
        const edgePage1Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/edges?limit=2&relationType=CALLS&factStatus=VERIFIED_PRESENT&directionFromSeed=OUTGOING`,
        });
        expect(edgePage1Res.statusCode).toBe(200);
        const edgePage1 = ListEvidenceEdgesResponseSchema.parse(edgePage1Res.json());
        expect(edgePage1.generation).toBe(1);
        expect(edgePage1.hasMore).toBe(true);
        expect(edgePage1.edges[0]!.sourceItemKey).toBe(f.itemKeys[0]);

        const edgePage2Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/edges?limit=2&relationType=CALLS&factStatus=VERIFIED_PRESENT&directionFromSeed=OUTGOING&cursor=${encodeURIComponent(edgePage1.nextCursor!)}`,
        });
        const edgePage2 = ListEvidenceEdgesResponseSchema.parse(edgePage2Res.json());
        expect(edgePage2.hasMore).toBe(false);
        expect(edgePage2.nextCursor).toBeNull();
        expect(new Set([...edgePage1.edges, ...edgePage2.edges].map((e) => e.edgeKey)).size).toBe(
          4,
        );

        const emptyEdgesRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/edges?relationType=EXTENDS`,
        });
        expect(emptyEdgesRes.statusCode).toBe(200);
        const emptyEdges = ListEvidenceEdgesResponseSchema.parse(emptyEdgesRes.json());
        expect(emptyEdges.edges).toEqual([]);
        expect(emptyEdges.hasMore).toBe(false);
        expect(emptyEdges.nextCursor).toBeNull();

        // 4. Symptom evidence endpoint (no provenance leaked from sym2)
        const symRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/symptoms/${f.sym1Id}/evidence?limit=10`,
        });
        expect(symRes.statusCode).toBe(200);
        const symBody = ListSymptomEvidenceResponseSchema.parse(symRes.json());
        expect(symBody.generation).toBe(1);
        expect(symBody.items).toHaveLength(2);
        expect(symBody.items[0]!.provenanceCount).toBe(2);
        expect(symBody.items[0]!.provenance.every((p) => p.symptomId === f.sym1Id)).toBe(true);
        expect(symBody.items[0]!.provenance[0]!.localization?.localizationId).toBeDefined();
        expect(symBody.items[1]!.provenance[0]!.localization).toBeNull();
      } finally {
        await app.close();
      }
    });

    it('rejects malformed, strict-unknown-field, and cross-context cursors and enforces lifecycle/scope HTTP status codes', async () => {
      const f = await seedEvidenceFixture();
      const app = buildApp({ logger: httpLogger, prisma });

      try {
        const p1Res = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?limit=2`,
        });
        const p1Cursor = ListEvidenceItemsResponseSchema.parse(p1Res.json()).nextCursor!;
        const decodedP1 = JSON.parse(Buffer.from(p1Cursor, 'base64url').toString('utf8')) as Record<
          string,
          unknown
        >;

        const invalidCursorUrls = [
          `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?cursor=bad-cursor!!!`,
          `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?cursor=${encodeEvidenceCursor({ ...decodedP1, extraField: true })}`,
          `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/edges?cursor=${encodeURIComponent(p1Cursor)}`,
          `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/evidence/items?cursor=${encodeEvidenceCursor({ ...decodedP1, investigationId: randomUUID() })}`,
          `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/symptoms/${f.sym2Id}/evidence?cursor=${encodeEvidenceCursor(
            {
              v: 1,
              endpoint: 'SYMPTOM_EVIDENCE',
              investigationId: f.investigationId,
              symptomId: f.sym1Id,
              filters: { itemKind: null, factStatus: null },
              hopDistance: 0,
              relevanceScore: 1000,
              evidenceKey: f.itemKeys[0]!,
            },
          )}`,
        ];

        for (const url of invalidCursorUrls) {
          const r = await app.inject({ method: 'GET', url });
          expect(r.statusCode).toBe(400);
          expect(r.json().error.code).toBe('INVALID_CURSOR');
        }

        // Cross-repo & missing -> 404
        for (const url of [
          `/api/v1/repositories/${f.otherRepoId}/investigations/${f.investigationId}`,
          `/api/v1/repositories/${f.otherRepoId}/investigations/${f.investigationId}/evidence/items`,
          `/api/v1/repositories/${f.repoId}/investigations/${randomUUID()}/evidence/edges`,
        ]) {
          const r = await app.inject({ method: 'GET', url });
          expect(r.statusCode).toBe(404);
          expect(r.json().error.code).toBe('INVESTIGATION_NOT_FOUND');
        }

        const wrongSymRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${f.repoId}/investigations/${f.investigationId}/symptoms/${randomUUID()}/evidence`,
        });
        expect(wrongSymRes.statusCode).toBe(404);
        expect(wrongSymRes.json().error.code).toBe('SYMPTOM_NOT_FOUND');

        // Lifecycle guards: QUEUED, RUNNING, FAILED, CANCELLED
        const baseInv = await prisma.investigation.findUniqueOrThrow({
          where: { id: f.investigationId },
        });
        const lifecycleCases = [
          { status: 'QUEUED' as const, code: 'EVIDENCE_NOT_READY' },
          { status: 'RUNNING' as const, code: 'EVIDENCE_NOT_READY' },
          { status: 'FAILED' as const, code: 'EVIDENCE_UNAVAILABLE' },
          { status: 'CANCELLED' as const, code: 'EVIDENCE_UNAVAILABLE' },
        ];

        for (const lc of lifecycleCases) {
          const invId = randomUUID();
          const symId = randomUUID();
          await prisma.investigation.create({
            data: {
              id: invId,
              repositoryId: f.repoId,
              revisionId: baseInv.revisionId,
              indexId: f.indexId,
              generationId: f.gen1Id,
              generation: 1,
              idempotencyKey: `lc-${lc.status}-${invId}`,
              requestDigest: sha64(`lc-${invId}`),
              bugReport: lc.status,
              status: lc.status,
              attemptCount: lc.status === 'QUEUED' ? 0 : 1,
              queuedOutboxEventId: lc.status === 'QUEUED' ? randomUUID() : null,
              claimToken: lc.status === 'RUNNING' ? randomUUID() : null,
              leaseExpiresAt: lc.status === 'RUNNING' ? new Date(Date.now() + 60_000) : null,
              startedAt: lc.status === 'QUEUED' ? null : new Date(),
              completedAt: lc.status === 'FAILED' || lc.status === 'CANCELLED' ? new Date() : null,
              errorCode: lc.status === 'FAILED' ? 'ERR' : null,
              symptoms: {
                create: { id: symId, ordinal: 0, description: 's' },
              },
            },
          });

          const sumRes = await app.inject({
            method: 'GET',
            url: `/api/v1/repositories/${f.repoId}/investigations/${invId}`,
          });
          expect(sumRes.statusCode).toBe(200);
          expect(sumRes.json().investigation.status).toBe(lc.status);
          expect(sumRes.json().investigation.evidenceCounts).toBeNull();

          for (const suffix of ['evidence/items', 'evidence/edges', `symptoms/${symId}/evidence`]) {
            const evRes = await app.inject({
              method: 'GET',
              url: `/api/v1/repositories/${f.repoId}/investigations/${invId}/${suffix}`,
            });
            expect(evRes.statusCode).toBe(409);
            expect(evRes.json().error.code).toBe(lc.code);
          }
        }
      } finally {
        await app.close();
      }
    });
  });
});
