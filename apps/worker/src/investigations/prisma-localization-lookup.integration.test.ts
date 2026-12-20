import { createHash, randomUUID } from 'node:crypto';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localizeInvestigationSymptoms } from './localization-engine.js';
import {
  createPrismaLocalizationLookup,
  LocalizationPinError,
} from './prisma-localization-lookup.js';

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

describe('prisma-localization-lookup PostgreSQL integration', () => {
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

  async function seedPinnedFixture() {
    const repoId = randomUUID();
    createdRepoIds.push(repoId);
    const revId = randomUUID();
    const invId = randomUUID();
    const indexId = randomUUID();
    const gen1Id = randomUUID();
    const gen2Id = randomUUID();
    const investigationId = randomUUID();
    const symptomId = randomUUID();

    await prisma.repository.create({
      data: {
        id: repoId,
        provider: 'GITHUB',
        owner: 'forgelens-test',
        name: `loc-test-${repoId.slice(0, 8)}`,
        canonicalUrl: `https://github.com/forgelens-test/loc-test-${repoId.slice(0, 8)}`,
        defaultBranch: 'main',
      },
    });

    await prisma.repositoryRevision.create({
      data: {
        id: revId,
        repositoryId: repoId,
        commitSha: sha40(`commit-${repoId}`),
        requestedRef: 'main',
      },
    });

    // Inventory uses generation = 1, while index uses generation = 1 and generation = 2
    await prisma.repositoryInventory.create({
      data: {
        id: invId,
        revisionId: revId,
        inventoryVersion: '1.1.0',
        idempotencyKey: `inv-${revId}`,
        status: 'COMPLETED',
        generation: 1,
        completedAt: new Date(),
      },
    });

    await prisma.repositoryInventoryFile.createMany({
      data: [
        {
          inventoryId: invId,
          generation: 1,
          path: 'src/auth/verify.ts',
          objectSha: sha40('f1'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 512,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
        {
          inventoryId: invId,
          generation: 1,
          path: 'src/excluded/secret.ts',
          objectSha: sha40('f2'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 512,
          language: 'typescript',
          category: 'SOURCE',
          included: false,
          exclusionReason: 'IGNORED_DIRECTORY',
        },
        {
          inventoryId: invId,
          generation: 1,
          path: 'src/hot/items.ts',
          objectSha: sha40('f3'),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 1024,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
      ],
    });

    await prisma.repositoryIndex.create({
      data: {
        id: indexId,
        revisionId: revId,
        analyzerVersion: '1.0.0',
        idempotencyKey: `idx-${revId}`,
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

    // Generation 1 symbol (must NOT leak into generation 2 investigation)
    const gen1LeakSym = sha64('gen1-leak');
    await prisma.repositorySymbol.create({
      data: {
        indexId,
        generation: 1,
        symbolId: gen1LeakSym,
        filePath: 'src/auth/verify.ts',
        name: 'gen1OnlySymbol',
        kind: 'FUNCTION',
        isExported: true,
        overloadIndex: 0,
        parametersJson: [],
        startLine: 1,
        startColumn: 1,
        endLine: 5,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      },
    });

    // Generation 2 symbols: multi-hop chain Security -> AuthService -> verifyToken
    const nsId = sha64('gen2-ns');
    const clsId = sha64('gen2-cls');
    const methodId = sha64('gen2-method');
    const excludedSymId = sha64('gen2-excluded');
    const coldSymId = sha64('gen2-cold');

    await prisma.repositorySymbol.createMany({
      data: [
        {
          indexId,
          generation: 2,
          symbolId: nsId,
          filePath: 'src/auth/verify.ts',
          name: 'Security',
          kind: 'NAMESPACE',
          isExported: true,
          parentSymbolId: null,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 40,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId,
          generation: 2,
          symbolId: clsId,
          filePath: 'src/auth/verify.ts',
          name: 'AuthService',
          kind: 'CLASS',
          isExported: true,
          parentSymbolId: nsId,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 2,
          startColumn: 3,
          endLine: 39,
          endColumn: 4,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId,
          generation: 2,
          symbolId: methodId,
          filePath: 'src/auth/verify.ts',
          name: 'verifyToken',
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: clsId,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 10,
          startColumn: 5,
          endLine: 20,
          endColumn: 6,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        // Symbol sitting in an excluded file (`included: false`)
        {
          indexId,
          generation: 2,
          symbolId: excludedSymId,
          filePath: 'src/excluded/secret.ts',
          name: 'secretLeakFn',
          kind: 'FUNCTION',
          isExported: true,
          parentSymbolId: null,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 10,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
        {
          indexId,
          generation: 2,
          symbolId: coldSymId,
          filePath: 'src/auth/verify.ts',
          name: 'coldUniqueTarget',
          kind: 'FUNCTION',
          isExported: true,
          parentSymbolId: null,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 25,
          startColumn: 1,
          endLine: 30,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      ],
    });

    // Seed 25 `hotItem` symbols to test keyset pagination & +1 probe truncation
    await prisma.repositorySymbol.createMany({
      data: Array.from({ length: 25 }, (_, i) => ({
        indexId,
        generation: 2,
        symbolId: sha64(`gen2-hot-${i}`),
        filePath: 'src/hot/items.ts',
        name: 'hotItem',
        kind: 'VARIABLE',
        isExported: false,
        parentSymbolId: null,
        overloadIndex: i,
        parametersJson: [],
        startLine: i + 1,
        startColumn: 1,
        endLine: i + 1,
        endColumn: 15,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      })),
    });

    await prisma.investigation.create({
      data: {
        id: investigationId,
        repositoryId: repoId,
        revisionId: revId,
        indexId,
        generationId: gen2Id,
        generation: 2,
        idempotencyKey: `idem-${investigationId}`,
        requestDigest: sha64(`digest-${investigationId}`),
        bugReport: 'Bug report',
        status: 'QUEUED',
        queuedOutboxEventId: randomUUID(),
        symptoms: {
          create: {
            id: symptomId,
            ordinal: 0,
            description: 'Initial symptom',
          },
        },
      },
    });

    return {
      repoId,
      revId,
      invId,
      indexId,
      gen1Id,
      gen2Id,
      investigationId,
      symptomId,
      methodId,
      coldSymId,
    };
  }

  it('rejects ownership mismatches and non-retained/uncompleted generations with LocalizationPinError', async () => {
    const f = await seedPinnedFixture();
    const lookup = createPrismaLocalizationLookup(prisma);

    await expect(
      lookup.verifyOwnershipAndScope({
        investigationId: f.investigationId,
        repositoryId: randomUUID(),
        revisionId: f.revId,
        indexId: f.indexId,
        generationId: f.gen2Id,
        generation: 2,
        symptoms: [{ id: f.symptomId, ordinal: 0, description: 'x' }],
      }),
    ).rejects.toMatchObject({ code: 'INVESTIGATION_OWNERSHIP_MISMATCH' });

    await expect(
      lookup.verifyOwnershipAndScope({
        investigationId: f.investigationId,
        repositoryId: f.repoId,
        revisionId: f.revId,
        indexId: f.indexId,
        generationId: f.gen2Id,
        generation: 2,
        symptoms: [{ id: randomUUID(), ordinal: 0, description: 'x' }],
      }),
    ).rejects.toBeInstanceOf(LocalizationPinError);
  });

  it('enforces generation & inventory isolation, excludes included=false files, and resolves multi-hop ancestors', async () => {
    const f = await seedPinnedFixture();
    const lookup = createPrismaLocalizationLookup(prisma);

    const result = await localizeInvestigationSymptoms(lookup, {
      investigationId: f.investigationId,
      repositoryId: f.repoId,
      revisionId: f.revId,
      indexId: f.indexId,
      generationId: f.gen2Id,
      generation: 2,
      symptoms: [
        {
          id: f.symptomId,
          ordinal: 0,
          description:
            'Check Security.AuthService.verifyToken at src/auth/verify.ts:15 and ignore src/excluded/secret.ts:3 secretLeakFn gen1OnlySymbol',
        },
      ],
    });

    expect(result.outcome).toBe('EXACT');
    expect(result.truncated).toBe(false);

    // Excluded file and its symbol must never appear
    expect(result.candidates.some((c) => c.filePath === 'src/excluded/secret.ts')).toBe(false);
    expect(result.candidates.some((c) => c.matchedToken === 'secretLeakFn')).toBe(false);
    // Gen 1 symbol must never leak into Gen 2
    expect(result.candidates.some((c) => c.matchedToken === 'gen1OnlySymbol')).toBe(false);

    // Multi-hop ancestor chain Security.AuthService.verifyToken resolved
    const qnCand = result.candidates.find((c) => c.matchKind === 'QUALIFIED_NAME');
    expect(qnCand?.symbolId).toBe(f.methodId);
    expect(qnCand?.certainty).toBe('EXACT');

    // Line-only hit at src/auth/verify.ts:15 resolved to innermost verifyToken
    const lineCand = result.candidates.find((c) => c.matchKind === 'FILE_LINE_HIT');
    expect(lineCand?.symbolId).toBe(f.methodId);
  });

  it('paginates keyset cursors fairly across hot and cold tokens and detects +1 probe truncation', async () => {
    const f = await seedPinnedFixture();
    const lookup = createPrismaLocalizationLookup(prisma);

    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        investigationId: f.investigationId,
        repositoryId: f.repoId,
        revisionId: f.revId,
        indexId: f.indexId,
        generationId: f.gen2Id,
        generation: 2,
        symptoms: [
          {
            id: f.symptomId,
            ordinal: 0,
            description: 'hotItem collided with coldUniqueTarget',
          },
        ],
      },
      {
        budgets: {
          quantumRows: 10,
          perSymbolNameCap: 15,
          maxDbRoundTrips: 10,
          maxTotalRetrievedRows: 50,
        },
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');

    const coldCand = result.candidates.find((c) => c.symbolId === f.coldSymId);
    expect(coldCand).toBeDefined();
    expect(coldCand!.certainty).toBe('EXACT');
    expect(coldCand!.truncated).toBe(false);

    const hotGroup = result.symptoms[0]!.evidenceGroups.find(
      (g) => g.normalizedToken === 'hotItem',
    );
    expect(hotGroup?.truncated).toBe(true);
    expect(hotGroup?.matchCount).toBe(15);
  });
});
