import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CommitShaSchema } from './repository.js';

export const INDEXING_CONTRACT_VERSION = 'v1' as const;
export const SEMANTIC_CONTRACT_VERSION = 'v2' as const;
export const REPOSITORY_INDEXING_QUEUE = 'repository-indexing' as const;
export const OUTBOX_EVENT_INDEXING_REQUESTED = 'repository.indexing.requested.v1' as const;
export const DEFAULT_ANALYZER_VERSION = '0.1.0' as const;
export const DEFAULT_SEMANTIC_ADAPTER_VERSION = '0.1.0' as const;
export const DEFAULT_SEMANTIC_NORMALIZATION_VERSION = '1.0.0' as const;

export const SemVerSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'Version must follow MAJOR.MINOR.PATCH semantic versioning');
export type SemVer = z.infer<typeof SemVerSchema>;

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Value must be a 64-character lowercase hexadecimal SHA-256 digest');

export const SymbolIdSchema = Sha256HexSchema;
export type SymbolId = z.infer<typeof SymbolIdSchema>;

export const GitObjectShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40,64}$/, 'Object SHA must be a 40-to-64 character lowercase hex digest');
export type GitObjectSha = z.infer<typeof GitObjectShaSchema>;

export const SyntaxSourceSchema = z.enum(['TREE_SITTER']);
export type SyntaxSource = z.infer<typeof SyntaxSourceSchema>;

export const SemanticSourceSchema = z.enum(['TS_COMPILER_API']);
export type SemanticSource = z.infer<typeof SemanticSourceSchema>;

export const SemanticEnrichmentStatusSchema = z.enum(['FULL', 'DEGRADED', 'SKIPPED']);
export type SemanticEnrichmentStatus = z.infer<typeof SemanticEnrichmentStatusSchema>;

export const SupportedSourceLanguageSchema = z.enum(['typescript', 'tsx', 'javascript', 'jsx']);
export type SupportedSourceLanguage = z.infer<typeof SupportedSourceLanguageSchema>;

