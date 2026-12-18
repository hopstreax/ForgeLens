import type {
  GraphCallTraversalQuery,
  GraphIndexSummary,
  GraphModuleDependenciesQuery,
  GraphRelationshipsQuery,
  GraphSymbolEdgeItem,
  GraphSymbolsQuery,
  GraphSymbolSummary,
  SemanticResolutionReason,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { AppError } from '../../errors.js';

type RepositorySymbolRow = Awaited<
  ReturnType<PrismaClient['repositorySymbol']['findMany']>
>[number];
type RepositorySymbolEdgeRow = Awaited<
  ReturnType<PrismaClient['repositorySymbolEdge']['findMany']>
>[number];
type RepositorySymbolWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositorySymbol']['findMany']>[0]>['where']
>;
type RepositoryModuleEdgeWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositoryModuleEdge']['findMany']>[0]>['where']
>;
type RepositorySymbolEdgeWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositorySymbolEdge']['findMany']>[0]>['where']
>;

interface CompletedIndexContext {
  indexId: string;
  generation: number;
  summary: GraphIndexSummary;
}

function toSymbolSummary(row: RepositorySymbolRow): GraphSymbolSummary {
  return {
    symbolId: row.symbolId,
    filePath: row.filePath,
    name: row.name,
    fullyQualifiedName: row.fullyQualifiedName,
    kind: row.kind,
    visibility: row.visibility,
    isExported: row.isExported,
    isDefaultExport: row.isDefaultExport,
    parentSymbolId: row.parentSymbolId,
    overloadIndex: row.overloadIndex,
    signature: row.signature,
    returnType: row.returnType,
    startLine: row.startLine,
    startColumn: row.startColumn,
    endLine: row.endLine,
    endColumn: row.endColumn,
    language: row.language,
    syntaxSource: row.syntaxSource,
    semanticSource: row.semanticSource,
  };
}

async function resolveCompletedIndexContext(
  prisma: PrismaClient,
  input: { repositoryId: string; revisionId: string; analyzerVersion: string },
): Promise<CompletedIndexContext> {
  const revision = await prisma.repositoryRevision.findUnique({
    where: { id: input.revisionId },
    select: { id: true, repositoryId: true },
  });
  if (!revision || revision.repositoryId !== input.repositoryId) {
    throw new AppError(
      404,
      'REVISION_NOT_FOUND',
      `Revision ${input.revisionId} was not found for repository ${input.repositoryId}`,
    );
  }

  const index = await prisma.repositoryIndex.findUnique({
    where: {
      revisionId_analyzerVersion: {
        revisionId: input.revisionId,
        analyzerVersion: input.analyzerVersion,
      },
    },
  });
  if (!index) {
    throw new AppError(
      404,
      'INDEX_NOT_FOUND',
      `No index found for revision ${input.revisionId} and analyzerVersion ${input.analyzerVersion}`,
    );
  }

  let completedGeneration =
    index.currentGeneration !== null
      ? await prisma.repositoryIndexGeneration.findUnique({
          where: {
            indexId_generation: {
              indexId: index.id,
              generation: index.currentGeneration,
            },
          },
        })
      : null;

  if (
    !completedGeneration ||
    completedGeneration.status !== 'COMPLETED' ||
    completedGeneration.retentionStatus !== 'RETAINED'
  ) {
    completedGeneration = await prisma.repositoryIndexGeneration.findFirst({
      where: {
        indexId: index.id,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
      },
      orderBy: { generation: 'desc' },
    });
  }

  if (!completedGeneration) {
    const latestGeneration = await prisma.repositoryIndexGeneration.findFirst({
      where: { indexId: index.id },
      orderBy: { generation: 'desc' },
    });
    if (!latestGeneration) {
      throw new AppError(
        404,
        'INDEX_NOT_FOUND',
        `No index generation found for revision ${input.revisionId} and analyzerVersion ${input.analyzerVersion}`,
      );
    }
    throw new AppError(
      409,
      'INDEX_NOT_COMPLETED',
      `Index ${index.id} for revision ${input.revisionId} is in status ${latestGeneration.status}, not COMPLETED`,
    );
  }

  return {
    indexId: index.id,
    generation: completedGeneration.generation,
    summary: {
      indexId: index.id,
      revisionId: index.revisionId,
      repositoryId: revision.repositoryId,
      generation: completedGeneration.generation,
      analyzerVersion: index.analyzerVersion,
      effectiveVersionHash: completedGeneration.effectiveVersionHash,
      structuralVersionHash: completedGeneration.structuralVersionHash,
      semanticVersionHash: completedGeneration.semanticVersionHash,
      semanticStatus: completedGeneration.semanticStatus,
      semanticFailureReason: completedGeneration.semanticFailureReason,
      eligibleFileCount: completedGeneration.eligibleFileCount,
      indexedFileCount: completedGeneration.indexedFileCount,
      symbolCount: completedGeneration.symbolCount,
      edgeCount: completedGeneration.edgeCount,
      symbolEdgeCount: completedGeneration.symbolEdgeCount,
      semanticProjectCount: completedGeneration.semanticProjectCount,
      semanticFailedProjectCount: completedGeneration.semanticFailedProjectCount,
      completedAt: completedGeneration.completedAt
        ? completedGeneration.completedAt.toISOString()
        : null,
    },
  };
}

async function loadSymbolSummariesMap(
  prisma: PrismaClient,
  indexId: string,
  generation: number,
  symbolIds: readonly (string | null | undefined)[],
): Promise<Map<string, GraphSymbolSummary>> {
  const uniqueIds = [...new Set(symbolIds.filter((id): id is string => typeof id === 'string'))];
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const rows = await prisma.repositorySymbol.findMany({
    where: {
      indexId,
      generation,
      symbolId: { in: uniqueIds },
    },
  });

  const map = new Map<string, GraphSymbolSummary>();
  for (const row of rows) {
    map.set(row.symbolId, toSymbolSummary(row));
  }
  return map;
}

async function hydrateSymbolEdges(
  prisma: PrismaClient,
  indexId: string,
  generation: number,
  edges: readonly RepositorySymbolEdgeRow[],
): Promise<GraphSymbolEdgeItem[]> {
  if (edges.length === 0) {
    return [];
  }
  const symbolIds: Array<string | null> = [];
  for (const e of edges) {
    symbolIds.push(e.sourceSymbolId, e.targetSymbolId);
  }
  const symbolMap = await loadSymbolSummariesMap(prisma, indexId, generation, symbolIds);

  return edges.map((e) => ({
    edgeId: e.edgeId,
    edgeKind: e.edgeKind,
    sourceFilePath: e.sourceFilePath,
    sourceSymbolId: e.sourceSymbolId,
    sourceSymbol: e.sourceSymbolId ? (symbolMap.get(e.sourceSymbolId) ?? null) : null,
    targetFilePath: e.targetFilePath,
    targetSymbolId: e.targetSymbolId,
    targetSymbol: e.targetSymbolId ? (symbolMap.get(e.targetSymbolId) ?? null) : null,
    externalPackage: e.externalPackage,
    isExternal: e.resolutionStatus === 'RESOLVED_EXTERNAL',
    rawName: e.rawName,
    resolutionStatus: e.resolutionStatus,
    resolutionReason: (e.resolutionReason as SemanticResolutionReason | null) ?? null,
    startLine: e.startLine,
    startColumn: e.startColumn,
    endLine: e.endLine,
    endColumn: e.endColumn,
    semanticSource: e.semanticSource,
  }));
}

export async function getGraphIndexSummary(
  prisma: PrismaClient,
  input: { repositoryId: string; revisionId: string; analyzerVersion: string },
) {
  const ctx = await resolveCompletedIndexContext(prisma, input);
  const semanticProjects = await prisma.repositorySemanticProject.findMany({
    where: { indexId: ctx.indexId, generation: ctx.generation },
    orderBy: { projectKey: 'asc' },
  });

  return {
    index: ctx.summary,
    semanticProjects: semanticProjects.map((p) => ({
      projectKey: p.projectKey,
      configPath: p.configPath,
      semanticVersionHash: p.semanticVersionHash,
      status: p.status,
      failureReason: p.failureReason,
      fileCount: p.fileCount,
      edgeCount: p.edgeCount,
      diagnosticCount: p.diagnosticCount,
      durationMs: p.durationMs,
    })),
  };
}

export async function listGraphSymbols(
  prisma: PrismaClient,
  input: { repositoryId: string; revisionId: string; query: GraphSymbolsQuery },
) {
  const ctx = await resolveCompletedIndexContext(prisma, {
    repositoryId: input.repositoryId,
    revisionId: input.revisionId,
    analyzerVersion: input.query.analyzerVersion,
  });

  const where: RepositorySymbolWhereInput = {
    indexId: ctx.indexId,
    generation: ctx.generation,
    ...(input.query.filePath ? { filePath: input.query.filePath } : {}),
    ...(input.query.kind ? { kind: input.query.kind } : {}),
    ...(input.query.isExported !== undefined ? { isExported: input.query.isExported } : {}),
    ...(input.query.semanticSource === 'TS_COMPILER_API'
      ? { semanticSource: 'TS_COMPILER_API' }
      : input.query.semanticSource === 'NONE'
        ? { semanticSource: null }
        : {}),
    ...(input.query.name
      ? {
          OR: [
            { name: { contains: input.query.name, mode: 'insensitive' } },
            { fullyQualifiedName: { contains: input.query.name, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.repositorySymbol.findMany({
      where,
      orderBy: [
        { filePath: 'asc' },
        { startLine: 'asc' },
        { startColumn: 'asc' },
        { symbolId: 'asc' },
      ],
      take: input.query.limit,
      skip: input.query.offset,
    }),
    prisma.repositorySymbol.count({ where }),
  ]);

  return {
    index: ctx.summary,
    items: rows.map(toSymbolSummary),
    total,
    limit: input.query.limit,
    offset: input.query.offset,
  };
}

export async function getGraphSymbolDetail(
  prisma: PrismaClient,
  input: { repositoryId: string; revisionId: string; symbolId: string; analyzerVersion: string },
) {
  const ctx = await resolveCompletedIndexContext(prisma, {
    repositoryId: input.repositoryId,
    revisionId: input.revisionId,
    analyzerVersion: input.analyzerVersion,
  });

  const symbol = await prisma.repositorySymbol.findUnique({
    where: {
      indexId_generation_symbolId: {
        indexId: ctx.indexId,
        generation: ctx.generation,
        symbolId: input.symbolId,
      },
    },
  });
  if (!symbol) {
    throw new AppError(
      404,
      'SYMBOL_NOT_FOUND',
      `Symbol ${input.symbolId} was not found in completed index ${ctx.indexId}`,
    );
  }

  return {
    index: ctx.summary,
    symbol: toSymbolSummary(symbol),
  };
}

export async function traverseCallGraph(
  prisma: PrismaClient,
  input: {
    repositoryId: string;
    revisionId: string;
    symbolId: string;
    direction: 'callers' | 'callees';
    query: GraphCallTraversalQuery;
  },
) {
  const ctx = await resolveCompletedIndexContext(prisma, {
    repositoryId: input.repositoryId,
    revisionId: input.revisionId,
    analyzerVersion: input.query.analyzerVersion,
  });

  const rootRow = await prisma.repositorySymbol.findUnique({
    where: {
      indexId_generation_symbolId: {
        indexId: ctx.indexId,
        generation: ctx.generation,
        symbolId: input.symbolId,
      },
    },
  });
  if (!rootRow) {
    throw new AppError(
      404,
      'SYMBOL_NOT_FOUND',
      `Symbol ${input.symbolId} was not found in completed index ${ctx.indexId}`,
    );
  }

  const visitedSymbols = new Set<string>([input.symbolId]);
  const visitedEdgeIds = new Set<string>();
  let frontier: string[] = [input.symbolId];
  const collected: Array<{ edge: RepositorySymbolEdgeRow; depth: number }> = [];
  let truncated = false;

  for (let depth = 1; depth <= input.query.depth; depth += 1) {
    if (frontier.length === 0 || collected.length >= input.query.limit) {
      break;
    }

    const remaining = input.query.limit - collected.length;
    const edges = await prisma.repositorySymbolEdge.findMany({
      where: {
        indexId: ctx.indexId,
        generation: ctx.generation,
        edgeKind: 'CALLS',
        ...(input.query.resolutionStatus ? { resolutionStatus: input.query.resolutionStatus } : {}),
        ...(input.direction === 'callers'
          ? { targetSymbolId: { in: frontier } }
          : { sourceSymbolId: { in: frontier } }),
      },
      orderBy: [
        { sourceFilePath: 'asc' },
        { startLine: 'asc' },
        { startColumn: 'asc' },
        { edgeId: 'asc' },
      ],
      take: remaining + 1,
    });

    const nextFrontierSet = new Set<string>();
    for (const edge of edges) {
      if (visitedEdgeIds.has(edge.edgeId)) {
        continue;
      }
      if (collected.length >= input.query.limit) {
        truncated = true;
        break;
      }
      visitedEdgeIds.add(edge.edgeId);
      collected.push({ edge, depth });

      const nextSym =
        edge.resolutionStatus === 'RESOLVED_INTERNAL'
          ? input.direction === 'callers'
            ? edge.sourceSymbolId
            : edge.targetSymbolId
          : null;
      if (nextSym && !visitedSymbols.has(nextSym)) {
        visitedSymbols.add(nextSym);
        nextFrontierSet.add(nextSym);
      }
    }

    frontier = [...nextFrontierSet].sort();

    // If the global limit was filled exactly at an intermediate depth, probe whether any
    // unvisited eligible edge exists at the next hop before reporting truncated=false.
    if (
      !truncated &&
      collected.length >= input.query.limit &&
      depth < input.query.depth &&
      frontier.length > 0
    ) {
      const nextProbe = await prisma.repositorySymbolEdge.findFirst({
        where: {
          indexId: ctx.indexId,
          generation: ctx.generation,
          edgeKind: 'CALLS',
          edgeId: { notIn: [...visitedEdgeIds] },
          ...(input.query.resolutionStatus
            ? { resolutionStatus: input.query.resolutionStatus }
            : {}),
          ...(input.direction === 'callers'
            ? { targetSymbolId: { in: frontier } }
            : { sourceSymbolId: { in: frontier } }),
        },
        select: { edgeId: true },
      });
      if (nextProbe) {
        truncated = true;
      }
      break;
    }
  }

  const hydrated = await hydrateSymbolEdges(
    prisma,
    ctx.indexId,
    ctx.generation,
    collected.map((c) => c.edge),
  );

  return {
    index: ctx.summary,
    rootSymbol: toSymbolSummary(rootRow),
    direction: input.direction,
    maxDepth: input.query.depth,
    truncated,
    items: hydrated.map((edge, idx) => ({
      ...edge,
      depth: collected[idx]!.depth,
    })),
  };
}

export async function listModuleDependencies(
  prisma: PrismaClient,
  input: {
    repositoryId: string;
    revisionId: string;
    query: GraphModuleDependenciesQuery;
  },
) {
  const ctx = await resolveCompletedIndexContext(prisma, {
    repositoryId: input.repositoryId,
    revisionId: input.revisionId,
    analyzerVersion: input.query.analyzerVersion,
  });

  const modulePathFilter: RepositoryModuleEdgeWhereInput = input.query.filePath
    ? input.query.direction === 'outgoing'
      ? { sourcePath: input.query.filePath }
      : input.query.direction === 'incoming'
        ? { resolvedTargetPath: input.query.filePath }
        : {
            OR: [
              { sourcePath: input.query.filePath },
              { resolvedTargetPath: input.query.filePath },
            ],
          }
    : {};

  const moduleWhere: RepositoryModuleEdgeWhereInput = {
    indexId: ctx.indexId,
    generation: ctx.generation,
    ...modulePathFilter,
    ...(input.query.resolutionStatus ? { resolutionStatus: input.query.resolutionStatus } : {}),
  };

  const bindingPathFilter: RepositorySymbolEdgeWhereInput = input.query.filePath
    ? input.query.direction === 'outgoing'
      ? { sourceFilePath: input.query.filePath }
      : input.query.direction === 'incoming'
        ? { targetFilePath: input.query.filePath }
        : {
            OR: [
              { sourceFilePath: input.query.filePath },
              { targetFilePath: input.query.filePath },
            ],
          }
    : {};

  const bindingWhere: RepositorySymbolEdgeWhereInput = {
    indexId: ctx.indexId,
    generation: ctx.generation,
    edgeKind: { in: ['IMPORTS_SYMBOL', 'RE_EXPORTS_SYMBOL'] },
    ...bindingPathFilter,
  };

  const bindingLimit = input.query.bindingLimit ?? input.query.limit;
  const bindingOffset = input.query.bindingOffset ?? input.query.offset;

  const [moduleEdges, moduleEdgesTotal, rawBindings, symbolBindingsTotal] = await Promise.all([
    prisma.repositoryModuleEdge.findMany({
      where: moduleWhere,
      orderBy: [{ sourcePath: 'asc' }, { startLine: 'asc' }, { startColumn: 'asc' }, { id: 'asc' }],
      take: input.query.limit,
      skip: input.query.offset,
    }),
    prisma.repositoryModuleEdge.count({ where: moduleWhere }),
    prisma.repositorySymbolEdge.findMany({
      where: bindingWhere,
      orderBy: [
        { sourceFilePath: 'asc' },
        { startLine: 'asc' },
        { startColumn: 'asc' },
        { edgeId: 'asc' },
      ],
      take: bindingLimit,
      skip: bindingOffset,
    }),
    prisma.repositorySymbolEdge.count({ where: bindingWhere }),
  ]);

  const symbolBindings = await hydrateSymbolEdges(prisma, ctx.indexId, ctx.generation, rawBindings);

  return {
    index: ctx.summary,
    moduleEdges: moduleEdges.map((m) => ({
      id: m.id,
      edgeKind: m.edgeKind,
      sourcePath: m.sourcePath,
      rawSpecifier: m.rawSpecifier,
      importedNames: m.importedNames,
      resolutionStatus: m.resolutionStatus,
      resolvedTargetPath: m.resolvedTargetPath,
      startLine: m.startLine,
      startColumn: m.startColumn,
      endLine: m.endLine,
      endColumn: m.endColumn,
      syntaxSource: m.syntaxSource,
      semanticSource: m.semanticSource,
    })),
    moduleEdgesTotal,
    moduleEdgesPagination: {
      total: moduleEdgesTotal,
      limit: input.query.limit,
      offset: input.query.offset,
      hasMore: input.query.offset + moduleEdges.length < moduleEdgesTotal,
    },
    symbolBindings,
    symbolBindingsTotal,
    symbolBindingsPagination: {
      total: symbolBindingsTotal,
      limit: bindingLimit,
      offset: bindingOffset,
      hasMore: bindingOffset + symbolBindings.length < symbolBindingsTotal,
    },
    limit: input.query.limit,
    offset: input.query.offset,
  };
}

export async function listGraphRelationships(
  prisma: PrismaClient,
  input: {
    repositoryId: string;
    revisionId: string;
    query: GraphRelationshipsQuery;
  },
) {
  const ctx = await resolveCompletedIndexContext(prisma, {
    repositoryId: input.repositoryId,
    revisionId: input.revisionId,
    analyzerVersion: input.query.analyzerVersion,
  });

  if (input.query.symbolId) {
    const exists = await prisma.repositorySymbol.findUnique({
      where: {
        indexId_generation_symbolId: {
          indexId: ctx.indexId,
          generation: ctx.generation,
          symbolId: input.query.symbolId,
        },
      },
      select: { id: true },
    });
    if (!exists) {
      throw new AppError(
        404,
        'SYMBOL_NOT_FOUND',
        `Symbol ${input.query.symbolId} was not found in completed index ${ctx.indexId}`,
      );
    }
  }

  const symbolFilter: RepositorySymbolEdgeWhereInput = input.query.symbolId
    ? input.query.direction === 'outgoing'
      ? { sourceSymbolId: input.query.symbolId }
      : input.query.direction === 'incoming'
        ? { targetSymbolId: input.query.symbolId }
        : {
            OR: [
              { sourceSymbolId: input.query.symbolId },
              { targetSymbolId: input.query.symbolId },
            ],
          }
    : {};

  const fileFilter: RepositorySymbolEdgeWhereInput = input.query.filePath
    ? input.query.direction === 'outgoing'
      ? { sourceFilePath: input.query.filePath }
      : input.query.direction === 'incoming'
        ? { targetFilePath: input.query.filePath }
        : {
            OR: [
              { sourceFilePath: input.query.filePath },
              { targetFilePath: input.query.filePath },
            ],
          }
    : {};

  const andFilters: RepositorySymbolEdgeWhereInput[] = [];
  if (input.query.symbolId) {
    andFilters.push(symbolFilter);
  }
  if (input.query.filePath) {
    andFilters.push(fileFilter);
  }

  const where: RepositorySymbolEdgeWhereInput = {
    indexId: ctx.indexId,
    generation: ctx.generation,
    ...(andFilters.length > 0 ? { AND: andFilters } : {}),
    ...(input.query.edgeKind ? { edgeKind: input.query.edgeKind } : {}),
    ...(input.query.resolutionStatus ? { resolutionStatus: input.query.resolutionStatus } : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.repositorySymbolEdge.findMany({
      where,
      orderBy: [
        { sourceFilePath: 'asc' },
        { startLine: 'asc' },
        { startColumn: 'asc' },
        { edgeId: 'asc' },
      ],
      take: input.query.limit,
      skip: input.query.offset,
    }),
    prisma.repositorySymbolEdge.count({ where }),
  ]);

  const items = await hydrateSymbolEdges(prisma, ctx.indexId, ctx.generation, rows);

  return {
    index: ctx.summary,
    items,
    total,
    limit: input.query.limit,
    offset: input.query.offset,
  };
}
