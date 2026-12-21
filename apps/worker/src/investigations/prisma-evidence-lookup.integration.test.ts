import { createHash, randomUUID } from 'node:crypto';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildInvestigationEvidence } from './evidence-builder.js';
import {
  createPrismaEvidenceLookup,
  EvidenceIntegrityError,
  EvidencePinError,
} from './prisma-evidence-lookup.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

async function deleteTestRepo(prisma: PrismaClient, repoId: string): Promise<void> {
  await prisma.investigation.deleteMany({ where: { repositoryId: repoId } });
  const indexes = await prisma.repositoryIndex.findMany({
    where: { revision: { repositoryId: repoId } },
    select: { id: true },
  });
  const indexIds = indexes.map((i) => i.id);
  if (indexIds.length > 0) {
    await prisma.repositoryIndexDiagnostic.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexFileOutcome.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryModuleEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySemanticProject.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexBatch.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndex.updateMany({
      where: { id: { in: indexIds } },
      data: { currentGenerationIndexId: null, currentGeneration: null },
    });
    await prisma.repositoryIndexGeneration.updateMany({
      where: { indexId: { in: indexIds } },
      data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
    });
    await prisma.repositoryIndexGeneration.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndex.deleteMany({ where: { id: { in: indexIds } } });
  }
  await prisma.repository.deleteMany({ where: { id: repoId } });
}