export const SymbolKindSchema = z.enum([
  'FUNCTION',
  'CLASS',
  'METHOD',
  'INTERFACE',
  'TYPE_ALIAS',
  'ENUM',
  'ENUM_MEMBER',
  'VARIABLE',
  'CONSTANT',
  'NAMESPACE',
  'PROPERTY',
]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const SymbolVisibilitySchema = z.enum(['PUBLIC', 'PROTECTED', 'PRIVATE', 'INTERNAL']);
export type SymbolVisibility = z.infer<typeof SymbolVisibilitySchema>;

export const SymbolParameterSchema = z.object({
  name: z.string().min(1),
  typeText: z.string().min(1).nullable(),
  optional: z.boolean(),
  rest: z.boolean(),
});
export type SymbolParameter = z.infer<typeof SymbolParameterSchema>;

export const AnalyzerVersionComponentsSchema = z.object({
  contractVersion: z.literal(INDEXING_CONTRACT_VERSION),
  analyzerVersion: SemVerSchema,
  normalizationVersion: SemVerSchema,
  treeSitterVersion: z.string().min(1),
  tsGrammarVersion: z.string().min(1),
  jsGrammarVersion: z.string().min(1),
  typescriptVersion: z.string().min(1).nullable(),
});
export type AnalyzerVersionComponents = z.infer<typeof AnalyzerVersionComponentsSchema>;

export const AnalyzerVersionInfoSchema = AnalyzerVersionComponentsSchema.extend({
  effectiveVersionHash: Sha256HexSchema,
});
export type AnalyzerVersionInfo = z.infer<typeof AnalyzerVersionInfoSchema>;

export interface CanonicalSymbolIdentityInput {
  filePath: string;
  scopePath: readonly string[];
  kind: SymbolKind;
  name: string | null;
  overloadIndex: number;
}

export function serializeCanonicalSymbolIdentity(input: CanonicalSymbolIdentityInput): string {
  const normalizedPath = input.filePath.replaceAll('\\', '/').replace(/^\/+/, '');
  const canonicalName = input.name && input.name.length > 0 ? input.name : '<anonymous>';
  return JSON.stringify([
    INDEXING_CONTRACT_VERSION,
    normalizedPath,
    input.scopePath,
    input.kind,
    canonicalName,
    input.overloadIndex,
  ]);
}

/**
 * Computes the canonical 64-char SHA-256 symbolId independently of line numbers so
 * inserting unrelated lines above a declaration preserves identity while lexical scope
 * paths and overloadIndex prevent collisions across nested, anonymous, or overloaded items.
 */
export function computeCanonicalSymbolId(input: CanonicalSymbolIdentityInput): SymbolId {
  const serialized = serializeCanonicalSymbolIdentity(input);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

/**
 * Computes a deterministic SHA-256 fingerprint across all output-affecting analyzer
 * component versions so incompatible index records cannot be silently reused.
 */
export function computeEffectiveVersionHash(components: AnalyzerVersionComponents): string {
  const serialized = JSON.stringify([
    components.contractVersion,
    components.analyzerVersion,
    components.normalizationVersion,
    components.treeSitterVersion,
    components.tsGrammarVersion,
    components.jsGrammarVersion,
    components.typescriptVersion,
  ]);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export interface CombinedEffectiveVersionInput {
  contractVersion: typeof INDEXING_CONTRACT_VERSION;
  structuralVersionHash: string;
  semanticVersionHash: string;
  enableCompilerEnrichment: boolean;
}

/**
 * Computes the combined effective version hash across structural analyzer identity,
 * semantic compiler adapter identity, and enrichment enablement so incompatible
 * index or semantic results cannot be silently reused.
 */
export function computeCombinedEffectiveVersionHash(input: CombinedEffectiveVersionInput): string {
  const serialized = JSON.stringify([
    input.contractVersion,
    input.structuralVersionHash,
    input.semanticVersionHash,
    input.enableCompilerEnrichment,
  ]);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export const ExtractedSymbolSchema = z
  .object({
    symbolId: SymbolIdSchema,
    revisionId: z.string().uuid(),
    filePath: z.string().min(1),
    name: z.string().min(1),
    fullyQualifiedName: z.string().min(1).nullable(),
    kind: SymbolKindSchema,
    visibility: SymbolVisibilitySchema.nullable(),
    isExported: z.boolean(),
    isDefaultExport: z.boolean(),
    parentSymbolId: SymbolIdSchema.nullable(),
    overloadIndex: z.number().int().nonnegative(),
    signature: z.string().min(1).nullable(),
    parameters: z.array(SymbolParameterSchema),
    returnType: z.string().min(1).nullable(),
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
    language: SupportedSourceLanguageSchema,
    syntaxSource: SyntaxSourceSchema,
    semanticSource: SemanticSourceSchema.nullable(),
    analyzerVersion: SemVerSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.endLine < val.startLine ||
      (val.endLine === val.startLine && val.endColumn < val.startColumn)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Symbol end location must not precede start location',
        path: ['endLine'],
      });
    }
  });
export type ExtractedSymbol = z.infer<typeof ExtractedSymbolSchema>;

export const ModuleEdgeKindSchema = z.enum([
  'STATIC_IMPORT',
  'NAMED_IMPORT',
  'DEFAULT_IMPORT',
  'NAMESPACE_IMPORT',
  'RE_EXPORT',
  'EXPORT_DECLARATION',
  'DYNAMIC_IMPORT',
  'COMMONJS_REQUIRE',
]);
export type ModuleEdgeKind = z.infer<typeof ModuleEdgeKindSchema>;

export const ModuleResolutionStatusSchema = z.enum([
  'RESOLVED_INTERNAL',
  'EXTERNAL_PACKAGE',
  'UNRESOLVED',
  'DYNAMIC_EXPRESSION',
  'NOT_APPLICABLE',
]);
export type ModuleResolutionStatus = z.infer<typeof ModuleResolutionStatusSchema>;

export const ExtractedModuleEdgeSchema = z
  .object({
    revisionId: z.string().uuid(),
    edgeKind: ModuleEdgeKindSchema,
    sourcePath: z.string().min(1),
    rawSpecifier: z.string().min(1).nullable(),
    importedNames: z.array(z.string().min(1)),
    resolutionStatus: ModuleResolutionStatusSchema,
    resolvedTargetPath: z.string().min(1).nullable(),
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
    syntaxSource: SyntaxSourceSchema,
    semanticSource: SemanticSourceSchema.nullable(),
    analyzerVersion: SemVerSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.endLine < val.startLine ||
      (val.endLine === val.startLine && val.endColumn < val.startColumn)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Edge end location must not precede start location',
        path: ['endLine'],
      });
    }

    if (val.resolutionStatus === 'RESOLVED_INTERNAL' && val.resolvedTargetPath === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resolvedTargetPath is required when resolutionStatus is RESOLVED_INTERNAL',
        path: ['resolvedTargetPath'],
      });
    }

    if (val.resolutionStatus !== 'RESOLVED_INTERNAL' && val.resolvedTargetPath !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resolvedTargetPath must be null unless resolutionStatus is RESOLVED_INTERNAL',
        path: ['resolvedTargetPath'],
      });
    }
  });
