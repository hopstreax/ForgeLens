import { z } from 'zod';
import {
  DEFAULT_ANALYZER_VERSION,
  ModuleEdgeKindSchema,
  ModuleResolutionStatusSchema,
  SemanticEnrichmentStatusSchema,
  SemanticResolutionReasonSchema,
  SemanticResolutionStatusSchema,
  SemanticSourceSchema,
  SemVerSchema,
  Sha256HexSchema,
  SupportedSourceLanguageSchema,
  SymbolEdgeKindSchema,
  SymbolIdSchema,
  SymbolKindSchema,
  SymbolVisibilitySchema,
  SyntaxSourceSchema,
} from './indexing.js';

export const GRAPH_CONTRACT_VERSION = 'v1' as const;

export const MAX_GRAPH_PAGE_LIMIT = 100 as const;
export const DEFAULT_GRAPH_PAGE_LIMIT = 50 as const;
export const MAX_CALL_TRAVERSAL_DEPTH = 3 as const;

export const SafeRepoPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((val) => !val.includes('\0'), 'Path must not contain null bytes')
  .refine((val) => !val.includes('\\'), 'Path must use POSIX forward slashes')
  .refine((val) => !val.startsWith('/'), 'Path must be repository-relative')
  .refine((val) => !/^[a-zA-Z]:/.test(val), 'Path must not contain a Windows drive prefix')
  .refine((val) => !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val), 'Path must not be a URL')
  .refine(
    (val) => !val.split('/').some((seg) => seg === '..' || seg === '.' || seg === ''),
    'Path must not contain empty or traversal segments',
  );

export const GraphDirectionSchema = z.enum(['outgoing', 'incoming', 'both']);
export type GraphDirection = z.infer<typeof GraphDirectionSchema>;

export const GraphIndexQuerySchema = z.object({
  analyzerVersion: SemVerSchema.default(DEFAULT_ANALYZER_VERSION),
});

export const GraphSymbolsQuerySchema = z.object({
  analyzerVersion: SemVerSchema.default(DEFAULT_ANALYZER_VERSION),
  filePath: SafeRepoPathSchema.optional(),
  name: z.string().min(1).max(256).optional(),
  kind: SymbolKindSchema.optional(),
  isExported: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  semanticSource: z.enum(['TS_COMPILER_API', 'NONE']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_GRAPH_PAGE_LIMIT).default(DEFAULT_GRAPH_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});
export type GraphSymbolsQuery = z.infer<typeof GraphSymbolsQuerySchema>;

export const GraphCallTraversalQuerySchema = z.object({
  analyzerVersion: SemVerSchema.default(DEFAULT_ANALYZER_VERSION),
  depth: z.coerce.number().int().min(1).max(MAX_CALL_TRAVERSAL_DEPTH).default(1),
  resolutionStatus: SemanticResolutionStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_GRAPH_PAGE_LIMIT).default(DEFAULT_GRAPH_PAGE_LIMIT),
});
export type GraphCallTraversalQuery = z.infer<typeof GraphCallTraversalQuerySchema>;

export const GraphModuleDependenciesQuerySchema = z.object({
  analyzerVersion: SemVerSchema.default(DEFAULT_ANALYZER_VERSION),
  filePath: SafeRepoPathSchema.optional(),
  direction: GraphDirectionSchema.default('both'),
  resolutionStatus: ModuleResolutionStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_GRAPH_PAGE_LIMIT).default(DEFAULT_GRAPH_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
  bindingLimit: z.coerce.number().int().min(1).max(MAX_GRAPH_PAGE_LIMIT).optional(),
  bindingOffset: z.coerce.number().int().min(0).optional(),
});
export type GraphModuleDependenciesQuery = z.infer<typeof GraphModuleDependenciesQuerySchema>;

export const GraphRelationshipsQuerySchema = z.object({
  analyzerVersion: SemVerSchema.default(DEFAULT_ANALYZER_VERSION),
  symbolId: SymbolIdSchema.optional(),
  filePath: SafeRepoPathSchema.optional(),
  direction: GraphDirectionSchema.default('both'),
  edgeKind: SymbolEdgeKindSchema.optional(),
  resolutionStatus: SemanticResolutionStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_GRAPH_PAGE_LIMIT).default(DEFAULT_GRAPH_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});
export type GraphRelationshipsQuery = z.infer<typeof GraphRelationshipsQuerySchema>;