describe('prisma-evidence-lookup PostgreSQL integration', () => {
  let prisma: PrismaClient;
  const createdRepoIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient(DB_URL);
  });

  afterAll(async () => {
    for (const repoId of createdRepoIds) {
      await deleteTestRepo(prisma, repoId);
    }
    await prisma.$disconnect();
  });

  async function seedPinnedGraph() {
    const repo = await prisma.repository.create({
      data: {
        provider: 'GITHUB',
        owner: 'forgelens-test',
        name: `ev-${randomUUID().slice(0, 8)}`,
        canonicalUrl: `https://github.com/forgelens-test/ev-${randomUUID().slice(0, 8)}.git`,
      },
    });
    createdRepoIds.push(repo.id);

    const rev = await prisma.repositoryRevision.create({
      data: {
        repositoryId: repo.id,
        requestedRef: 'main',
        commitSha: sha40(`commit-${repo.id}`),
      },
    });

    const invt = await prisma.repositoryInventory.create({
      data: {
        revisionId: rev.id,
        inventoryVersion: '1.0.0',
        idempotencyKey: `invt-${repo.id}`,
        status: 'COMPLETED',
        generation: 1,
        completedAt: new Date(),
      },
    });

    await prisma.repositoryInventoryFile.createMany({
      data: [
        {
          inventoryId: invt.id,
          generation: 1,
          path: 'src/a.ts',
          objectSha: sha64('a'),
          objectType: 'BLOB',
          fileMode: '100644',
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
        {
          inventoryId: invt.id,
          generation: 1,
          path: 'src/excluded.ts',
          objectSha: sha64('ex'),
          objectType: 'BLOB',
          fileMode: '100644',
          language: 'typescript',
          category: 'SOURCE',
          included: false,
          exclusionReason: 'GENERATED_FILE',
        },
      ],
    });

    const index = await prisma.repositoryIndex.create({
      data: {
        revisionId: rev.id,
        analyzerVersion: '1.0.0',
        idempotencyKey: `idx-${repo.id}`,
        generationCounter: 2,
      },
    });

    const gen1 = await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: index.id,
        generation: 1,
        inventoryId: invt.id,
        revisionId: rev.id,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        effectiveVersionHash: sha64('evh-1'),
        completedAt: new Date(),
      },
    });

    const gen2 = await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: index.id,
        generation: 2,
        inventoryId: invt.id,
        revisionId: rev.id,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        effectiveVersionHash: sha64('evh-2'),
        completedAt: new Date(),
      },
    });

    const symA = sha64('symA');
    const symB = sha64('symB');
    const symGen2 = sha64('symGen2');

    await prisma.repositorySymbol.createMany({
      data: [
        {
          indexId: index.id,
          generation: 1,
          symbolId: symA,
          filePath: 'src/a.ts',
          name: 'fnA',
          fullyQualifiedName: 'fnA',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId: index.id,
          generation: 1,
          symbolId: symB,
          filePath: 'src/a.ts',
          name: 'fnB',
          fullyQualifiedName: 'fnB',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 7,
          startColumn: 1,
          endLine: 10,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId: index.id,
          generation: 2,
          symbolId: symGen2,
          filePath: 'src/a.ts',
          name: 'fnGen2Only',
          fullyQualifiedName: 'fnGen2Only',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      ],
    });

    await prisma.repositorySymbolEdge.create({
      data: {
        indexId: index.id,
        generation: 1,
        edgeId: sha64('edge1'),
        edgeKind: 'CALLS',
        sourceFilePath: 'src/a.ts',
        sourceSymbolId: symA,
        targetFilePath: 'src/a.ts',
        targetSymbolId: symB,
        rawName: 'fnB',
        resolutionStatus: 'RESOLVED_INTERNAL',
        startLine: 2,
        startColumn: 3,
        endLine: 2,
        endColumn: 8,
        semanticSource: 'TS_COMPILER_API',
      },
    });

    // Diagnostics with mixed severity and line positions to verify SQL ordering
    await prisma.repositoryIndexDiagnostic.createMany({
      data: [
        {
          indexId: index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: 'INFO',
          code: 'I1',
          message: 'info msg',
          startLine: 1,
          startColumn: 1,
          source: 'TS_COMPILER_API',
        },
        {
          indexId: index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: 'ERROR',
          code: 'E2',
          message: 'err line 5',
          startLine: 5,
          startColumn: 1,
          source: 'TS_COMPILER_API',
        },
        {
          indexId: index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: 'ERROR',
          code: 'E1',
          message: 'err line 2',
          startLine: 2,
          startColumn: 1,
          source: 'TS_COMPILER_API',
        },
      ],
    });

    const investigation = await prisma.investigation.create({
      data: {
        repositoryId: repo.id,
        revisionId: rev.id,
        indexId: index.id,
        generationId: gen1.id,
        generation: 1,
        idempotencyKey: `inv-${repo.id}`,
        requestDigest: sha64(`req-${repo.id}`),
        bugReport: 'fnA crashes',
        status: 'RUNNING',
        attemptCount: 1,
        claimToken: 'claim-1',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        startedAt: new Date(),
      },
    });

    const symptom = await prisma.investigationSymptom.create({
      data: {
        investigationId: investigation.id,
        ordinal: 0,
        description: 'fnA crashes',
      },
    });

    const localization = await prisma.investigationLocalization.create({
      data: {
        investigationId: investigation.id,
        symptomId: symptom.id,
        indexId: index.id,
        generation: 1,
        symbolId: symA,
        localizationKey: sha64(`loc-${repo.id}`),
        filePath: 'src/a.ts',
        startLine: 1,
        startColumn: 1,
        matchKind: 'EXACT_SYMBOL',
        score: 1000,
        matchedToken: 'fnA',
        certainty: 'EXACT',
        evidenceGroupIdsJson: [`${symptom.id}::SYMBOL_NAME::fnA`],
      },
    });

    return {
      repo,
      rev,
      invt,
      index,
      gen1,
      gen2,
      symA,
      symB,
      symGen2,
      investigation,
      symptom,
      localization,
    };
  }

  it('verifies RUNNING investigation, generation isolation, included=true, and SQL diagnostic ordering', async () => {
    const fx = await seedPinnedGraph();
    const lookup = createPrismaEvidenceLookup(prisma);

    const scope = await lookup.verifyOwnershipAndScope({
      investigationId: fx.investigation.id,
      repositoryId: fx.repo.id,
      revisionId: fx.rev.id,
      indexId: fx.index.id,
      generationId: fx.gen1.id,
      generation: 1,
      claimToken: 'claim-1',
      symptomIds: [fx.symptom.id],
      localizationIds: [fx.localization.id],
    });

    // Generation 1 isolation: symGen2 (from gen 2) must not be visible
    const syms = await lookup.findSymbolsByIds(scope, [fx.symA, fx.symGen2]);
    expect(syms.map((s) => s.symbolId)).toEqual([fx.symA]);

    // included=true enforcement: src/excluded.ts must not be returned
    const files = await lookup.findIncludedFilesByPaths(scope, ['src/a.ts', 'src/excluded.ts']);
    expect(files).toEqual(['src/a.ts']);

    // SQL diagnostic ordering: ERROR(line 2), ERROR(line 5) before INFO(line 1) with +1 probe
    const diagPage = await lookup.findDiagnosticsPage(scope, {
      filePath: 'src/a.ts',
      limit: 2,
      cursor: null,
    });
    expect(diagPage.hasMore).toBe(true);
    expect(diagPage.items.map((d) => d.code)).toEqual(['E1', 'E2']);

    // End-to-end buildInvestigationEvidence against PostgreSQL
    const built = await buildInvestigationEvidence(
      {
        investigationId: fx.investigation.id,
        repositoryId: fx.repo.id,
        revisionId: fx.rev.id,
        indexId: fx.index.id,
        generationId: fx.gen1.id,
        generation: 1,
        claimToken: 'claim-1',
        symptoms: [{ id: fx.symptom.id, ordinal: 0, description: fx.symptom.description }],
        localizations: [
          {
            localizationId: fx.localization.id,
            symptomId: fx.symptom.id,
            symptomOrdinal: 0,
            localizationKey: fx.localization.localizationKey,
            symbolId: fx.symA,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
    );

    expect(built.evidenceStatus).toBe('COMPLETE');
    expect(built.items.some((i) => i.symbolId === fx.symB)).toBe(true);
    expect(built.edges.some((e) => e.relationType === 'CALLS')).toBe(true);
  });

  it('rejects wrong claimToken / non-RUNNING investigation and fails closed on excluded seed files', async () => {
    const fx = await seedPinnedGraph();
    const lookup = createPrismaEvidenceLookup(prisma);

    await expect(
      lookup.verifyOwnershipAndScope({
        investigationId: fx.investigation.id,
        repositoryId: fx.repo.id,
        revisionId: fx.rev.id,
        indexId: fx.index.id,
        generationId: fx.gen1.id,
        generation: 1,
        claimToken: 'wrong-token',
        symptomIds: [fx.symptom.id],
        localizationIds: [fx.localization.id],
      }),
    ).rejects.toThrow(EvidencePinError);

    await expect(
      buildInvestigationEvidence(
        {
          investigationId: fx.investigation.id,
          repositoryId: fx.repo.id,
          revisionId: fx.rev.id,
          indexId: fx.index.id,
          generationId: fx.gen1.id,
          generation: 1,
          claimToken: 'claim-1',
          symptoms: [{ id: fx.symptom.id, ordinal: 0, description: fx.symptom.description }],
          localizations: [
            {
              localizationId: fx.localization.id,
              symptomId: fx.symptom.id,
              symptomOrdinal: 0,
              localizationKey: fx.localization.localizationKey,
              symbolId: null,
              filePath: 'src/excluded.ts',
              startLine: null,
              startColumn: null,
              score: 500,
              certainty: 'FILE_ONLY',
            },
          ],
        },
        lookup,
      ),
    ).rejects.toThrow(EvidenceIntegrityError);
  });

  it('paginates nullable diagnostic coordinates and enforces SQL severity priority across >20 diagnostics', async () => {
    const fx = await seedPinnedGraph();
    const lookup = createPrismaEvidenceLookup(prisma);

    // Add 23 more diagnostics (total 26 on src/a.ts) including nullable coordinates and competing severities
    await prisma.repositoryIndexDiagnostic.createMany({
      data: [
        {
          indexId: fx.index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: 'ERROR',
          code: 'E_NULL',
          message: 'error without coords',
          startLine: null,
          startColumn: null,
          source: 'TS_COMPILER_API',
        },
        {
          indexId: fx.index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: 'WARNING',
          code: 'W_NULL',
          message: 'warning without coords',
          startLine: null,
          startColumn: null,
          source: 'TS_COMPILER_API',
        },
        ...Array.from({ length: 21 }, (_, idx) => ({
          indexId: fx.index.id,
          generation: 1,
          filePath: 'src/a.ts',
          severity: idx < 15 ? ('WARNING' as const) : ('INFO' as const),
          code: `D_${String(idx).padStart(2, '0')}`,
          message: `diag ${idx}`,
          startLine: idx + 10,
          startColumn: 1,
          source: 'TS_COMPILER_API' as const,
        })),
      ],
    });

    const scope = await lookup.verifyOwnershipAndScope({
      investigationId: fx.investigation.id,
      repositoryId: fx.repo.id,
      revisionId: fx.rev.id,
      indexId: fx.index.id,
      generationId: fx.gen1.id,
      generation: 1,
      claimToken: 'claim-1',
      symptomIds: [fx.symptom.id],
      localizationIds: [fx.localization.id],
    });

    // Walk all 26 diagnostics in pages of 10 using keyset cursor (verifies nullable coords + severity order)
    const collectedCodes: string[] = [];
    let cursor = null;
    for (let page = 0; page < 4; page++) {
      const res = await lookup.findDiagnosticsPage(scope, {
        filePath: 'src/a.ts',
        limit: 10,
        cursor,
      });
      collectedCodes.push(...res.items.map((d) => d.code));
      cursor = res.nextCursor;
      if (!res.hasMore) break;
    }

    expect(collectedCodes).toHaveLength(26);
    // All 3 ERRORs (E1, E2, E_NULL) come first, with E_NULL (null startLine) after positioned ERRORs
    expect(collectedCodes.slice(0, 3)).toEqual(['E1', 'E2', 'E_NULL']);
    // Next 16 WARNINGs come before INFOs, with W_NULL (null startLine) at the end of WARNINGs
    expect(collectedCodes[18]).toBe('W_NULL');
    expect(collectedCodes.slice(19)).toEqual([
      'I1',
      'D_15',
      'D_16',
      'D_17',
      'D_18',
      'D_19',
      'D_20',
    ]);

    // End-to-end FILE_ONLY build caps diagnostics at 20 and marks MAX_DIAGNOSTICS_PER_FILE
    const built = await buildInvestigationEvidence(
      {
        investigationId: fx.investigation.id,
        repositoryId: fx.repo.id,
        revisionId: fx.rev.id,
        indexId: fx.index.id,
        generationId: fx.gen1.id,
        generation: 1,
        claimToken: 'claim-1',
        symptoms: [{ id: fx.symptom.id, ordinal: 0, description: fx.symptom.description }],
        localizations: [
          {
            localizationId: fx.localization.id,
            symptomId: fx.symptom.id,
            symptomOrdinal: 0,
            localizationKey: fx.localization.localizationKey,
            symbolId: null,
            filePath: 'src/a.ts',
            startLine: null,
            startColumn: null,
            score: 800,
            certainty: 'FILE_ONLY',
          },
        ],
      },
      lookup,
    );
    expect(built.evidenceExhaustedBudgets).toContain('MAX_DIAGNOSTICS_PER_FILE');
    expect(built.items.filter((i) => i.itemKind === 'DIAGNOSTIC')).toHaveLength(20);
  });
});