export type ExtractedModuleEdge = z.infer<typeof ExtractedModuleEdgeSchema>;

export const ParseDiagnosticSeveritySchema = z.enum(['ERROR', 'WARNING', 'INFO']);
export type ParseDiagnosticSeverity = z.infer<typeof ParseDiagnosticSeveritySchema>;

export const ParseDiagnosticSourceSchema = z.enum(['TREE_SITTER', 'TS_COMPILER_API', 'READER']);
export type ParseDiagnosticSource = z.infer<typeof ParseDiagnosticSourceSchema>;

export const ParseDiagnosticSchema = z.object({
  filePath: z.string().min(1),
  severity: ParseDiagnosticSeveritySchema,
  code: z.string().min(1),
  message: z.string().min(1),
  startLine: z.number().int().positive().nullable(),
  startColumn: z.number().int().positive().nullable(),
  source: ParseDiagnosticSourceSchema,
});
export type ParseDiagnostic = z.infer<typeof ParseDiagnosticSchema>;

export const AnalyzeSourceFileSchema = z.object({
  path: z.string().min(1),
  objectSha: GitObjectShaSchema,
  language: SupportedSourceLanguageSchema,
  content: z.string(),
});
export type AnalyzeSourceFile = z.infer<typeof AnalyzeSourceFileSchema>;

export const AnalyzeConfigFileSchema = z.object({
  path: z.string().min(1),
  objectSha: GitObjectShaSchema,
  content: z.string(),
});
export type AnalyzeConfigFile = z.infer<typeof AnalyzeConfigFileSchema>;

export const AnalyzeResourceLimitsSchema = z.object({
  parseTimeoutMs: z.number().int().min(100).max(300000),
  compilerTimeoutMs: z.number().int().min(100).max(300000),
  maxFileBytes: z.number().int().min(1024).max(52428800),
  maxAstNodes: z.number().int().min(100).max(10000000),
  compilerMaxOldSpaceMb: z.number().int().min(64).max(4096),
});
export type AnalyzeResourceLimits = z.infer<typeof AnalyzeResourceLimitsSchema>;

export const AnalyzeSymbolsRequestSchema = z.object({
  contractVersion: z.literal(INDEXING_CONTRACT_VERSION),
  revisionId: z.string().uuid(),
  commitSha: CommitShaSchema,
  indexId: z.string().uuid(),
  generation: z.number().int().positive(),
  analyzerVersion: SemVerSchema,
  enableCompilerEnrichment: z.boolean(),
  files: z.array(AnalyzeSourceFileSchema).min(1),
  configFiles: z.array(AnalyzeConfigFileSchema),
  limits: AnalyzeResourceLimitsSchema,
});
export type AnalyzeSymbolsRequest = z.infer<typeof AnalyzeSymbolsRequestSchema>;

export const AnalyzeSymbolsResponseSchema = z
  .object({
    contractVersion: z.literal(INDEXING_CONTRACT_VERSION),
    revisionId: z.string().uuid(),
    commitSha: CommitShaSchema,
    indexId: z.string().uuid(),
    generation: z.number().int().positive(),
    versionInfo: AnalyzerVersionInfoSchema,
    semanticStatus: SemanticEnrichmentStatusSchema,
    semanticFailureReason: z.string().min(1).nullable(),
    indexedFileCount: z.number().int().nonnegative(),
    symbols: z.array(ExtractedSymbolSchema),
    moduleEdges: z.array(ExtractedModuleEdgeSchema),
    diagnostics: z.array(ParseDiagnosticSchema),
    durationMs: z.number().int().nonnegative(),
  })
  .superRefine((val, ctx) => {
    if (val.semanticStatus === 'DEGRADED' && val.semanticFailureReason === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'semanticFailureReason is required when semanticStatus is DEGRADED',
        path: ['semanticFailureReason'],
      });
    }
    if (val.semanticStatus === 'FULL') {
      if (val.semanticFailureReason !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'semanticFailureReason must be null when semanticStatus is FULL',
          path: ['semanticFailureReason'],
        });
      }
      if (val.versionInfo.typescriptVersion === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'versionInfo.typescriptVersion is required when semanticStatus is FULL',
          path: ['versionInfo', 'typescriptVersion'],
        });
      }
    }
    if (val.semanticStatus === 'SKIPPED' && val.semanticFailureReason !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'semanticFailureReason must be null when semanticStatus is SKIPPED',
        path: ['semanticFailureReason'],
      });
    }
  });