export const GraphIndexSummarySchema = z.object({
  indexId: z.string().uuid(),
  revisionId: z.string().uuid(),
  repositoryId: z.string().uuid(),
  generation: z.number().int().positive(),
  analyzerVersion: SemVerSchema,
  effectiveVersionHash: Sha256HexSchema.nullable(),
  structuralVersionHash: Sha256HexSchema.nullable(),
  semanticVersionHash: Sha256HexSchema.nullable(),
  semanticStatus: SemanticEnrichmentStatusSchema.nullable(),
  semanticFailureReason: z.string().nullable(),
  eligibleFileCount: z.number().int().nonnegative(),
  indexedFileCount: z.number().int().nonnegative(),
  symbolCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  symbolEdgeCount: z.number().int().nonnegative(),
  semanticProjectCount: z.number().int().nonnegative(),
  semanticFailedProjectCount: z.number().int().nonnegative(),
  completedAt: z.string().datetime().nullable(),
});
export type GraphIndexSummary = z.infer<typeof GraphIndexSummarySchema>;

export const GraphSemanticProjectItemSchema = z.object({
  projectKey: z.string(),
  configPath: z.string().nullable(),
  semanticVersionHash: Sha256HexSchema,
  status: SemanticEnrichmentStatusSchema,
  failureReason: z.string().nullable(),
  fileCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  diagnosticCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});

export const GraphIndexResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  semanticProjects: z.array(GraphSemanticProjectItemSchema),
});

export const GraphSymbolSummarySchema = z.object({
  symbolId: SymbolIdSchema,
  filePath: z.string(),
  name: z.string(),
  fullyQualifiedName: z.string().nullable(),
  kind: SymbolKindSchema,
  visibility: SymbolVisibilitySchema.nullable(),
  isExported: z.boolean(),
  isDefaultExport: z.boolean(),
  parentSymbolId: SymbolIdSchema.nullable(),
  overloadIndex: z.number().int().nonnegative(),
  signature: z.string().nullable(),
  returnType: z.string().nullable(),
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
  language: SupportedSourceLanguageSchema,
  syntaxSource: SyntaxSourceSchema,
  semanticSource: SemanticSourceSchema.nullable(),
});
export type GraphSymbolSummary = z.infer<typeof GraphSymbolSummarySchema>;

export const GraphSymbolsResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  items: z.array(GraphSymbolSummarySchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

export const GraphSymbolDetailResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  symbol: GraphSymbolSummarySchema,
});

export const GraphSymbolEdgeItemSchema = z.object({
  edgeId: Sha256HexSchema,
  edgeKind: SymbolEdgeKindSchema,
  sourceFilePath: z.string(),
  sourceSymbolId: SymbolIdSchema.nullable(),
  sourceSymbol: GraphSymbolSummarySchema.nullable(),
  targetFilePath: z.string().nullable(),
  targetSymbolId: SymbolIdSchema.nullable(),
  targetSymbol: GraphSymbolSummarySchema.nullable(),
  externalPackage: z.string().nullable(),
  isExternal: z.boolean(),
  rawName: z.string(),
  resolutionStatus: SemanticResolutionStatusSchema,
  resolutionReason: SemanticResolutionReasonSchema.nullable(),
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
  semanticSource: SemanticSourceSchema,
});
export type GraphSymbolEdgeItem = z.infer<typeof GraphSymbolEdgeItemSchema>;

export const GraphCallTraversalEdgeSchema = GraphSymbolEdgeItemSchema.extend({
  depth: z.number().int().positive(),
});

export const GraphCallTraversalResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  rootSymbol: GraphSymbolSummarySchema,
  direction: z.enum(['callers', 'callees']),
  maxDepth: z.number().int().positive(),
  truncated: z.boolean(),
  items: z.array(GraphCallTraversalEdgeSchema),
});

export const GraphModuleEdgeItemSchema = z.object({
  id: z.string().uuid(),
  edgeKind: ModuleEdgeKindSchema,
  sourcePath: z.string(),
  rawSpecifier: z.string().nullable(),
  importedNames: z.array(z.string()),
  resolutionStatus: ModuleResolutionStatusSchema,
  resolvedTargetPath: z.string().nullable(),
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
  syntaxSource: SyntaxSourceSchema,
  semanticSource: SemanticSourceSchema.nullable(),
});

export const GraphCollectionPaginationSchema = z.object({
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type GraphCollectionPagination = z.infer<typeof GraphCollectionPaginationSchema>;

export const GraphModuleDependenciesResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  moduleEdges: z.array(GraphModuleEdgeItemSchema),
  moduleEdgesTotal: z.number().int().nonnegative(),
  moduleEdgesPagination: GraphCollectionPaginationSchema,
  symbolBindings: z.array(GraphSymbolEdgeItemSchema),
  symbolBindingsTotal: z.number().int().nonnegative(),
  symbolBindingsPagination: GraphCollectionPaginationSchema,
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

export const GraphRelationshipsResponseSchema = z.object({
  contractVersion: z.literal(GRAPH_CONTRACT_VERSION),
  index: GraphIndexSummarySchema,
  items: z.array(GraphSymbolEdgeItemSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});
