import { createHash, randomUUID } from 'node:crypto';
import {
  computeEvidenceBuildDigest,
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { selectHypothesisEvidenceContext } from './evidence-selector.js';
import {
  HypothesisContextCancelledError,
  HypothesisContextConfigError,
  HypothesisContextPinError,
  loadHypothesisContextScope,
} from './prisma-hypothesis-lookup.js';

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
      where: { indexId: { in: indexIds }, retentionStatus: 'RETAINED' },
      data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
    });
    await prisma.repositoryIndexGeneration.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndex.deleteMany({ where: { id: { in: indexIds } } });
  }
  await prisma.repository.deleteMany({ where: { id: repoId } });
}

describe('prisma-hypothesis-lookup PostgreSQL integration', () => {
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

  async function seedCompletedInvestigation(options: { reverseInsert?: boolean } = {}) {
    const uid = randomUUID().slice(0, 8);
    const repo = await prisma.repository.create({
      data: {
        provider: 'GITHUB',
        owner: 'forgelens-test',
        name: `hyp-ctx-${uid}`,
        canonicalUrl: `https://github.com/forgelens-test/hyp-ctx-${uid}.git`,
      },
    });
    createdRepoIds.push(repo.id);

    const commitSha = sha40(`commit-${repo.id}`);
    const rev = await prisma.repositoryRevision.create({
      data: {
        repositoryId: repo.id,
        requestedRef: 'main',
        commitSha,
        snapshotStatus: 'COMPLETED',
        completedAt: new Date(),
      },
    });

    const snapshot = await prisma.repositorySnapshot.create({
      data: {
        revisionId: rev.id,
        status: 'VERIFIED',
        storageKey: `snapshots/${repo.id}/${commitSha}`,
        objectFormat: 'sha1',
        verifiedAt: new Date(),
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

    // Inventory files in gen 1 (included + excluded) and gen 2 (must not leak into gen 1)
    await prisma.repositoryInventoryFile.createMany({
      data: [
        {
          inventoryId: invt.id,
          generation: 1,
          path: 'src/a.ts',
          objectSha: sha64('a-gen1'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 120,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
        {
          inventoryId: invt.id,
          generation: 1,
          path: 'src/b.ts',
          objectSha: sha64('b-gen1'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 240,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
        {
          inventoryId: invt.id,
          generation: 1,
          path: 'src/excluded.ts',
          objectSha: sha64('ex-gen1'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 500,
          language: 'typescript',
          category: 'SOURCE',
          included: false,
          exclusionReason: 'GENERATED_FILE',
        },
        {
          inventoryId: invt.id,
          generation: 2,
          path: 'src/a.ts',
          objectSha: sha64('a-invt-gen2'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 999,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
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
        effectiveVersionHash: sha64(`evh-1-${repo.id}`),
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
        effectiveVersionHash: sha64(`evh-2-${repo.id}`),
        completedAt: new Date(),
      },
    });

    // Point currentGeneration to gen2 while the investigation remains pinned to gen1
    await prisma.repositoryIndex.update({
      where: { id: index.id },
      data: { currentGenerationIndexId: index.id, currentGeneration: 2 },
    });

    const symAId = sha64(`symA-${repo.id}`);
    const symBId = sha64(`symB-${repo.id}`);
    const symGen2Id = sha64(`symGen2-${repo.id}`);

    await prisma.repositorySymbol.createMany({
      data: [
        {
          indexId: index.id,
          generation: 1,
          symbolId: symAId,
          filePath: 'src/a.ts',
          name: 'handleAuth',
          fullyQualifiedName: 'src/a.ts#handleAuth',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 10,
          startColumn: 2,
          endLine: 25,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId: index.id,
          generation: 1,
          symbolId: symBId,
          filePath: 'src/b.ts',
          name: 'verifyToken',
          fullyQualifiedName: 'src/b.ts#verifyToken',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 4,
          startColumn: 0,
          endLine: 18,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId: index.id,
          generation: 2,
          symbolId: symGen2Id,
          filePath: 'src/a.ts',
          name: 'gen2OnlySymbol',
          fullyQualifiedName: 'src/a.ts#gen2OnlySymbol',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 0,
          endLine: 5,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      ],
    });

    const symEdgeId = sha64(`sym-edge-${repo.id}`);
    await prisma.repositorySymbolEdge.create({
      data: {
        indexId: index.id,
        generation: 1,
        edgeId: symEdgeId,
        edgeKind: 'CALLS',
        sourceFilePath: 'src/a.ts',
        sourceSymbolId: symAId,
        targetFilePath: 'src/b.ts',
        targetSymbolId: symBId,
        rawName: 'verifyToken',
        resolutionStatus: 'RESOLVED_INTERNAL',
        startLine: 15,
        startColumn: 4,
        endLine: 15,
        endColumn: 17,
        semanticSource: 'TS_COMPILER_API',
      },
    });

    const diagId = randomUUID();
    await prisma.repositoryIndexDiagnostic.create({
      data: {
        id: diagId,
        indexId: index.id,
        generation: 1,
        filePath: 'src/excluded.ts',
        severity: 'WARNING',
        code: 'PARSE_WARN',
        message: 'Diagnostic on excluded file',
        startLine: 3,
        startColumn: 1,
        source: 'TREE_SITTER',
      },
    });

    const outcomeId = randomUUID();
    await prisma.repositoryIndexFileOutcome.create({
      data: {
        id: outcomeId,
        indexId: index.id,
        generation: 1,
        path: 'src/a.ts',
        objectSha: sha64('a-gen1'),
        language: 'typescript',
        status: 'INDEXED',
        symbolCount: 1,
        edgeCount: 1,
        diagnosticCount: 0,
      },
    });

    const invId = randomUUID();
    const itemAKey = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'SYMBOL',
      symbolId: symAId,
    });
    const itemBKey = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'SYMBOL',
      symbolId: symBId,
    });
    const itemDiagKey = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'DIAGNOSTIC',
      diagnosticId: diagId,
    });
    const itemOutcomeKey = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'FILE_OUTCOME',
      fileOutcomeId: outcomeId,
    });

    const edgeKey = computeEvidenceEdgeKey({
      investigationId: invId,
      sourceItemKey: itemAKey,
      targetItemKey: itemBKey,
      relationType: 'CALLS',
      canonicalEdgeRef: symEdgeId,
    });

    const symptomId = randomUUID();
    const localizationId = randomUUID();
    const localizationKey = sha64(`loc-${repo.id}`);
    const provAKey = computeEvidenceProvenanceKey({
      investigationId: invId,
      evidenceItemKey: itemAKey,
      symptomId,
      localizationId,
      role: 'LOCALIZATION_SEED',
    });
    const provBKey = computeEvidenceProvenanceKey({
      investigationId: invId,
      evidenceItemKey: itemBKey,
      symptomId,
      localizationId: null,
      role: 'GRAPH_NEIGHBOR',
    });

    const buildDigest = computeEvidenceBuildDigest({
      builderVersion: '1.0.0',
      effectiveVersionHash: gen1.effectiveVersionHash,
      analyzerVersion: '1.0.0',
      config: { maxItems: 500 },
      localizations: [
        {
          localizationKey: sha64(`loc-${repo.id}`),
          score: 100,
          certainty: 'EXACT',
        },
      ],
    });

    const inv = await prisma.investigation.create({
      data: {
        id: invId,
        repositoryId: repo.id,
        revisionId: rev.id,
        indexId: index.id,
        generationId: gen1.id,
        generation: 1,
        idempotencyKey: `inv-${repo.id}`,
        requestDigest: sha64(`req-${repo.id}`),
        bugReport: 'Auth token validation fails',
        status: 'COMPLETED',
        localizationOutcome: 'EXACT',
        evidenceStatus: 'COMPLETE',
        evidenceTruncated: false,
        evidenceBuildDigest: buildDigest,
        startedAt: new Date(),
        completedAt: new Date(),
        durationMs: 100,
        symptoms: {
          create: options.reverseInsert
            ? [
                { id: randomUUID(), ordinal: 1, description: 'Second symptom' },
                { id: symptomId, ordinal: 0, description: 'First symptom' },
              ]
            : [
                { id: symptomId, ordinal: 0, description: 'First symptom' },
                { id: randomUUID(), ordinal: 1, description: 'Second symptom' },
              ],
        },
      },
    });

    const itemAId = randomUUID();
    const itemBId = randomUUID();
    const itemDiagId = randomUUID();
    const itemOutcomeId = randomUUID();

    const itemRows = [
      {
        id: itemAId,
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceKey: itemAKey,
        itemKind: 'SYMBOL' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        attributionSummary: 'EXACT_SEED' as const,
        hopDistance: 0,
        relevanceScore: 1000,
        label: 'handleAuth',
        filePath: 'src/a.ts',
        symbolId: symAId,
      },
      {
        id: itemBId,
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceKey: itemBKey,
        itemKind: 'SYMBOL' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        attributionSummary: 'TRAVERSAL_FROM_EXACT' as const,
        hopDistance: 1,
        relevanceScore: 500,
        label: 'verifyToken',
        filePath: 'src/b.ts',
        symbolId: symBId,
      },
      {
        id: itemDiagId,
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceKey: itemDiagKey,
        itemKind: 'DIAGNOSTIC' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        attributionSummary: 'CONTEXT_ONLY' as const,
        hopDistance: 1,
        relevanceScore: 200,
        label: 'PARSE_WARN',
        filePath: 'src/excluded.ts',
        diagnosticId: diagId,
      },
      {
        id: itemOutcomeId,
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceKey: itemOutcomeKey,
        itemKind: 'FILE_OUTCOME' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        attributionSummary: 'CONTEXT_ONLY' as const,
        hopDistance: 1,
        relevanceScore: 150,
        label: 'src/a.ts',
        filePath: 'src/a.ts',
        fileOutcomeId: outcomeId,
      },
    ];

    await prisma.investigationEvidenceItem.createMany({
      data: options.reverseInsert ? [...itemRows].reverse() : itemRows,
    });

    await prisma.investigationEvidenceEdge.create({
      data: {
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        edgeKey,
        sourceItemId: itemAId,
        targetItemId: itemBId,
        relationType: 'CALLS',
        factStatus: 'VERIFIED_PRESENT',
        directionFromSeed: 'OUTGOING',
        resolutionStatus: 'RESOLVED_INTERNAL',
        hopDistance: 1,
        symbolEdgeId: symEdgeId,
      },
    });

    await prisma.investigationLocalization.create({
      data: {
        id: localizationId,
        investigationId: inv.id,
        symptomId,
        indexId: index.id,
        generation: 1,
        symbolId: symAId,
        localizationKey,
        filePath: 'src/a.ts',
        startLine: 10,
        startColumn: 2,
        matchKind: 'EXACT_SYMBOL',
        score: 100,
        matchedToken: 'handleAuth',
        certainty: 'EXACT',
        evidenceGroupIdsJson: ['grp-1'],
      },
    });

    const provRows = [
      {
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceItemId: itemAId,
        symptomId,
        localizationId,
        provenanceKey: provAKey,
        role: 'LOCALIZATION_SEED' as const,
        attributionCertainty: 'EXACT_SEED' as const,
        hopDistance: 0,
      },
      {
        investigationId: inv.id,
        indexId: index.id,
        generation: 1,
        evidenceItemId: itemBId,
        symptomId,
        provenanceKey: provBKey,
        role: 'GRAPH_NEIGHBOR' as const,
        attributionCertainty: 'TRAVERSAL_FROM_EXACT' as const,
        hopDistance: 1,
      },
    ];

    await prisma.investigationEvidenceProvenance.createMany({
      data: options.reverseInsert ? [...provRows].reverse() : provRows,
    });

    return {
      repo,
      rev,
      snapshot,
      invt,
      index,
      gen1,
      gen2,
      inv,
      buildDigest,
      commitSha,
      symAId,
      symBId,
      symGen2Id,
      diagId,
      outcomeId,
      symptomId,
      itemAId,
      itemBId,
      symEdgeId,
    };
  }

  it('loads a valid completed investigation pinned to gen1 even when gen2 is current, excludes non-included files, and omits sensitive fields', async () => {
    const seeded = await seedCompletedInvestigation();

    const scope = await loadHypothesisContextScope(prisma, {
      investigationId: seeded.inv.id,
      repositoryId: seeded.repo.id,
      expectedEvidenceBuildDigest: seeded.buildDigest,
      expectedCommitSha: seeded.commitSha,
    });

    expect(scope.investigationId).toBe(seeded.inv.id);
    expect(scope.repositoryId).toBe(seeded.repo.id);
    expect(scope.generationId).toBe(seeded.gen1.id);
    expect(scope.generation).toBe(1);
    expect(scope.inventoryId).toBe(seeded.invt.id);
    expect(scope.inventoryGeneration).toBe(1);
    expect(scope.commitSha).toBe(seeded.commitSha);
    expect(scope.evidenceBuildDigest).toBe(seeded.buildDigest);

    // Only gen-1 included files are admitted; src/excluded.ts and gen-2 inventory files are excluded
    expect(scope.eligibleFiles.map((f) => [f.path, f.objectSha])).toEqual([
      ['src/a.ts', sha64('a-gen1')],
      ['src/b.ts', sha64('b-gen1')],
    ]);

    // Gen-2 symbol is isolated and never appears in symbolsById
    expect(Object.keys(scope.symbolsById).sort()).toEqual([seeded.symAId, seeded.symBId].sort());
    expect(scope.symbolsById[seeded.symGen2Id]).toBeUndefined();
    expect(scope.symbolsById[seeded.symAId]!.startLine).toBe(10);
    expect(scope.symbolsById[seeded.symAId]!.startColumn).toBe(2);
    expect(scope.diagnosticsById[seeded.diagId]!.startLine).toBe(3);
    expect(scope.diagnosticsById[seeded.diagId]!.startColumn).toBe(1);
    expect(scope.fileOutcomesById[seeded.outcomeId]!.path).toBe('src/a.ts');

    // No sensitive/internal fields exposed
    expect(Object.keys(scope)).not.toContain('claimToken');
    expect(Object.keys(scope)).not.toContain('queuedOutboxEventId');

    // Feeds cleanly into C-1 pure selector
    const selected = selectHypothesisEvidenceContext(scope.evidenceInput);
    expect(selected.items).toHaveLength(4);
    expect(selected.edges).toHaveLength(1);
    expect(selected.provenance).toHaveLength(2);
  });

  it('produces identical ordering under reversed database insertion order', async () => {
    const s1 = await seedCompletedInvestigation({ reverseInsert: false });
    const s2 = await seedCompletedInvestigation({ reverseInsert: true });

    const scope1 = await loadHypothesisContextScope(prisma, {
      investigationId: s1.inv.id,
      repositoryId: s1.repo.id,
    });
    const scope2 = await loadHypothesisContextScope(prisma, {
      investigationId: s2.inv.id,
      repositoryId: s2.repo.id,
    });

    expect(scope1.symptoms.map((s) => s.ordinal)).toEqual([0, 1]);
    expect(scope2.symptoms.map((s) => s.ordinal)).toEqual([0, 1]);
    expect(scope1.eligibleFiles.map((f) => f.path)).toEqual(
      scope2.eligibleFiles.map((f) => f.path),
    );
    expect(scope1.evidenceInput.items.map((i) => i.itemKind)).toEqual(
      scope2.evidenceInput.items.map((i) => i.itemKind),
    );
  });

  it('rejects missing investigation, repository mismatch, non-COMPLETED status, and digest/commit/snapshot/inventory/generation mismatches', async () => {
    const seeded = await seedCompletedInvestigation();

    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: randomUUID(),
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'INVESTIGATION_NOT_FOUND' });

    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'INVESTIGATION_OWNERSHIP_MISMATCH',
    });

    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
        expectedEvidenceBuildDigest: sha64('wrong-digest'),
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'EVIDENCE_DIGEST_MISMATCH',
    });

    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
        expectedCommitSha: sha40('wrong-commit'),
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'REVISION_COMMIT_MISMATCH',
    });

    // Snapshot not VERIFIED
    await prisma.repositorySnapshot.update({
      where: { id: seeded.snapshot.id },
      data: { status: 'FAILED' },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'SNAPSHOT_NOT_AVAILABLE' });
    await prisma.repositorySnapshot.update({
      where: { id: seeded.snapshot.id },
      data: { status: 'VERIFIED' },
    });

    // Inventory not COMPLETED
    await prisma.repositoryInventory.update({
      where: { id: seeded.invt.id },
      data: { status: 'FAILED' },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'INVENTORY_NOT_AVAILABLE' });
    await prisma.repositoryInventory.update({
      where: { id: seeded.invt.id },
      data: { status: 'COMPLETED' },
    });

    // Non-COMPLETED investigation rejected (queued investigation)
    const queuedInv = await prisma.investigation.create({
      data: {
        repositoryId: seeded.repo.id,
        revisionId: seeded.rev.id,
        indexId: seeded.index.id,
        generationId: seeded.gen1.id,
        generation: 1,
        idempotencyKey: `queued-${seeded.repo.id}`,
        requestDigest: sha64(`qreq-${seeded.repo.id}`),
        bugReport: 'Queued bug',
        status: 'QUEUED',
        queuedOutboxEventId: randomUUID(),
      },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: queuedInv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'INVESTIGATION_NOT_COMPLETED',
    });

    // PURGING generation rejected (irreversible transition, tested last)
    await prisma.repositoryIndexGeneration.update({
      where: { id: seeded.gen1.id },
      data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'GENERATION_NOT_AVAILABLE',
    });
  });

  it('distinguishes AbortSignal cancellation before and during loading from pin errors', async () => {
    const seeded = await seedCompletedInvestigation();

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      loadHypothesisContextScope(
        prisma,
        { investigationId: seeded.inv.id, repositoryId: seeded.repo.id },
        preAborted.signal,
      ),
    ).rejects.toBeInstanceOf(HypothesisContextCancelledError);

    // Abort mid-flight right after preflight findUnique completes
    const midController = new AbortController();
    const origFindUnique = prisma.investigation.findUnique.bind(prisma.investigation);
    const proxyPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'investigation') {
          return new Proxy(target.investigation, {
            get(invTarget, invProp) {
              if (invProp === 'findUnique') {
                return async (...args: Parameters<typeof origFindUnique>) => {
                  const res = await origFindUnique(...args);
                  midController.abort();
                  return res;
                };
              }
              return Reflect.get(invTarget, invProp);
            },
          });
        }
        return Reflect.get(target, prop);
      },
    });

    await expect(
      loadHypothesisContextScope(
        proxyPrisma,
        { investigationId: seeded.inv.id, repositoryId: seeded.repo.id },
        midController.signal,
      ),
    ).rejects.toBeInstanceOf(HypothesisContextCancelledError);
    expect(new HypothesisContextCancelledError() instanceof HypothesisContextPinError).toBe(false);
  });

  it('accepts exact bounded limits and fails closed with distinct overflow codes when exceeded', async () => {
    const symSeed = await seedCompletedInvestigation();
    // Seed 98 more symptoms (total 100 = MAX_SYMPTOMS)
    await prisma.investigationSymptom.createMany({
      data: Array.from({ length: 98 }, (_, i) => ({
        investigationId: symSeed.inv.id,
        ordinal: i + 2,
        description: `Symptom ${i + 2}`,
      })),
    });
    const atSymLimit = await loadHypothesisContextScope(prisma, {
      investigationId: symSeed.inv.id,
      repositoryId: symSeed.repo.id,
    });
    expect(atSymLimit.symptoms).toHaveLength(100);

    // 101st symptom triggers SYMPTOMS_OVERFLOW
    await prisma.investigationSymptom.create({
      data: {
        investigationId: symSeed.inv.id,
        ordinal: 100,
        description: 'Symptom 100 overflow',
      },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: symSeed.inv.id,
        repositoryId: symSeed.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'SYMPTOMS_OVERFLOW' });

    // Seed 496 more evidence items (total 500 = MAX_EVIDENCE_ITEMS)
    const itemSeed = await seedCompletedInvestigation();
    await prisma.investigationEvidenceItem.createMany({
      data: Array.from({ length: 496 }, (_, i) => ({
        investigationId: itemSeed.inv.id,
        indexId: itemSeed.index.id,
        generation: 1,
        evidenceKey: sha64(`extra-item-${i}-${itemSeed.repo.id}`),
        itemKind: 'FILE' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        attributionSummary: 'CONTEXT_ONLY' as const,
        hopDistance: 2,
        relevanceScore: 100,
        label: `src/extra-${i}.ts`,
        filePath: 'src/a.ts',
      })),
    });
    const atItemLimit = await loadHypothesisContextScope(prisma, {
      investigationId: itemSeed.inv.id,
      repositoryId: itemSeed.repo.id,
    });
    expect(atItemLimit.evidenceInput.items).toHaveLength(500);

    // 501st item triggers EVIDENCE_ITEMS_OVERFLOW
    await prisma.investigationEvidenceItem.create({
      data: {
        investigationId: itemSeed.inv.id,
        indexId: itemSeed.index.id,
        generation: 1,
        evidenceKey: sha64(`extra-item-501-${itemSeed.repo.id}`),
        itemKind: 'FILE',
        factStatus: 'VERIFIED_PRESENT',
        attributionSummary: 'CONTEXT_ONLY',
        hopDistance: 2,
        relevanceScore: 100,
        label: 'src/extra-501.ts',
        filePath: 'src/a.ts',
      },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: itemSeed.inv.id,
        repositoryId: itemSeed.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'EVIDENCE_ITEMS_OVERFLOW' });

    // Seed 999 more evidence edges (total 1,000 = MAX_EVIDENCE_EDGES)
    const edgeSeed = await seedCompletedInvestigation();
    await prisma.investigationEvidenceEdge.createMany({
      data: Array.from({ length: 999 }, (_, i) => ({
        investigationId: edgeSeed.inv.id,
        indexId: edgeSeed.index.id,
        generation: 1,
        edgeKey: sha64(`extra-edge-${i}-${edgeSeed.repo.id}`),
        sourceItemId: edgeSeed.itemAId,
        targetItemId: edgeSeed.itemBId,
        relationType: 'CALLS' as const,
        factStatus: 'VERIFIED_PRESENT' as const,
        directionFromSeed: 'OUTGOING' as const,
        resolutionStatus: 'RESOLVED_INTERNAL',
        hopDistance: 1,
        symbolEdgeId: edgeSeed.symEdgeId,
      })),
    });
    const atEdgeLimit = await loadHypothesisContextScope(prisma, {
      investigationId: edgeSeed.inv.id,
      repositoryId: edgeSeed.repo.id,
    });
    expect(atEdgeLimit.evidenceInput.edges).toHaveLength(1_000);

    // 1,001st edge triggers EVIDENCE_EDGES_OVERFLOW
    await prisma.investigationEvidenceEdge.create({
      data: {
        investigationId: edgeSeed.inv.id,
        indexId: edgeSeed.index.id,
        generation: 1,
        edgeKey: sha64(`extra-edge-1001-${edgeSeed.repo.id}`),
        sourceItemId: edgeSeed.itemAId,
        targetItemId: edgeSeed.itemBId,
        relationType: 'CALLS',
        factStatus: 'VERIFIED_PRESENT',
        directionFromSeed: 'OUTGOING',
        resolutionStatus: 'RESOLVED_INTERNAL',
        hopDistance: 1,
        symbolEdgeId: edgeSeed.symEdgeId,
      },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: edgeSeed.inv.id,
        repositoryId: edgeSeed.repo.id,
      }),
    ).rejects.toMatchObject({ name: 'HypothesisContextPinError', code: 'EVIDENCE_EDGES_OVERFLOW' });

    // Seed 4,998 more provenance records (total 5,000 = MAX_EVIDENCE_PROVENANCE)
    const provSeed = await seedCompletedInvestigation();
    await prisma.investigationEvidenceProvenance.createMany({
      data: Array.from({ length: 4_998 }, (_, i) => ({
        investigationId: provSeed.inv.id,
        indexId: provSeed.index.id,
        generation: 1,
        evidenceItemId: provSeed.itemAId,
        symptomId: provSeed.symptomId,
        provenanceKey: sha64(`extra-prov-${i}-${provSeed.repo.id}`),
        role: 'GRAPH_NEIGHBOR' as const,
        attributionCertainty: 'TRAVERSAL_FROM_EXACT' as const,
        hopDistance: 1,
      })),
    });
    const atProvLimit = await loadHypothesisContextScope(prisma, {
      investigationId: provSeed.inv.id,
      repositoryId: provSeed.repo.id,
    });
    expect(atProvLimit.evidenceInput.provenance).toHaveLength(5_000);

    // 5,001st provenance triggers EVIDENCE_PROVENANCE_OVERFLOW
    await prisma.investigationEvidenceProvenance.create({
      data: {
        investigationId: provSeed.inv.id,
        indexId: provSeed.index.id,
        generation: 1,
        evidenceItemId: provSeed.itemAId,
        symptomId: provSeed.symptomId,
        provenanceKey: sha64(`extra-prov-5001-${provSeed.repo.id}`),
        role: 'GRAPH_NEIGHBOR',
        attributionCertainty: 'TRAVERSAL_FROM_EXACT',
        hopDistance: 1,
      },
    });
    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: provSeed.inv.id,
        repositoryId: provSeed.repo.id,
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'EVIDENCE_PROVENANCE_OVERFLOW',
    });
  }, 30_000);

  it('rejects invalid or over-limit txOptions before database work without classifying them as pin errors', async () => {
    const nonExistentId = randomUUID();
    const repoId = randomUUID();

    for (const badMaxWait of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 30_001]) {
      await expect(
        loadHypothesisContextScope(prisma, {
          investigationId: nonExistentId,
          repositoryId: repoId,
          txOptions: { maxWaitMs: badMaxWait },
        }),
      ).rejects.toMatchObject({
        name: 'HypothesisContextConfigError',
        code: 'INVALID_TX_MAX_WAIT',
      });
    }

    for (const badTimeout of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001]) {
      await expect(
        loadHypothesisContextScope(prisma, {
          investigationId: nonExistentId,
          repositoryId: repoId,
          txOptions: { timeoutMs: badTimeout },
        }),
      ).rejects.toMatchObject({
        name: 'HypothesisContextConfigError',
        code: 'INVALID_TX_TIMEOUT',
      });
    }

    for (const badLockTimeout of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 60_001]) {
      await expect(
        loadHypothesisContextScope(prisma, {
          investigationId: nonExistentId,
          repositoryId: repoId,
          txOptions: { timeoutMs: 60_000, lockTimeoutMs: badLockTimeout },
        }),
      ).rejects.toMatchObject({
        name: 'HypothesisContextConfigError',
        code: 'INVALID_TX_LOCK_TIMEOUT',
      });
    }

    await expect(
      loadHypothesisContextScope(prisma, {
        investigationId: nonExistentId,
        repositoryId: repoId,
        txOptions: { timeoutMs: 2_000, lockTimeoutMs: 2_001 },
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextConfigError',
      code: 'INVALID_TX_LOCK_TIMEOUT',
    });

    expect(
      new HypothesisContextConfigError('INVALID_TX_MAX_WAIT', 'bad') instanceof
        HypothesisContextPinError,
    ).toBe(false);
  }, 30_000);

  it('serializes against concurrent generation cleanup in both lock directions and bounds lock wait', async () => {
    // Direction A: Cleanup holds FOR UPDATE first, loader waits and then sees PURGING
    const s1 = await seedCompletedInvestigation();
    let releaseCleanupLock!: () => void;
    const cleanupLocked = new Promise<void>((resolve) => {
      releaseCleanupLock = resolve;
    });
    let cleanupAcquired!: () => void;
    const cleanupReady = new Promise<void>((resolve) => {
      cleanupAcquired = resolve;
    });

    const cleanupTxPromise = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM repository_indexes WHERE id = ${s1.index.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM repository_index_generations WHERE id = ${s1.gen1.id} FOR UPDATE`;
      cleanupAcquired();
      await cleanupLocked;
      await tx.repositoryIndexGeneration.update({
        where: { id: s1.gen1.id },
        data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
      });
    });

    await cleanupReady;

    let loaderSettled = false;
    const loaderPromise = loadHypothesisContextScope(prisma, {
      investigationId: s1.inv.id,
      repositoryId: s1.repo.id,
      txOptions: { lockTimeoutMs: 5_000 },
    }).finally(() => {
      loaderSettled = true;
    });

    // Yield multiple event-loop turns and confirm loader is still blocked on FOR SHARE
    for (let i = 0; i < 5; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      expect(loaderSettled).toBe(false);
    }

    releaseCleanupLock();
    await cleanupTxPromise;

    await expect(loaderPromise).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'GENERATION_NOT_AVAILABLE',
    });

    // Direction B: Loader holds FOR SHARE first, cleanup blocks until loader finishes
    const s2 = await seedCompletedInvestigation();
    let loaderHasShareLock!: () => void;
    const loaderLocked = new Promise<void>((resolve) => {
      loaderHasShareLock = resolve;
    });
    let allowLoaderToFinish!: () => void;
    const loaderCanFinish = new Promise<void>((resolve) => {
      allowLoaderToFinish = resolve;
    });

    const origTx = prisma.$transaction.bind(prisma);
    const barrierPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
            origTx(
              async (tx) => {
                const wrappedTx = new Proxy(tx, {
                  get(txTarget, txProp) {
                    if (txProp === 'repositoryRevision') {
                      return new Proxy(txTarget.repositoryRevision, {
                        get(revTarget, revProp) {
                          if (revProp === 'findUnique') {
                            return async (...args: unknown[]) => {
                              loaderHasShareLock();
                              await loaderCanFinish;
                              return (
                                revTarget.findUnique as (...a: unknown[]) => Promise<unknown>
                              )(...args);
                            };
                          }
                          return Reflect.get(revTarget, revProp);
                        },
                      });
                    }
                    return Reflect.get(txTarget, txProp);
                  },
                });
                return fn(wrappedTx as unknown as PrismaClient);
              },
              opts as Parameters<typeof origTx>[1],
            );
        }
        return Reflect.get(target, prop);
      },
    });

    const loaderWithBarrier = loadHypothesisContextScope(barrierPrisma, {
      investigationId: s2.inv.id,
      repositoryId: s2.repo.id,
    });

    await loaderLocked;

    let cleanup2Settled = false;
    const cleanup2Promise = prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5000ms'`);
        await tx.$queryRaw`SELECT id FROM repository_indexes WHERE id = ${s2.index.id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM repository_index_generations WHERE id = ${s2.gen1.id} FOR UPDATE`;
        await tx.repositoryIndexGeneration.update({
          where: { id: s2.gen1.id },
          data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
        });
      })
      .finally(() => {
        cleanup2Settled = true;
      });

    for (let i = 0; i < 5; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      expect(cleanup2Settled).toBe(false);
    }

    allowLoaderToFinish();
    const loadedScope = await loaderWithBarrier;
    expect(loadedScope.generationId).toBe(s2.gen1.id);
    await cleanup2Promise;
    expect(cleanup2Settled).toBe(true);

    // Direction C: Lock timeout bounds blocked lock acquisition cleanly
    const s3 = await seedCompletedInvestigation();
    let releaseHold!: () => void;
    const holdLock = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let holdReady!: () => void;
    const holdAcquired = new Promise<void>((resolve) => {
      holdReady = resolve;
    });
    const holderTx = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM repository_index_generations WHERE id = ${s3.gen1.id} FOR UPDATE`;
      holdReady();
      await holdLock;
    });
    await holdAcquired;

    let caughtErr: unknown;
    try {
      await loadHypothesisContextScope(prisma, {
        investigationId: s3.inv.id,
        repositoryId: s3.repo.id,
        txOptions: { lockTimeoutMs: 100 },
      });
    } catch (err) {
      caughtErr = err;
    } finally {
      releaseHold();
      await holderTx;
    }
    expect(caughtErr).toBeDefined();
    expect(caughtErr).not.toBeInstanceOf(HypothesisContextPinError);
    expect(caughtErr).not.toBeInstanceOf(HypothesisContextCancelledError);
  }, 15_000);

  it('fails closed with CROSS_GENERATION_EVIDENCE_REFERENCE on mismatched generation or missing canonical symbol', async () => {
    const seeded = await seedCompletedInvestigation();

    const origTx = prisma.$transaction.bind(prisma);
    const crossGenPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
            origTx(
              async (tx) => {
                const wrappedTx = new Proxy(tx, {
                  get(txTarget, txProp) {
                    if (txProp === 'investigationEvidenceItem') {
                      return new Proxy(txTarget.investigationEvidenceItem, {
                        get(itemTarget, itemProp) {
                          if (itemProp === 'findMany') {
                            return async (...args: unknown[]) => {
                              const rows = (await (
                                itemTarget.findMany as (
                                  ...a: unknown[]
                                ) => Promise<Array<Record<string, unknown>>>
                              )(...args)) as Array<Record<string, unknown>>;
                              if (rows[0]) {
                                rows[0] = { ...rows[0], generation: 99 };
                              }
                              return rows;
                            };
                          }
                          return Reflect.get(itemTarget, itemProp);
                        },
                      });
                    }
                    return Reflect.get(txTarget, txProp);
                  },
                });
                return fn(wrappedTx as unknown as PrismaClient);
              },
              opts as Parameters<typeof origTx>[1],
            );
        }
        return Reflect.get(target, prop);
      },
    });

    await expect(
      loadHypothesisContextScope(crossGenPrisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'CROSS_GENERATION_EVIDENCE_REFERENCE',
    });

    const missingSymPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
            origTx(
              async (tx) => {
                const wrappedTx = new Proxy(tx, {
                  get(txTarget, txProp) {
                    if (txProp === 'repositorySymbol') {
                      return new Proxy(txTarget.repositorySymbol, {
                        get(symTarget, symProp) {
                          if (symProp === 'findMany') {
                            return async () => [];
                          }
                          return Reflect.get(symTarget, symProp);
                        },
                      });
                    }
                    return Reflect.get(txTarget, txProp);
                  },
                });
                return fn(wrappedTx as unknown as PrismaClient);
              },
              opts as Parameters<typeof origTx>[1],
            );
        }
        return Reflect.get(target, prop);
      },
    });

    await expect(
      loadHypothesisContextScope(missingSymPrisma, {
        investigationId: seeded.inv.id,
        repositoryId: seeded.repo.id,
      }),
    ).rejects.toMatchObject({
      name: 'HypothesisContextPinError',
      code: 'CROSS_GENERATION_EVIDENCE_REFERENCE',
    });
  });
});