export type AnalyzeSymbolsResponse = z.infer<typeof AnalyzeSymbolsResponseSchema>;

export const OutboxIndexingRequestedPayloadSchema = z.object({
  schemaVersion: z.literal(INDEXING_CONTRACT_VERSION),
  indexId: z.string().uuid(),
  generationId: z.string().uuid(),
  inventoryId: z.string().uuid(),
  revisionId: z.string().uuid(),
  repositoryId: z.string().uuid(),
  commitSha: CommitShaSchema,
  analyzerVersion: SemVerSchema,
  generation: z.number().int().positive(),
});
export type OutboxIndexingRequestedPayload = z.infer<typeof OutboxIndexingRequestedPayloadSchema>;

export const RepositoryIndexingJobPayloadSchema = OutboxIndexingRequestedPayloadSchema.extend({
  outboxEventId: z.string().uuid(),
});
export type RepositoryIndexingJobPayload = z.infer<typeof RepositoryIndexingJobPayloadSchema>;

export const SemanticResolutionStatusSchema = z.enum([
  'RESOLVED_INTERNAL',
  'RESOLVED_EXTERNAL',
  'UNRESOLVED',
  'AMBIGUOUS',
  'DYNAMIC',
  'UNSUPPORTED',
]);
export type SemanticResolutionStatus = z.infer<typeof SemanticResolutionStatusSchema>;

export const SymbolEdgeKindSchema = z.enum([
  'IMPORTS_SYMBOL',
  'RE_EXPORTS_SYMBOL',
  'CALLS',
  'REFERENCES',
  'TYPE_REFERENCES',
  'EXTENDS',
  'IMPLEMENTS',
]);
export type SymbolEdgeKind = z.infer<typeof SymbolEdgeKindSchema>;

export interface SemanticStatusUnitResult {
  key: string;
  status: SemanticEnrichmentStatus;
  failureReason: string | null;
  truncated?: boolean;
}

export interface AggregatedSemanticStatus {
  semanticStatus: SemanticEnrichmentStatus;
  semanticFailureReason: string | null;
  projectCount: number;
  failedProjectCount: number;
}

const DEFAULT_MAX_FAILURE_REASON_LENGTH = 500;

/**
 * Deterministically reduces per-project or per-batch semantic statuses using
 * strict precedence `DEGRADED > FULL > SKIPPED`. Earlier DEGRADED results
 * are never overwritten by later FULL results, and truncated outputs always
 * resolve to DEGRADED.
 */
export function aggregateSemanticStatus(
  units: readonly SemanticStatusUnitResult[],
  options: { enabled: boolean; maxReasonLength?: number },
): AggregatedSemanticStatus {
  if (!options.enabled || units.length === 0) {
    return {
      semanticStatus: 'SKIPPED',
      semanticFailureReason: null,
      projectCount: options.enabled ? units.length : 0,
      failedProjectCount: 0,
    };
  }

  const maxLen = Math.max(32, options.maxReasonLength ?? DEFAULT_MAX_FAILURE_REASON_LENGTH);
  const sorted = [...units].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const degraded: Array<{ key: string; reason: string }> = [];
  let hasFull = false;

  for (const unit of sorted) {
    if (unit.truncated || unit.status === 'DEGRADED') {
      const trimmed = unit.failureReason?.trim();
      const reason =
        trimmed && trimmed.length > 0
          ? trimmed
          : unit.truncated
            ? 'SEMANTIC_OUTPUT_TRUNCATED'
            : 'SEMANTIC_ANALYSIS_DEGRADED';
      degraded.push({ key: unit.key, reason });
    } else if (unit.status === 'FULL') {
      hasFull = true;
    }
  }

  if (degraded.length > 0) {
    const first = degraded[0]!;
    const prefix = first.key.length > 0 ? `[${first.key}] ` : '';
    const suffix = degraded.length > 1 ? ` (+${degraded.length - 1} more degraded project(s))` : '';
    const summary = `${prefix}${first.reason}${suffix}`.slice(0, maxLen);
    return {
      semanticStatus: 'DEGRADED',
      semanticFailureReason: summary,
      projectCount: sorted.length,
      failedProjectCount: degraded.length,
    };
  }

  if (hasFull) {
    return {
      semanticStatus: 'FULL',
      semanticFailureReason: null,
      projectCount: sorted.length,
      failedProjectCount: 0,
    };
  }

  return {
    semanticStatus: 'SKIPPED',
    semanticFailureReason: null,
    projectCount: sorted.length,
    failedProjectCount: 0,
  };
}

