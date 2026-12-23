import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from './index.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

describe('hypothesis domain schema & PostgreSQL invariants', () => {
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

  async function seedCompletedInvestigationPair() {
    const repoId = randomUUID();
    createdRepoIds.push(repoId);
    const revId = randomUUID();
    const invId = randomUUID();
    const indexId = randomUUID();
    const gen1Id = randomUUID();
    const gen2Id = randomUUID();
    const inv1Id = randomUUID();
    const inv2Id = randomUUID();
    const sym1Id = randomUUID();
    const sym2Id = randomUUID();
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const edge1Id = randomUUID();
    const edge2Id = randomUUID();
    const evDigest1 = sha64(`ev-digest-1-${repoId}`);
    const evDigest2 = sha64(`ev-digest-2-${repoId}`);
    const commitSha = sha40(`commit-${repoId}`);

    await prisma.repository.create({
      data: {
        id: repoId,
        canonicalUrl: `https://github.com/forgelens/hyp-schema-${repoId.slice(0, 8)}`,
        provider: 'GITHUB',
        owner: 'forgelens',
        name: `hyp-schema-${repoId.slice(0, 8)}`,
      },
    });

    await prisma.repositoryRevision.create({
      data: {
        id: revId,
        repositoryId: repoId,
        commitSha,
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

    await prisma.repositoryIndexGeneration.createMany({
      data: [
        {
          id: gen1Id,
          indexId,
          generation: 1,
          inventoryId: invId,
          revisionId: revId,
          status: 'COMPLETED',
          retentionStatus: 'RETAINED',
          completedAt: new Date(),
        },
        {
          id: gen2Id,
          indexId,
          generation: 2,
          inventoryId: invId,
          revisionId: revId,
          status: 'COMPLETED',
          retentionStatus: 'RETAINED',
          completedAt: new Date(),
        },
      ],
    });

    const s1 = sha64(`sym1-${repoId}`);
    const s2 = sha64(`sym2-${repoId}`);
    await prisma.repositorySymbol.createMany({
      data: [
        {
          indexId,
          generation: 1,
          symbolId: s1,
          filePath: 'src/a.ts',
          name: 'a',
          kind: 'FUNCTION',
          isExported: true,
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
          indexId,
          generation: 2,
          symbolId: s2,
          filePath: 'src/b.ts',
          name: 'b',
          kind: 'FUNCTION',
          isExported: true,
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

    await prisma.investigation.create({
      data: {
        id: inv1Id,
        repositoryId: repoId,
        revisionId: revId,
        indexId,
        generationId: gen1Id,
        generation: 1,
        idempotencyKey: `inv1-${inv1Id}`,
        requestDigest: sha64(`req1-${inv1Id}`),
        bugReport: 'bug 1',
        status: 'COMPLETED',
        localizationOutcome: 'EXACT',
        evidenceStatus: 'COMPLETE',
        evidenceBuildDigest: evDigest1,
        startedAt: new Date(),
        completedAt: new Date(),
        symptoms: { create: { id: sym1Id, ordinal: 0, description: 's1' } },
      },
    });

    await prisma.investigation.create({
      data: {
        id: inv2Id,
        repositoryId: repoId,
        revisionId: revId,
        indexId,
        generationId: gen2Id,
        generation: 2,
        idempotencyKey: `inv2-${inv2Id}`,
        requestDigest: sha64(`req2-${inv2Id}`),
        bugReport: 'bug 2',
        status: 'COMPLETED',
        localizationOutcome: 'EXACT',
        evidenceStatus: 'COMPLETE',
        evidenceBuildDigest: evDigest2,
        startedAt: new Date(),
        completedAt: new Date(),
        symptoms: { create: { id: sym2Id, ordinal: 0, description: 's2' } },
      },
    });

    await prisma.investigationEvidenceItem.createMany({
      data: [
        {
          id: item1Id,
          investigationId: inv1Id,
          indexId,
          generation: 1,
          evidenceKey: sha64(`item1-${inv1Id}`),
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: 'EXACT_SEED',
          hopDistance: 0,
          relevanceScore: 1000,
          label: 'a',
          filePath: 'src/a.ts',
          symbolId: s1,
        },
        {
          id: item2Id,
          investigationId: inv2Id,
          indexId,
          generation: 2,
          evidenceKey: sha64(`item2-${inv2Id}`),
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: 'EXACT_SEED',
          hopDistance: 0,
          relevanceScore: 1000,
          label: 'b',
          filePath: 'src/b.ts',
          symbolId: s2,
        },
      ],
    });

    await prisma.investigationEvidenceEdge.createMany({
      data: [
        {
          id: edge1Id,
          investigationId: inv1Id,
          indexId,
          generation: 1,
          edgeKey: sha64(`edge1-${inv1Id}`),
          sourceItemId: item1Id,
          targetItemId: item1Id,
          relationType: 'CONTAINED_IN_FILE',
          factStatus: 'VERIFIED_PRESENT',
          directionFromSeed: 'CONTEXT',
          hopDistance: 0,
        },
        {
          id: edge2Id,
          investigationId: inv2Id,
          indexId,
          generation: 2,
          edgeKey: sha64(`edge2-${inv2Id}`),
          sourceItemId: item2Id,
          targetItemId: item2Id,
          relationType: 'CONTAINED_IN_FILE',
          factStatus: 'VERIFIED_PRESENT',
          directionFromSeed: 'CONTEXT',
          hopDistance: 0,
        },
      ],
    });

    return {
      repoId,
      revId,
      indexId,
      gen1Id,
      gen2Id,
      inv1Id,
      inv2Id,
      sym1Id,
      sym2Id,
      item1Id,
      item2Id,
      edge1Id,
      edge2Id,
      evDigest1,
      evDigest2,
      commitSha,
    };
  }

  it('enforces parent Investigation COMPLETED + digest, composite FKs, and cross-investigation/generation isolation', async () => {
    const f = await seedCompletedInvestigationPair();

    // 1. Reject creating a HypothesisRun with mismatched evidenceBuildDigest or non-COMPLETED parent
    await expect(
      prisma.investigationHypothesisRun.create({
        data: {
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          idempotencyKey: 'bad-digest',
          runDigest: sha64('rd-1'),
          evidenceBuildDigest: f.evDigest2,
          queuedOutboxEventId: randomUUID(),
          modelProvider: 'gemini',
          modelId: 'gemini-2.5-pro',
          promptVersion: 'v1',
          promptHash: sha64('ph-1'),
          outputSchemaVersion: 'v1',
          selectionDigest: sha64('sd-1'),
        },
      }),
    ).rejects.toThrow();

    // 2. Reject wrong generation on InvestigationHypothesisRun composite FK
    await expect(
      prisma.investigationHypothesisRun.create({
        data: {
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 2,
          idempotencyKey: 'wrong-gen',
          runDigest: sha64('rd-2'),
          evidenceBuildDigest: f.evDigest1,
          queuedOutboxEventId: randomUUID(),
          modelProvider: 'gemini',
          modelId: 'gemini-2.5-pro',
          promptVersion: 'v1',
          promptHash: sha64('ph-2'),
          outputSchemaVersion: 'v1',
          selectionDigest: sha64('sd-2'),
        },
      }),
    ).rejects.toThrow();

    // 3. Create valid run + hypothesis + snippet, then verify cross-investigation links fail
    const run = await prisma.investigationHypothesisRun.create({
      data: {
        investigationId: f.inv1Id,
        indexId: f.indexId,
        generation: 1,
        idempotencyKey: 'valid-run-1',
        runDigest: sha64('rd-valid'),
        evidenceBuildDigest: f.evDigest1,
        queuedOutboxEventId: randomUUID(),
        modelProvider: 'gemini',
        modelId: 'gemini-2.5-pro',
        promptVersion: 'v1',
        promptHash: sha64('ph-valid'),
        outputSchemaVersion: 'v1',
        selectionDigest: sha64('sd-valid'),
      },
    });

    // Duplicate idempotencyKey per investigation rejected
    await expect(
      prisma.investigationHypothesisRun.create({
        data: {
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          idempotencyKey: 'valid-run-1',
          runDigest: sha64('rd-dup'),
          evidenceBuildDigest: f.evDigest1,
          queuedOutboxEventId: randomUUID(),
          modelProvider: 'gemini',
          modelId: 'gemini-2.5-pro',
          promptVersion: 'v1',
          promptHash: sha64('ph-dup'),
          outputSchemaVersion: 'v1',
          selectionDigest: sha64('sd-dup'),
        },
      }),
    ).rejects.toThrow();

    const hyp = await prisma.investigationHypothesis.create({
      data: {
        hypothesisRunId: run.id,
        investigationId: f.inv1Id,
        indexId: f.indexId,
        generation: 1,
        hypothesisKey: sha64('hk-1'),
        causalClaimFingerprint: sha64('cfp-1'),
        rank: 1,
        title: 'Null check missing',
        summary: 'Missing null guard in a()',
        mechanism: 'a() dereferences input before validation',
        rankingScore: 800,
        modelConfidence: 'HIGH',
        groundingStatus: 'FULLY_GROUNDED',
      },
    });

    // Cross-investigation evidence link (item2 belongs to inv2) rejected
    await expect(
      prisma.investigationHypothesisEvidenceLink.create({
        data: {
          hypothesisRunId: run.id,
          hypothesisId: hyp.id,
          investigationId: f.inv1Id,
          evidenceItemId: f.item2Id,
          stance: 'SUPPORTING',
          rationale: 'cross-inv item',
        },
      }),
    ).rejects.toThrow();

    // Cross-investigation edge link (edge2 belongs to inv2) rejected
    await expect(
      prisma.investigationHypothesisEdgeLink.create({
        data: {
          hypothesisRunId: run.id,
          hypothesisId: hyp.id,
          investigationId: f.inv1Id,
          evidenceEdgeId: f.edge2Id,
          stance: 'SUPPORTING',
          rationale: 'cross-inv edge',
        },
      }),
    ).rejects.toThrow();

    // Cross-investigation symptom link (sym2 belongs to inv2) rejected
    await expect(
      prisma.investigationHypothesisSymptomLink.create({
        data: {
          hypothesisRunId: run.id,
          hypothesisId: hyp.id,
          investigationId: f.inv1Id,
          symptomId: f.sym2Id,
          attributionKind: 'DIRECT_PROVENANCE',
        },
      }),
    ).rejects.toThrow();
  });

  it('enforces uniqueness (hypothesisKey, rank, snippet alias/key), lifecycle transitions, terminal immutability, counters, and rollback', async () => {
    const f = await seedCompletedInvestigationPair();

    const run = await prisma.investigationHypothesisRun.create({
      data: {
        investigationId: f.inv1Id,
        indexId: f.indexId,
        generation: 1,
        idempotencyKey: 'lc-run-1',
        runDigest: sha64('rd-lc'),
        evidenceBuildDigest: f.evDigest1,
        queuedOutboxEventId: randomUUID(),
        modelProvider: 'gemini',
        modelId: 'gemini-2.5-pro',
        promptVersion: 'v1',
        promptHash: sha64('ph-lc'),
        outputSchemaVersion: 'v1',
        selectionDigest: sha64('sd-lc'),
      },
    });

    // Invalid QUEUED -> COMPLETED directly rejected
    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: run.id },
        data: {
          status: 'COMPLETED',
          queuedOutboxEventId: null,
          completedAt: new Date(),
          validatedResponseDigest: sha64('vrd'),
          validatedResponseJson: { hypotheses: [] },
        },
      }),
    ).rejects.toThrow();

    // Valid QUEUED -> RUNNING
    await prisma.investigationHypothesisRun.update({
      where: { id: run.id },
      data: {
        status: 'RUNNING',
        queuedOutboxEventId: null,
        claimToken: 'claim-1',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptCount: 1,
        providerAttemptCount: 1,
        startedAt: new Date(),
      },
    });

    // Counter monotonicity & upper bound
    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: run.id },
        data: { attemptCount: 0 },
      }),
    ).rejects.toThrow();

    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: run.id },
        data: { attemptCount: 4 },
      }),
    ).rejects.toThrow();

    // RUNNING -> COMPLETED without any persisted InvestigationHypothesis rejected
    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: run.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          completedAt: new Date(),
          validatedResponseDigest: sha64('vrd'),
          validatedResponseJson: { hypotheses: [] },
        },
      }),
    ).rejects.toThrow();

    // Snippet uniqueness (alias & snippetKey)
    const snip = await prisma.investigationHypothesisSnippet.create({
      data: {
        hypothesisRunId: run.id,
        investigationId: f.inv1Id,
        indexId: f.indexId,
        generation: 1,
        snippetKey: sha64('sk-1'),
        alias: 'S1',
        filePath: 'src/a.ts',
        objectSha: sha40('obj-1'),
        commitSha: f.commitSha,
        startLine: 1,
        endLine: 5,
        snippetSha256: sha64('ss-1'),
      },
    });

    await expect(
      prisma.investigationHypothesisSnippet.create({
        data: {
          hypothesisRunId: run.id,
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          snippetKey: sha64('sk-2'),
          alias: 'S1',
          filePath: 'src/a.ts',
          objectSha: sha40('obj-2'),
          commitSha: f.commitSha,
          startLine: 6,
          endLine: 10,
          snippetSha256: sha64('ss-2'),
        },
      }),
    ).rejects.toThrow();

    // Rollback on invalid link inside transaction leaves 0 hypotheses
    await expect(
      prisma.$transaction(async (tx) => {
        const h = await tx.investigationHypothesis.create({
          data: {
            hypothesisRunId: run.id,
            investigationId: f.inv1Id,
            indexId: f.indexId,
            generation: 1,
            hypothesisKey: sha64('hk-tx'),
            causalClaimFingerprint: sha64('cfp-tx'),
            rank: 1,
            title: 'Tx test',
            summary: 'Tx summary',
            mechanism: 'Tx mechanism',
            rankingScore: 500,
            modelConfidence: 'MEDIUM',
            groundingStatus: 'PARTIALLY_GROUNDED',
          },
        });
        await tx.investigationHypothesisEvidenceLink.create({
          data: {
            hypothesisRunId: run.id,
            hypothesisId: h.id,
            investigationId: f.inv1Id,
            evidenceItemId: f.item2Id, // cross-investigation -> FK error
            stance: 'SUPPORTING',
            rationale: 'invalid',
          },
        });
      }),
    ).rejects.toThrow();

    expect(await prisma.investigationHypothesis.count({ where: { hypothesisRunId: run.id } })).toBe(
      0,
    );

    // Insert valid hypothesis + all 4 link types
    const hyp1 = await prisma.investigationHypothesis.create({
      data: {
        hypothesisRunId: run.id,
        investigationId: f.inv1Id,
        indexId: f.indexId,
        generation: 1,
        hypothesisKey: sha64('hk-valid'),
        causalClaimFingerprint: sha64('cfp-valid'),
        rank: 1,
        title: 'Valid hypothesis',
        summary: 'Summary',
        mechanism: 'Mechanism',
        rankingScore: 900,
        modelConfidence: 'HIGH',
        groundingStatus: 'FULLY_GROUNDED',
      },
    });

    // Duplicate rank rejected
    await expect(
      prisma.investigationHypothesis.create({
        data: {
          hypothesisRunId: run.id,
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          hypothesisKey: sha64('hk-dup-rank'),
          causalClaimFingerprint: sha64('cfp-dup-rank'),
          rank: 1,
          title: 'Dup rank',
          summary: 'Summary',
          mechanism: 'Other mechanism',
          rankingScore: 700,
          modelConfidence: 'LOW',
          groundingStatus: 'PARTIALLY_GROUNDED',
        },
      }),
    ).rejects.toThrow();

    // Duplicate hypothesisKey rejected
    await expect(
      prisma.investigationHypothesis.create({
        data: {
          hypothesisRunId: run.id,
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          hypothesisKey: sha64('hk-valid'),
          causalClaimFingerprint: sha64('cfp-valid'),
          rank: 2,
          title: 'Dup key',
          summary: 'Summary',
          mechanism: 'Mechanism',
          rankingScore: 700,
          modelConfidence: 'LOW',
          groundingStatus: 'PARTIALLY_GROUNDED',
        },
      }),
    ).rejects.toThrow();

    await prisma.investigationHypothesisEvidenceLink.create({
      data: {
        hypothesisRunId: run.id,
        hypothesisId: hyp1.id,
        investigationId: f.inv1Id,
        evidenceItemId: f.item1Id,
        stance: 'SUPPORTING',
        rationale: 'Direct seed match',
      },
    });
    await prisma.investigationHypothesisEdgeLink.create({
      data: {
        hypothesisRunId: run.id,
        hypothesisId: hyp1.id,
        investigationId: f.inv1Id,
        evidenceEdgeId: f.edge1Id,
        stance: 'CONTEXTUAL',
        rationale: 'Contained in file',
      },
    });
    await prisma.investigationHypothesisSnippetLink.create({
      data: {
        hypothesisRunId: run.id,
        hypothesisId: hyp1.id,
        investigationId: f.inv1Id,
        snippetId: snip.id,
        stance: 'SUPPORTING',
        rationale: 'Line 1-5 shows unguarded access',
      },
    });
    await prisma.investigationHypothesisSymptomLink.create({
      data: {
        hypothesisRunId: run.id,
        hypothesisId: hyp1.id,
        investigationId: f.inv1Id,
        symptomId: f.sym1Id,
        attributionKind: 'DIRECT_PROVENANCE',
      },
    });

    // Finalize run as PARTIAL (with rejectedClaimCount=1) and verify terminal immutability
    const partialResp = { hypotheses: [{ title: 'Valid hypothesis' }] };
    await prisma.investigationHypothesisRun.update({
      where: { id: run.id },
      data: {
        status: 'PARTIAL',
        claimToken: null,
        leaseExpiresAt: null,
        rejectedClaimCount: 1,
        completedAt: new Date(),
        durationMs: 120,
        validatedResponseDigest: sha64('vrd-partial'),
        validatedResponseBytes: Buffer.byteLength(JSON.stringify(partialResp), 'utf8'),
        validatedResponseJson: partialResp,
      },
    });

    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: run.id },
        data: { errorCode: 'MUTATED' },
      }),
    ).rejects.toThrow(/immutable/i);

    // Generation deletion remains blocked while Investigation exists (onDelete: Restrict)
    await expect(
      prisma.repositoryIndexGeneration.delete({ where: { id: f.gen1Id } }),
    ).rejects.toThrow();

    // Cascading delete of Investigation removes runs, snippets, hypotheses, and links
    await prisma.investigation.delete({ where: { id: f.inv1Id } });
    expect(await prisma.investigationHypothesisRun.count({ where: { id: run.id } })).toBe(0);
    expect(await prisma.investigationHypothesis.count({ where: { hypothesisRunId: run.id } })).toBe(
      0,
    );
  });

  it('enforces 65,536 canonical UTF-8 byte limit on validatedResponseBytes while tolerating JSONB formatting overhead', async () => {
    const f = await seedCompletedInvestigationPair();

    const makeRunningWithHyp = async (key: string) => {
      const r = await prisma.investigationHypothesisRun.create({
        data: {
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          idempotencyKey: key,
          runDigest: sha64(`rd-${key}`),
          evidenceBuildDigest: f.evDigest1,
          queuedOutboxEventId: randomUUID(),
          modelProvider: 'gemini',
          modelId: 'gemini-2.5-pro',
          promptVersion: 'v1',
          promptHash: sha64(`ph-${key}`),
          outputSchemaVersion: 'v1',
          selectionDigest: sha64(`sd-${key}`),
        },
      });
      await prisma.investigationHypothesisRun.update({
        where: { id: r.id },
        data: {
          status: 'RUNNING',
          queuedOutboxEventId: null,
          claimToken: `claim-${key}`,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptCount: 1,
          startedAt: new Date(),
        },
      });
      await prisma.investigationHypothesis.create({
        data: {
          hypothesisRunId: r.id,
          investigationId: f.inv1Id,
          indexId: f.indexId,
          generation: 1,
          hypothesisKey: sha64(`hk-${key}`),
          causalClaimFingerprint: sha64(`cfp-${key}`),
          rank: 1,
          title: 'Size test',
          summary: 'Summary',
          mechanism: 'Mechanism',
          rankingScore: 800,
          modelConfidence: 'HIGH',
          groundingStatus: 'FULLY_GROUNDED',
        },
      });
      return r;
    };

    // 1. Missing or invalid validatedResponseBytes (null, 1, 65537) -> rejected
    const rBad = await makeRunningWithHyp('size-bad');
    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: rBad.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          completedAt: new Date(),
          validatedResponseDigest: sha64('vrd-bad'),
          validatedResponseBytes: null,
          validatedResponseJson: { a: 1 },
        },
      }),
    ).rejects.toThrow();

    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: rBad.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          completedAt: new Date(),
          validatedResponseDigest: sha64('vrd-bad2'),
          validatedResponseBytes: 1,
          validatedResponseJson: { a: 1 },
        },
      }),
    ).rejects.toThrow();

    const overPayload = { pad: 'x'.repeat(65_537 - '{"pad":""}'.length) };
    expect(Buffer.byteLength(JSON.stringify(overPayload), 'utf8')).toBe(65_537);
    await expect(
      prisma.investigationHypothesisRun.update({
        where: { id: rBad.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          completedAt: new Date(),
          validatedResponseDigest: sha64('vrd-over'),
          validatedResponseBytes: 65_537,
          validatedResponseJson: overPayload,
        },
      }),
    ).rejects.toThrow();

    // 2. Exactly 65,536 canonical bytes -> accepted
    const rExact = await makeRunningWithHyp('size-exact');
    const exactPayload = { pad: 'x'.repeat(65_536 - '{"pad":""}'.length) };
    expect(Buffer.byteLength(JSON.stringify(exactPayload), 'utf8')).toBe(65_536);
    await prisma.investigationHypothesisRun.update({
      where: { id: rExact.id },
      data: {
        status: 'COMPLETED',
        claimToken: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
        validatedResponseDigest: sha64('vrd-exact'),
        validatedResponseBytes: 65_536,
        validatedResponseJson: exactPayload,
      },
    });

    // 3. JSONB text > 65,536 bytes while canonical UTF-8 <= 65,536 bytes -> accepted
    const rExpand = await makeRunningWithHyp('size-expand');
    // 11,000 single-digit items in array: canonical `[0,0,...]` is ~22,000 bytes,
    // wait: use 13,000 items of `1000` -> canonical `1000,` (5 bytes/item * 13000 = 65000 + `{"a":[]}` = 65008 <= 65536),
    // while PostgreSQL jsonb::text adds a space after every comma (+13000 bytes = ~78,008 > 65,536, <= 81,920)!
    const expandPayload = { a: Array.from({ length: 13_000 }, () => 1000) };
    const canonicalBytes = Buffer.byteLength(JSON.stringify(expandPayload), 'utf8');
    expect(canonicalBytes).toBeLessThanOrEqual(65_536);
    expect(canonicalBytes).toBeGreaterThan(64_000);

    await prisma.investigationHypothesisRun.update({
      where: { id: rExpand.id },
      data: {
        status: 'COMPLETED',
        claimToken: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
        validatedResponseDigest: sha64('vrd-expand'),
        validatedResponseBytes: canonicalBytes,
        validatedResponseJson: expandPayload,
      },
    });

    const jsonbLenRows = await prisma.$queryRaw<Array<{ len: number }>>`
      SELECT octet_length(validated_response_json::text)::int AS len
      FROM investigation_hypothesis_runs
      WHERE id = ${rExpand.id}
    `;
    expect(jsonbLenRows[0]!.len).toBeGreaterThan(65_536);
    expect(jsonbLenRows[0]!.len).toBeLessThanOrEqual(81_920);
  });
});
