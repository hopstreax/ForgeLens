import { randomUUID } from 'node:crypto';
import { computeCanonicalSymbolEdgeId, computeCanonicalSymbolId } from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

const logger = createLogger({ service: 'api-graph-int-test', level: 'silent', env: 'test' });

async function deleteTestRepositories(
  prisma: PrismaClient,
  repoIds: readonly string[],
): Promise<void> {
  const indexes = await prisma.repositoryIndex.findMany({
    where: { revision: { repositoryId: { in: [...repoIds] } } },
    select: { id: true },
  });
  const indexIds = indexes.map((i) => i.id);
  if (indexIds.length > 0) {
    await prisma.repositoryIndexDiagnostic.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySemanticProject.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryModuleEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexFileOutcome.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexBatch.deleteMany({ where: { indexId: { in: indexIds } } });
  }
  await prisma.repository.deleteMany({ where: { id: { in: [...repoIds] } } });
}
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

let prisma: PrismaClient;
let dbAvailable = false;

beforeAll(async () => {
  prisma = createPrismaClient(DB_URL);
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function seedRichGraphFixture() {
  const unique = randomUUID().slice(0, 8);
  const repoA = await prisma.repository.create({
    data: {
      canonicalUrl: `https://github.com/forgelens-graph/repo-a-${unique}`,
      provider: 'GITHUB',
      owner: 'forgelens-graph',
      name: `repo-a-${unique}`,
    },
  });
  const repoB = await prisma.repository.create({
    data: {
      canonicalUrl: `https://github.com/forgelens-graph/repo-b-${unique}`,
      provider: 'GITHUB',
      owner: 'forgelens-graph',
      name: `repo-b-${unique}`,
    },
  });

  const revA = await prisma.repositoryRevision.create({
    data: {
      repositoryId: repoA.id,
      commitSha: '1'.repeat(40),
      requestedRef: 'main',
      snapshotStatus: 'COMPLETED',
    },
  });
  const invA = await prisma.repositoryInventory.create({
    data: {
      revisionId: revA.id,
      inventoryVersion: '1.1.0',
      idempotencyKey: `${revA.id}:1.1.0`,
      status: 'COMPLETED',
      generation: 1,
    },
  });

  const indexA = await prisma.repositoryIndex.create({
    data: {
      revisionId: revA.id,
      analyzerVersion: '0.1.0',
      idempotencyKey: `${revA.id}:0.1.0`,
      generationCounter: 2,
    },
  });
  await prisma.repositoryIndexGeneration.create({
    data: {
      indexId: indexA.id,
      generation: 1,
      inventoryId: invA.id,
      revisionId: revA.id,
      status: 'FAILED',
      completedAt: new Date(),
    },
  });
  await prisma.repositoryIndexGeneration.create({
    data: {
      indexId: indexA.id,
      generation: 2,
      inventoryId: invA.id,
      revisionId: revA.id,
      status: 'COMPLETED',
      effectiveVersionHash: HASH_A,
      structuralVersionHash: HASH_B,
      semanticVersionHash: HASH_C,
      semanticStatus: 'FULL',
      eligibleFileCount: 3,
      indexedFileCount: 3,
      symbolCount: 6,
      edgeCount: 3,
      symbolEdgeCount: 10,
      semanticProjectCount: 1,
      semanticFailedProjectCount: 0,
      completedAt: new Date(),
    },
  });
  await prisma.repositoryIndex.update({
    where: { id: indexA.id },
    data: {
      currentGenerationIndexId: indexA.id,
      currentGeneration: 2,
    },
  });

  await prisma.repositorySemanticProject.create({
    data: {
      indexId: indexA.id,
      generation: 2,
      projectKey: 'tsconfig.json',
      configPath: 'tsconfig.json',
      semanticVersionHash: HASH_C,
      inputDigest: HASH_A,
      outputDigest: HASH_B,
      status: 'FULL',
      failureReason: null,
      fileCount: 3,
      edgeCount: 10,
      diagnosticCount: 0,
      durationMs: 15,
    },
  });

  const symEntry = computeCanonicalSymbolId({
    filePath: 'src/entry.ts',
    scopePath: [],
    kind: 'FUNCTION',
    name: 'entry',
    overloadIndex: 0,
  });
  const symService = computeCanonicalSymbolId({
    filePath: 'src/service.ts',
    scopePath: [],
    kind: 'CLASS',
    name: 'UserService',
    overloadIndex: 0,
  });
  const symMethod = computeCanonicalSymbolId({
    filePath: 'src/service.ts',
    scopePath: ['UserService'],
    kind: 'METHOD',
    name: 'run',
    overloadIndex: 0,
  });
  const symLeaf = computeCanonicalSymbolId({
    filePath: 'src/leaf.ts',
    scopePath: [],
    kind: 'FUNCTION',
    name: 'leafFn',
    overloadIndex: 0,
  });
  const symBase = computeCanonicalSymbolId({
    filePath: 'src/types.ts',
    scopePath: [],
    kind: 'CLASS',
    name: 'BaseService',
    overloadIndex: 0,
  });
  const symIface = computeCanonicalSymbolId({
    filePath: 'src/types.ts',
    scopePath: [],
    kind: 'INTERFACE',
    name: 'Runnable',
    overloadIndex: 0,
  });
  const symOldGen = computeCanonicalSymbolId({
    filePath: 'src/old.ts',
    scopePath: [],
    kind: 'FUNCTION',
    name: 'staleGen1Symbol',
    overloadIndex: 0,
  });

  // Generation 1 (stale) symbols that must NEVER leak into generation 2 or symbol hydration
  await prisma.repositorySymbol.createMany({
    data: [
      {
        indexId: indexA.id,
        generation: 1,
        symbolId: symOldGen,
        filePath: 'src/old.ts',
        name: 'staleGen1Symbol',
        fullyQualifiedName: 'staleGen1Symbol',
        kind: 'FUNCTION',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: 'staleGen1Symbol()',
        parametersJson: [],
        returnType: 'void',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 20,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
      {
        indexId: indexA.id,
        generation: 1,
        symbolId: symMethod,
        filePath: 'src/service.ts',
        name: 'run',
        fullyQualifiedName: 'UserService.run',
        kind: 'METHOD',
        visibility: 'PUBLIC',
        isExported: false,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: 'staleGen1Run()',
        parametersJson: [],
        returnType: 'void',
        startLine: 99,
        startColumn: 1,
        endLine: 99,
        endColumn: 20,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
    ],
  });

  // Generation 2 (current) symbols
  await prisma.repositorySymbol.createMany({
    data: [
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symEntry,
        filePath: 'src/entry.ts',
        name: 'entry',
        fullyQualifiedName: 'entry',
        kind: 'FUNCTION',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: 'entry()',
        parametersJson: [],
        returnType: 'void',
        startLine: 3,
        startColumn: 1,
        endLine: 5,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: 'TS_COMPILER_API',
      },
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symBase,
        filePath: 'src/types.ts',
        name: 'BaseService',
        fullyQualifiedName: 'BaseService',
        kind: 'CLASS',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: null,
        parametersJson: [],
        returnType: null,
        startLine: 1,
        startColumn: 1,
        endLine: 3,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symIface,
        filePath: 'src/types.ts',
        name: 'Runnable',
        fullyQualifiedName: 'Runnable',
        kind: 'INTERFACE',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: null,
        parametersJson: [],
        returnType: null,
        startLine: 5,
        startColumn: 1,
        endLine: 7,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symService,
        filePath: 'src/service.ts',
        name: 'UserService',
        fullyQualifiedName: 'UserService',
        kind: 'CLASS',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: null,
        parametersJson: [],
        returnType: null,
        startLine: 2,
        startColumn: 1,
        endLine: 6,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: 'TS_COMPILER_API',
      },
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symMethod,
        filePath: 'src/service.ts',
        name: 'run',
        fullyQualifiedName: 'UserService.run',
        kind: 'METHOD',
        visibility: 'PUBLIC',
        isExported: false,
        isDefaultExport: false,
        parentSymbolId: symService,
        overloadIndex: 0,
        signature: 'run()',
        parametersJson: [],
        returnType: 'number',
        startLine: 3,
        startColumn: 3,
        endLine: 5,
        endColumn: 4,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: 'TS_COMPILER_API',
      },
      {
        indexId: indexA.id,
        generation: 2,
        symbolId: symLeaf,
        filePath: 'src/leaf.ts',
        name: 'leafFn',
        fullyQualifiedName: 'leafFn',
        kind: 'FUNCTION',
        visibility: 'PUBLIC',
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: 'leafFn()',
        parametersJson: [],
        returnType: 'number',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 30,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: 'TS_COMPILER_API',
      },
    ],
  });

  // Module edges
  await prisma.repositoryModuleEdge.createMany({
    data: [
      {
        indexId: indexA.id,
        generation: 2,
        edgeKind: 'NAMED_IMPORT',
        sourcePath: 'src/entry.ts',
        rawSpecifier: './service',
        importedNames: ['UserService'],
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolvedTargetPath: 'src/service.ts',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 35,
        syntaxSource: 'TREE_SITTER',
        semanticSource: 'TS_COMPILER_API',
      },
      {
        indexId: indexA.id,
        generation: 2,
        edgeKind: 'NAMED_IMPORT',
        sourcePath: 'src/entry.ts',
        rawSpecifier: 'zod',
        importedNames: ['z'],
        resolutionStatus: 'EXTERNAL_PACKAGE',
        resolvedTargetPath: null,
        startLine: 2,
        startColumn: 1,
        endLine: 2,
        endColumn: 24,
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
      {
        indexId: indexA.id,
        generation: 2,
        edgeKind: 'DYNAMIC_IMPORT',
        sourcePath: 'src/service.ts',
        rawSpecifier: null,
        importedNames: [],
        resolutionStatus: 'DYNAMIC_EXPRESSION',
        resolvedTargetPath: null,
        startLine: 4,
        startColumn: 5,
        endLine: 4,
        endColumn: 20,
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
    ],
  });

  const makeEdge = (
    input: Parameters<typeof computeCanonicalSymbolEdgeId>[0] & {
      resolutionReason: string | null;
    },
  ) => ({
    indexId: indexA.id,
    generation: 2,
    edgeId: computeCanonicalSymbolEdgeId(input),
    edgeKind: input.edgeKind,
    sourceFilePath: input.sourceFilePath,
    sourceSymbolId: input.sourceSymbolId,
    targetFilePath: input.targetFilePath,
    targetSymbolId: input.targetSymbolId,
    externalPackage: input.externalPackage,
    rawName: input.rawName,
    resolutionStatus: input.resolutionStatus,
    resolutionReason: input.resolutionReason,
    startLine: input.startLine,
    startColumn: input.startColumn,
    endLine: input.endLine,
    endColumn: input.endColumn,
    semanticSource: 'TS_COMPILER_API' as const,
  });

  await prisma.repositorySymbolEdge.createMany({
    data: [
      // 1. CALLS: entry -> UserService.run (depth 1)
      makeEdge({
        edgeKind: 'CALLS',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: symEntry,
        targetFilePath: 'src/service.ts',
        targetSymbolId: symMethod,
        externalPackage: null,
        rawName: 'svc.run',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 4,
        startColumn: 3,
        endLine: 4,
        endColumn: 12,
      }),
      // 2. CALLS: UserService.run -> leafFn (depth 2 from entry)
      makeEdge({
        edgeKind: 'CALLS',
        sourceFilePath: 'src/service.ts',
        sourceSymbolId: symMethod,
        targetFilePath: 'src/leaf.ts',
        targetSymbolId: symLeaf,
        externalPackage: null,
        rawName: 'leafFn',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 4,
        startColumn: 10,
        endLine: 4,
        endColumn: 18,
      }),
      // 3. CALLS: leafFn -> entry (cycle back to entry!)
      makeEdge({
        edgeKind: 'CALLS',
        sourceFilePath: 'src/leaf.ts',
        sourceSymbolId: symLeaf,
        targetFilePath: 'src/entry.ts',
        targetSymbolId: symEntry,
        externalPackage: null,
        rawName: 'entry',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 1,
        startColumn: 20,
        endLine: 1,
        endColumn: 27,
      }),
      // 4. CALLS (DYNAMIC): entry -> unknown callback
      makeEdge({
        edgeKind: 'CALLS',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: symEntry,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: null,
        rawName: 'cb',
        resolutionStatus: 'DYNAMIC',
        resolutionReason: 'CALLBACK_PARAMETER',
        startLine: 4,
        startColumn: 14,
        endLine: 4,
        endColumn: 18,
      }),
      // 5. IMPORTS_SYMBOL (RESOLVED_INTERNAL)
      makeEdge({
        edgeKind: 'IMPORTS_SYMBOL',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: null,
        targetFilePath: 'src/service.ts',
        targetSymbolId: symService,
        externalPackage: null,
        rawName: 'UserService',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'RELATIVE_MODULE_RESOLVED',
        startLine: 1,
        startColumn: 10,
        endLine: 1,
        endColumn: 21,
      }),
      // 6. IMPORTS_SYMBOL (UNRESOLVED declared package without types)
      makeEdge({
        edgeKind: 'IMPORTS_SYMBOL',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: null,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: null,
        rawName: 'z',
        resolutionStatus: 'UNRESOLVED',
        resolutionReason: 'DECLARED_PACKAGE_DEPENDENCY',
        startLine: 2,
        startColumn: 10,
        endLine: 2,
        endColumn: 11,
      }),
      // 7. RE_EXPORTS_SYMBOL (AMBIGUOUS)
      makeEdge({
        edgeKind: 'RE_EXPORTS_SYMBOL',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: null,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: null,
        rawName: '*',
        resolutionStatus: 'AMBIGUOUS',
        resolutionReason: 'AMBIGUOUS_EXPORT_STAR',
        startLine: 2,
        startColumn: 25,
        endLine: 2,
        endColumn: 35,
      }),
      // 8. REFERENCES (RESOLVED_EXTERNAL)
      makeEdge({
        edgeKind: 'REFERENCES',
        sourceFilePath: 'src/entry.ts',
        sourceSymbolId: symEntry,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: 'node:path',
        rawName: 'path.join',
        resolutionStatus: 'RESOLVED_EXTERNAL',
        resolutionReason: 'NODE_BUILTIN_MODULE',
        startLine: 4,
        startColumn: 20,
        endLine: 4,
        endColumn: 29,
      }),
      // 9. TYPE_REFERENCES
      makeEdge({
        edgeKind: 'TYPE_REFERENCES',
        sourceFilePath: 'src/service.ts',
        sourceSymbolId: symMethod,
        targetFilePath: 'src/types.ts',
        targetSymbolId: symIface,
        externalPackage: null,
        rawName: 'Runnable',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 3,
        startColumn: 12,
        endLine: 3,
        endColumn: 20,
      }),
      // 10. EXTENDS & IMPLEMENTS
      makeEdge({
        edgeKind: 'EXTENDS',
        sourceFilePath: 'src/service.ts',
        sourceSymbolId: symService,
        targetFilePath: 'src/types.ts',
        targetSymbolId: symBase,
        externalPackage: null,
        rawName: 'BaseService',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 2,
        startColumn: 25,
        endLine: 2,
        endColumn: 36,
      }),
      makeEdge({
        edgeKind: 'IMPLEMENTS',
        sourceFilePath: 'src/service.ts',
        sourceSymbolId: symService,
        targetFilePath: 'src/types.ts',
        targetSymbolId: symIface,
        externalPackage: null,
        rawName: 'Runnable',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 2,
        startColumn: 48,
        endLine: 2,
        endColumn: 56,
      }),
    ],
  });

  return {
    repoA,
    repoB,
    revA,
    invA,
    indexA,
    symEntry,
    symService,
    symMethod,
    symLeaf,
    symBase,
    symIface,
    symOldGen,
  };
}

describe('graph API PostgreSQL integration', () => {
  it('supports symbol exploration, pagination, filters, and cross-generation isolation', async () => {
    if (!dbAvailable) return;
    const fx = await seedRichGraphFixture();
    const app = buildApp({ logger, prisma });

    try {
      // Index summary
      const idxRes = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/index`,
      });
      expect(idxRes.statusCode).toBe(200);
      expect(idxRes.json().index.generation).toBe(2);
      expect(idxRes.json().semanticProjects).toHaveLength(1);

      // Pagination & deterministic order (must exclude generation 1 stale symbol!)
      const page1 = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols?limit=2&offset=0`,
      });
      const page2 = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols?limit=2&offset=2`,
      });
      expect(page1.statusCode).toBe(200);
      expect(page1.json().total).toBe(6);
      expect(page1.json().items).toHaveLength(2);
      expect(page2.json().items).toHaveLength(2);
      expect(page1.json().items.map((s: { name: string }) => s.name)).not.toContain(
        'staleGen1Symbol',
      );

      // Filters: filePath, kind, name, isExported, semanticSource
      const filtered = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols?filePath=src/service.ts&kind=METHOD&isExported=false&semanticSource=TS_COMPILER_API&name=UserService.run`,
      });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().items).toHaveLength(1);
      expect(filtered.json().items[0].symbolId).toBe(fx.symMethod);

      // Symbol detail & missing symbol 404 (including stale gen 1 symbol!)
      const detailOk = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symMethod}`,
      });
      expect(detailOk.statusCode).toBe(200);
      expect(detailOk.json().symbol.fullyQualifiedName).toBe('UserService.run');

      const detailStale = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symOldGen}`,
      });
      expect(detailStale.statusCode).toBe(404);
      expect(detailStale.json().error.code).toBe('SYMBOL_NOT_FOUND');

      // Cross-repository isolation
      const crossRepo = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoB.id}/revisions/${fx.revA.id}/symbols`,
      });
      expect(crossRepo.statusCode).toBe(404);
      expect(crossRepo.json().error.code).toBe('REVISION_NOT_FOUND');
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repoA.id, fx.repoB.id]);
    }
  });

  it('supports direct and bounded multi-level callers/callees, module dependencies, and all relationship kinds', async () => {
    if (!dbAvailable) return;
    const fx = await seedRichGraphFixture();
    const app = buildApp({ logger, prisma });

    try {
      // Direct callees of entry (includes RESOLVED_INTERNAL and DYNAMIC)
      const callees1 = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symEntry}/callees?depth=1`,
      });
      expect(callees1.statusCode).toBe(200);
      expect(callees1.json().items).toHaveLength(2);
      expect(
        callees1
          .json()
          .items.some((e: { resolutionStatus: string }) => e.resolutionStatus === 'DYNAMIC'),
      ).toBe(true);

      // Multi-level callees (depth=3, handles cycle leafFn -> entry safely without infinite loop)
      const callees3 = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symEntry}/callees?depth=3`,
      });
      expect(callees3.statusCode).toBe(200);
      expect(callees3.json().items.map((e: { depth: number }) => e.depth)).toContain(2);

      // Bounded traversal limit truncation
      const calleesLimited = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symEntry}/callees?depth=3&limit=1`,
      });
      expect(calleesLimited.statusCode).toBe(200);
      expect(calleesLimited.json().items).toHaveLength(1);
      expect(calleesLimited.json().truncated).toBe(true);

      // Direct callers of leafFn
      const callers1 = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symLeaf}/callers?depth=1`,
      });
      expect(callers1.statusCode).toBe(200);
      expect(callers1.json().items).toHaveLength(1);
      expect(callers1.json().items[0].sourceSymbol.symbolId).toBe(fx.symMethod);

      // Module dependencies: outgoing from src/entry.ts and incoming to src/service.ts
      const modOut = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/modules/dependencies?filePath=src/entry.ts&direction=outgoing`,
      });
      expect(modOut.statusCode).toBe(200);
      expect(modOut.json().moduleEdgesTotal).toBe(2);
      expect(modOut.json().symbolBindingsTotal).toBe(3);

      const modIn = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/modules/dependencies?filePath=src/service.ts&direction=incoming`,
      });
      expect(modIn.statusCode).toBe(200);
      expect(modIn.json().moduleEdgesTotal).toBe(1);
      expect(modIn.json().symbolBindingsTotal).toBe(1);

      // Every supported edge kind via /relationships
      for (const edgeKind of [
        'IMPORTS_SYMBOL',
        'RE_EXPORTS_SYMBOL',
        'CALLS',
        'REFERENCES',
        'TYPE_REFERENCES',
        'EXTENDS',
        'IMPLEMENTS',
      ]) {
        const relRes = await app.inject({
          method: 'GET',
          url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/relationships?edgeKind=${edgeKind}`,
        });
        expect(relRes.statusCode).toBe(200);
        expect(relRes.json().items.length).toBeGreaterThanOrEqual(1);
        expect(relRes.json().items[0].edgeKind).toBe(edgeKind);
      }

      // External relationship preserves externalPackage and isExternal=true
      const extRes = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/relationships?resolutionStatus=RESOLVED_EXTERNAL`,
      });
      expect(extRes.statusCode).toBe(200);
      expect(extRes.json().items[0].isExternal).toBe(true);
      expect(extRes.json().items[0].externalPackage).toBe('node:path');
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repoA.id, fx.repoB.id]);
    }
  });

  it('handles empty/structural-only SKIPPED indexes and rejects incomplete/failed indexes', async () => {
    if (!dbAvailable) return;
    const unique = randomUUID().slice(0, 8);
    const repo = await prisma.repository.create({
      data: {
        canonicalUrl: `https://github.com/forgelens-graph/empty-${unique}`,
        provider: 'GITHUB',
        owner: 'forgelens-graph',
        name: `empty-${unique}`,
      },
    });
    const revSkipped = await prisma.repositoryRevision.create({
      data: {
        repositoryId: repo.id,
        commitSha: '2'.repeat(40),
        requestedRef: 'main',
        snapshotStatus: 'COMPLETED',
      },
    });
    const invSkipped = await prisma.repositoryInventory.create({
      data: {
        revisionId: revSkipped.id,
        inventoryVersion: '1.1.0',
        idempotencyKey: `${revSkipped.id}:1.1.0`,
        status: 'COMPLETED',
        generation: 1,
      },
    });
    const idxSkipped = await prisma.repositoryIndex.create({
      data: {
        revisionId: revSkipped.id,
        analyzerVersion: '0.1.0',
        idempotencyKey: `${revSkipped.id}:0.1.0`,
        generationCounter: 1,
      },
    });
    await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: idxSkipped.id,
        generation: 1,
        inventoryId: invSkipped.id,
        revisionId: revSkipped.id,
        status: 'COMPLETED',
        semanticStatus: 'SKIPPED',
        edgeCount: 1,
        completedAt: new Date(),
      },
    });
    await prisma.repositoryIndex.update({
      where: { id: idxSkipped.id },
      data: {
        currentGenerationIndexId: idxSkipped.id,
        currentGeneration: 1,
      },
    });
    await prisma.repositoryModuleEdge.create({
      data: {
        indexId: idxSkipped.id,
        generation: 1,
        edgeKind: 'STATIC_IMPORT',
        sourcePath: 'src/a.ts',
        rawSpecifier: './b',
        importedNames: [],
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolvedTargetPath: 'src/b.ts',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 20,
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
      },
    });

    const revFailed = await prisma.repositoryRevision.create({
      data: {
        repositoryId: repo.id,
        commitSha: '3'.repeat(40),
        requestedRef: 'failed-branch',
        snapshotStatus: 'COMPLETED',
      },
    });
    const invFailed = await prisma.repositoryInventory.create({
      data: {
        revisionId: revFailed.id,
        inventoryVersion: '1.1.0',
        idempotencyKey: `${revFailed.id}:1.1.0`,
        status: 'COMPLETED',
        generation: 1,
      },
    });
    const idxFailed = await prisma.repositoryIndex.create({
      data: {
        revisionId: revFailed.id,
        analyzerVersion: '0.1.0',
        idempotencyKey: `${revFailed.id}:0.1.0`,
        generationCounter: 1,
      },
    });
    await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: idxFailed.id,
        generation: 1,
        inventoryId: invFailed.id,
        revisionId: revFailed.id,
        status: 'FAILED',
        completedAt: new Date(),
      },
    });

    const app = buildApp({ logger, prisma });
    try {
      const emptySym = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${repo.id}/revisions/${revSkipped.id}/symbols`,
      });
      expect(emptySym.statusCode).toBe(200);
      expect(emptySym.json().index.semanticStatus).toBe('SKIPPED');
      expect(emptySym.json().items).toEqual([]);
      expect(emptySym.json().total).toBe(0);

      const skippedMods = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${repo.id}/revisions/${revSkipped.id}/modules/dependencies`,
      });
      expect(skippedMods.statusCode).toBe(200);
      expect(skippedMods.json().moduleEdgesTotal).toBe(1);
      expect(skippedMods.json().symbolBindingsTotal).toBe(0);

      const failedIdx = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${repo.id}/revisions/${revFailed.id}/relationships`,
      });
      expect(failedIdx.statusCode).toBe(409);
      expect(failedIdx.json().error.code).toBe('INDEX_NOT_COMPLETED');
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [repo.id]);
    }
  });

  it('enforces AND filter composition, exact intermediate-depth BFS truncation, independent module pagination, and cross-generation hydration consistency', async () => {
    if (!dbAvailable) return;
    const fx = await seedRichGraphFixture();

    // Add a 1-hop dead-end chain (symChain -> symTerminal) to verify truncated=false when limit is reached at depth=1 with no depth=2 edges
    const symChain = computeCanonicalSymbolId({
      filePath: 'src/chain.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: 'chainStart',
      overloadIndex: 0,
    });
    const symTerminal = computeCanonicalSymbolId({
      filePath: 'src/chain.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: 'chainEnd',
      overloadIndex: 0,
    });
    await prisma.repositorySymbol.createMany({
      data: [
        {
          indexId: fx.indexA.id,
          generation: 2,
          symbolId: symChain,
          filePath: 'src/chain.ts',
          name: 'chainStart',
          fullyQualifiedName: 'chainStart',
          kind: 'FUNCTION',
          visibility: 'PUBLIC',
          isExported: true,
          isDefaultExport: false,
          parentSymbolId: null,
          overloadIndex: 0,
          signature: 'chainStart()',
          parametersJson: [],
          returnType: 'void',
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 30,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
          semanticSource: 'TS_COMPILER_API',
        },
        {
          indexId: fx.indexA.id,
          generation: 2,
          symbolId: symTerminal,
          filePath: 'src/chain.ts',
          name: 'chainEnd',
          fullyQualifiedName: 'chainEnd',
          kind: 'FUNCTION',
          visibility: 'PUBLIC',
          isExported: true,
          isDefaultExport: false,
          parentSymbolId: null,
          overloadIndex: 0,
          signature: 'chainEnd()',
          parametersJson: [],
          returnType: 'void',
          startLine: 2,
          startColumn: 1,
          endLine: 2,
          endColumn: 20,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
          semanticSource: 'TS_COMPILER_API',
        },
      ],
    });
    await prisma.repositorySymbolEdge.create({
      data: {
        indexId: fx.indexA.id,
        generation: 2,
        edgeId: computeCanonicalSymbolEdgeId({
          edgeKind: 'CALLS',
          sourceFilePath: 'src/chain.ts',
          sourceSymbolId: symChain,
          targetFilePath: 'src/chain.ts',
          targetSymbolId: symTerminal,
          externalPackage: null,
          rawName: 'chainEnd',
          resolutionStatus: 'RESOLVED_INTERNAL',
          startLine: 1,
          startColumn: 20,
          endLine: 1,
          endColumn: 28,
        }),
        edgeKind: 'CALLS',
        sourceFilePath: 'src/chain.ts',
        sourceSymbolId: symChain,
        targetFilePath: 'src/chain.ts',
        targetSymbolId: symTerminal,
        externalPackage: null,
        rawName: 'chainEnd',
        resolutionStatus: 'RESOLVED_INTERNAL',
        resolutionReason: 'DIRECT_DECLARATION',
        startLine: 1,
        startColumn: 20,
        endLine: 1,
        endColumn: 28,
        semanticSource: 'TS_COMPILER_API',
      },
    });

    const app = buildApp({ logger, prisma });
    try {
      // 1. AND filter composition: symbolId=symEntry AND filePath=src/service.ts with direction=both
      // Must return ONLY entry -> UserService.run (not entry -> cb or UserService.run -> leafFn)
      const andRes = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/relationships?symbolId=${fx.symEntry}&filePath=src/service.ts&direction=both`,
      });
      expect(andRes.statusCode).toBe(200);
      expect(andRes.json().total).toBe(1);
      expect(andRes.json().items[0].sourceSymbolId).toBe(fx.symEntry);
      expect(andRes.json().items[0].targetSymbolId).toBe(fx.symMethod);

      // 2. BFS truncation when depth=1 fills limit=2 exactly and depth=2 has reachable edges
      const truncTrue = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symEntry}/callees?depth=2&limit=2`,
      });
      expect(truncTrue.statusCode).toBe(200);
      expect(truncTrue.json().items).toHaveLength(2);
      expect(truncTrue.json().truncated).toBe(true);

      // Complementary case: depth=1 fills limit=1, but depth=2 has NO reachable edges -> truncated=false
      const truncFalse = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${symChain}/callees?depth=2&limit=1`,
      });
      expect(truncFalse.statusCode).toBe(200);
      expect(truncFalse.json().items).toHaveLength(1);
      expect(truncFalse.json().truncated).toBe(false);

      // 3. Independent moduleEdges & symbolBindings pagination (totals 2 vs 3)
      const modPaged = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/modules/dependencies?filePath=src/entry.ts&direction=outgoing&limit=1&offset=0&bindingLimit=2&bindingOffset=1`,
      });
      expect(modPaged.statusCode).toBe(200);
      expect(modPaged.json().moduleEdges).toHaveLength(1);
      expect(modPaged.json().moduleEdgesPagination).toEqual({
        total: 2,
        limit: 1,
        offset: 0,
        hasMore: true,
      });
      expect(modPaged.json().symbolBindings).toHaveLength(2);
      expect(modPaged.json().symbolBindingsPagination).toEqual({
        total: 3,
        limit: 2,
        offset: 1,
        hasMore: false,
      });

      // 4. Cross-generation hydration & cross-endpoint consistency
      const calleesRes = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols/${fx.symEntry}/callees?depth=1&resolutionStatus=RESOLVED_INTERNAL`,
      });
      expect(calleesRes.statusCode).toBe(200);
      const calleeEdge = calleesRes.json().items[0];
      expect(calleeEdge.targetSymbol.signature).toBe('run()');
      expect(calleeEdge.targetSymbol.startLine).toBe(3);

      const relEdge = andRes.json().items[0];
      expect(calleeEdge.edgeId).toBe(relEdge.edgeId);
      expect(calleeEdge.edgeKind).toBe(relEdge.edgeKind);
      expect(calleeEdge.resolutionStatus).toBe(relEdge.resolutionStatus);
      expect(calleeEdge.resolutionReason).toBe(relEdge.resolutionReason);
      expect(calleeEdge.targetSymbol).toEqual(relEdge.targetSymbol);
      expect(calleeEdge.sourceSymbol).toEqual(relEdge.sourceSymbol);
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repoA.id, fx.repoB.id]);
    }
  });

  it('serves older COMPLETED currentGeneration while a newer generation is RUNNING', async () => {
    if (!dbAvailable) return;
    const fx = await seedRichGraphFixture();
    await prisma.repositoryIndex.update({
      where: { id: fx.indexA.id },
      data: { generationCounter: 3 },
    });
    await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: fx.indexA.id,
        generation: 3,
        inventoryId: fx.invA.id,
        revisionId: fx.revA.id,
        status: 'RUNNING',
        claimToken: 'active-gen3',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.repositorySymbol.create({
      data: {
        indexId: fx.indexA.id,
        generation: 3,
        symbolId: fx.symEntry,
        filePath: 'src/gen3.ts',
        name: 'gen3OnlySymbol',
        kind: 'FUNCTION',
        overloadIndex: 0,
        parametersJson: [],
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 10,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      },
    });

    const app = buildApp({ logger, prisma });
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/repositories/${fx.repoA.id}/revisions/${fx.revA.id}/symbols`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().index.generation).toBe(2);
      const names = res.json().items.map((i: { name: string }) => i.name);
      expect(names).not.toContain('gen3OnlySymbol');
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repoA.id, fx.repoB.id]);
    }
  });
});