export const SemanticVersionComponentsSchema = z.object({
  semanticContractVersion: z.literal(SEMANTIC_CONTRACT_VERSION),
  semanticAdapterVersion: SemVerSchema,
  semanticNormalizationVersion: SemVerSchema,
  typescriptVersion: z.string().min(1),
});
export type SemanticVersionComponents = z.infer<typeof SemanticVersionComponentsSchema>;

export const SemanticVersionInfoSchema = SemanticVersionComponentsSchema.extend({
  semanticVersionHash: Sha256HexSchema,
});
export type SemanticVersionInfo = z.infer<typeof SemanticVersionInfoSchema>;

export function computeSemanticVersionHash(components: SemanticVersionComponents): string {
  const serialized = JSON.stringify([
    components.semanticContractVersion,
    components.semanticAdapterVersion,
    components.semanticNormalizationVersion,
    components.typescriptVersion,
  ]);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export const SemanticResourceLimitsSchema = z.object({
  maxFilesPerProject: z.number().int().min(1).max(10_000),
  maxProjectBytes: z.number().int().min(1024).max(134_217_728),
  maxFileBytes: z.number().int().min(1024).max(52_428_800),
  projectTimeoutMs: z.number().int().min(100).max(300_000),
  maxOldSpaceMb: z.number().int().min(64).max(4096),
  maxStdoutBytes: z.number().int().min(1024).max(134_217_728),
  maxStderrBytes: z.number().int().min(1024).max(1_048_576),
  maxEdgesPerFile: z.number().int().min(1).max(100_000),
});
export type SemanticResourceLimits = z.infer<typeof SemanticResourceLimitsSchema>;

export const DEFAULT_SEMANTIC_RESOURCE_LIMITS: SemanticResourceLimits = {
  maxFilesPerProject: 2_000,
  maxProjectBytes: 16 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  projectTimeoutMs: 30_000,
  maxOldSpaceMb: 512,
  maxStdoutBytes: 32 * 1024 * 1024,
  maxStderrBytes: 65_536,
  maxEdgesPerFile: 5_000,
};

export const SemanticSubprocessSourceFileSchema = z.object({
  path: z.string().min(1),
  objectSha: GitObjectShaSchema,
  language: SupportedSourceLanguageSchema,
  content: z.string(),
});

export const SemanticSubprocessConfigFileSchema = z.object({
  path: z.string().min(1),
  objectSha: GitObjectShaSchema,
  content: z.string(),
});

export const SemanticResolutionReasonSchema = z.enum([
  'RELATIVE_MODULE_RESOLVED',
  'PATH_ALIAS_RESOLVED',
  'WORKSPACE_PACKAGE_RESOLVED',
  'PACKAGE_EXPORT_RESOLVED',
  'PACKAGE_IMPORT_RESOLVED',
  'DIRECT_DECLARATION',
  'RESOLVED_OVERLOAD',
  'ALIASED_EXPORT_RESOLVED',
  'NAMESPACE_MEMBER_RESOLVED',
  'DECLARED_PACKAGE_DEPENDENCY',
  'EXTERNAL_DECLARATION_RESOLVED',
  'NODE_BUILTIN_MODULE',
  'TS_LIB_DECLARATION',
  'SIDE_EFFECT_IMPORT',
  'UNRESOLVED_RELATIVE_MODULE',
  'UNRESOLVED_BARE_SPECIFIER',
  'UNRESOLVED_PATH_ALIAS',
  'UNRESOLVED_WORKSPACE_PACKAGE',
  'UNRESOLVED_EXPORT_BINDING',
  'UNRESOLVED_SYMBOL_ALIGNMENT',
  'AMBIGUOUS_MODULE_TARGET',
  'AMBIGUOUS_EXPORT_STAR',
  'AMBIGUOUS_DECLARATION',
  'REEXPORT_CYCLE',
  'REEXPORT_DEPTH_LIMIT',
  'DYNAMIC_SPECIFIER',
  'DYNAMIC_DISPATCH',
  'ANY_RECEIVER',
  'CALLBACK_PARAMETER',
  'OVERLOAD_UNRESOLVED',
  'COMMON_UNION_MEMBER',
  'CONSTRUCTOR_CALL_RESOLVED',
  'UNRESOLVED_CALL_TARGET',
  'UNRESOLVED_REFERENCE_TARGET',
  'UNRESOLVED_TYPE_REFERENCE',
  'UNRESOLVED_BASE_TYPE',
  'MISSING_EXTERNAL_TYPES',
  'UNSUPPORTED_MODULE_RESOLUTION',
  'UNSUPPORTED_SYNTAX',
]);
export type SemanticResolutionReason = z.infer<typeof SemanticResolutionReasonSchema>;

export interface CanonicalSymbolEdgeIdentityInput {
  sourceFilePath: string;
  sourceSymbolId: string | null;
  edgeKind: SymbolEdgeKind;
  resolutionStatus: SemanticResolutionStatus;
  targetFilePath: string | null;
  targetSymbolId: string | null;
  externalPackage: string | null;
  rawName: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

function normalizeEdgeRepoPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\/+/, '');
}

export function serializeCanonicalSymbolEdgeIdentity(
  input: CanonicalSymbolEdgeIdentityInput,
): string {
  return JSON.stringify([
    SEMANTIC_CONTRACT_VERSION,
    normalizeEdgeRepoPath(input.sourceFilePath),
    input.sourceSymbolId,
    input.edgeKind,
    input.resolutionStatus,
    input.targetFilePath !== null ? normalizeEdgeRepoPath(input.targetFilePath) : null,
    input.targetSymbolId,
    input.externalPackage,
    input.rawName,
    input.startLine,
    input.startColumn,
    input.endLine,
    input.endColumn,
  ]);
}

/**
 * Computes the deterministic 64-char SHA-256 `edgeId` for a semantic symbol edge.
 */
export function computeCanonicalSymbolEdgeId(input: CanonicalSymbolEdgeIdentityInput): string {
  return createHash('sha256')
    .update(serializeCanonicalSymbolEdgeIdentity(input), 'utf8')
    .digest('hex');
}

export const SemanticStructuralSymbolRefSchema = z.object({
  symbolId: SymbolIdSchema,
  filePath: z.string().min(1),
  kind: SymbolKindSchema,
  name: z.string().min(1),
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
});
export type SemanticStructuralSymbolRef = z.infer<typeof SemanticStructuralSymbolRefSchema>;

export const ResolvedModuleBindingSchema = z
  .object({
    sourceFilePath: z.string().min(1),
    rawSpecifier: z.string().min(1).nullable(),
    resolutionStatus: SemanticResolutionStatusSchema,
    resolutionReason: SemanticResolutionReasonSchema,
    resolvedTargetPath: z.string().min(1).nullable(),
    externalPackage: z.string().min(1).nullable(),
    declaredPackage: z.string().min(1).nullable().default(null),
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
  })
  .superRefine((val, ctx) => {
    if (
      val.endLine < val.startLine ||
      (val.endLine === val.startLine && val.endColumn <= val.startColumn)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Module binding span must be ordered and non-empty',
        path: ['endLine'],
      });
    }
    if (val.resolutionStatus === 'RESOLVED_INTERNAL' && val.resolvedTargetPath === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resolvedTargetPath is required when resolutionStatus is RESOLVED_INTERNAL',
        path: ['resolvedTargetPath'],
      });
    }
    if (val.resolutionStatus !== 'RESOLVED_INTERNAL' && val.resolvedTargetPath !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'resolvedTargetPath must be null unless resolutionStatus is RESOLVED_INTERNAL',
        path: ['resolvedTargetPath'],
      });
    }
    if (val.resolutionStatus === 'RESOLVED_EXTERNAL' && val.externalPackage === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'externalPackage is required when resolutionStatus is RESOLVED_EXTERNAL',
        path: ['externalPackage'],
      });
    }
    if (val.resolutionStatus !== 'RESOLVED_EXTERNAL' && val.externalPackage !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'externalPackage must be null unless resolutionStatus is RESOLVED_EXTERNAL',
        path: ['externalPackage'],
      });
    }
  });
export type ResolvedModuleBinding = z.infer<typeof ResolvedModuleBindingSchema>;

export const ExtractedSemanticEdgeSchema = z
  .object({
    edgeId: Sha256HexSchema,
    edgeKind: SymbolEdgeKindSchema,
    sourceFilePath: z.string().min(1),
    sourceSymbolId: SymbolIdSchema.nullable(),
    targetFilePath: z.string().min(1).nullable(),
    targetSymbolId: SymbolIdSchema.nullable(),
    externalPackage: z.string().min(1).nullable(),
    rawName: z.string().min(1),
    resolutionStatus: SemanticResolutionStatusSchema,
    resolutionReason: SemanticResolutionReasonSchema.nullable(),
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
    semanticSource: SemanticSourceSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.endLine < val.startLine ||
      (val.endLine === val.startLine && val.endColumn <= val.startColumn)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Semantic edge span must be ordered and non-empty',
        path: ['endLine'],
      });
    }
    if (
      val.resolutionStatus === 'RESOLVED_INTERNAL' &&
      (val.targetFilePath === null || val.targetSymbolId === null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'targetFilePath and targetSymbolId are required for RESOLVED_INTERNAL edges',
        path: ['targetSymbolId'],
      });
    }
    if (
      val.resolutionStatus !== 'RESOLVED_INTERNAL' &&
      (val.targetFilePath !== null || val.targetSymbolId !== null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'targetFilePath and targetSymbolId must be null unless RESOLVED_INTERNAL',
        path: ['targetSymbolId'],
      });
    }
    if (val.resolutionStatus === 'RESOLVED_EXTERNAL' && val.externalPackage === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'externalPackage is required for RESOLVED_EXTERNAL edges',
        path: ['externalPackage'],
      });
    }
    if (val.resolutionStatus !== 'RESOLVED_EXTERNAL' && val.externalPackage !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'externalPackage must be null unless RESOLVED_EXTERNAL',
        path: ['externalPackage'],
      });
    }
  });
export type ExtractedSemanticEdge = z.infer<typeof ExtractedSemanticEdgeSchema>;

export const SemanticSubprocessRequestSchema = z.object({
  projectKey: z.string().min(1),
  configPath: z.string().min(1).nullable(),
  expectedSemanticVersionHash: Sha256HexSchema,
  compilerOptions: z.record(z.unknown()),
  sourceFiles: z.array(SemanticSubprocessSourceFileSchema),
  configFiles: z.array(SemanticSubprocessConfigFileSchema),
  structuralSymbols: z.array(SemanticStructuralSymbolRefSchema).default([]),
  limits: SemanticResourceLimitsSchema,
});
export type SemanticSubprocessRequest = z.infer<typeof SemanticSubprocessRequestSchema>;

export const SemanticSubprocessDiagnosticSchema = z.object({
  filePath: z.string().min(1),
  severity: ParseDiagnosticSeveritySchema,
  code: z.string().min(1),
  message: z.string().min(1),
  startLine: z.number().int().positive().nullable(),
  startColumn: z.number().int().positive().nullable(),
});
export type SemanticSubprocessDiagnostic = z.infer<typeof SemanticSubprocessDiagnosticSchema>;

export const SemanticSubprocessResponseSchema = z.object({
  projectKey: z.string().min(1),
  versionInfo: SemanticVersionInfoSchema,
  status: SemanticEnrichmentStatusSchema,
  failureReason: z.string().min(1).nullable(),
  programFileCount: z.number().int().nonnegative(),
  moduleResolutions: z.array(ResolvedModuleBindingSchema).default([]),
  symbolEdges: z.array(ExtractedSemanticEdgeSchema).default([]),
  diagnostics: z.array(SemanticSubprocessDiagnosticSchema),
  durationMs: z.number().int().nonnegative(),
});
export type SemanticSubprocessResponse = z.infer<typeof SemanticSubprocessResponseSchema>;
