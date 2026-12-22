import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SemVerSchema, Sha256HexSchema } from './indexing.js';

const LocalizationMatchKindSchema = z.enum([
  'FILE_LINE_HIT',
  'EXACT_PATH',
  'PATH_SUFFIX',
  'QUALIFIED_NAME',
  'SYMBOL_NAME',
  'EXACT_SYMBOL',
]);

const LocalizationCertaintySchema = z.enum(['EXACT', 'AMBIGUOUS', 'FILE_ONLY']);

export const EVIDENCE_CONTRACT_VERSION = 'v1' as const;
export const EVIDENCE_BUILDER_VERSION = '1.0.0' as const;
export const MAX_INLINE_PROVENANCE_PER_ITEM = 25 as const;
export const DEFAULT_EVIDENCE_PAGE_LIMIT = 50 as const;
export const MAX_EVIDENCE_PAGE_LIMIT = 100 as const;

export const EvidenceItemKindSchema = z.enum([
  'SYMBOL',
  'FILE',
  'EXTERNAL_PACKAGE',
  'UNRESOLVED_TARGET',
  'DIAGNOSTIC',
  'FILE_OUTCOME',
]);
export type EvidenceItemKind = z.infer<typeof EvidenceItemKindSchema>;

export const RepositoryFactStatusSchema = z.enum([
  'VERIFIED_PRESENT',
  'EXTERNAL_TARGET',
  'UNRESOLVED_TARGET',
  'PARTIAL_ANALYSIS',
]);
export type RepositoryFactStatus = z.infer<typeof RepositoryFactStatusSchema>;

export const SymptomAttributionCertaintySchema = z.enum([
  'EXACT_SEED',
  'FILE_SEED',
  'AMBIGUOUS_SEED',
  'TRAVERSAL_FROM_EXACT',
  'TRAVERSAL_FROM_AMBIGUOUS',
  'CONTEXT_ONLY',
]);
export type SymptomAttributionCertainty = z.infer<typeof SymptomAttributionCertaintySchema>;

export const EvidenceRelationTypeSchema = z.enum([
  'CALLS',
  'REFERENCES',
  'TYPE_REFERENCES',
  'EXTENDS',
  'IMPLEMENTS',
  'IMPORTS_SYMBOL',
  'RE_EXPORTS_SYMBOL',
  'MODULE_DEPENDENCY',
  'CONTAINED_IN_FILE',
  'HAS_DIAGNOSTIC',
  'HAS_FILE_OUTCOME',
]);
export type EvidenceRelationType = z.infer<typeof EvidenceRelationTypeSchema>;

export const EvidenceDirectionSchema = z.enum(['INCOMING', 'OUTGOING', 'CONTEXT']);
export type EvidenceDirection = z.infer<typeof EvidenceDirectionSchema>;

export const EvidenceProvenanceRoleSchema = z.enum([
  'LOCALIZATION_SEED',
  'GRAPH_NEIGHBOR',
  'MODULE_DEPENDENCY',
  'DIAGNOSTIC_CONTEXT',
  'OUTCOME_CONTEXT',
]);
export type EvidenceProvenanceRole = z.infer<typeof EvidenceProvenanceRoleSchema>;

export const InvestigationEvidenceStatusSchema = z.enum(['COMPLETE', 'PARTIAL', 'EMPTY']);
export type InvestigationEvidenceStatus = z.infer<typeof InvestigationEvidenceStatusSchema>;

export const EvidenceExhaustedBudgetSchema = z.enum([
  'MAX_SEEDS_CAP',
  'MAX_EVIDENCE_ITEMS',
  'MAX_EVIDENCE_EDGES',
  'MAX_AMBIGUOUS_SEED_EDGES',
  'MAX_MODULE_EDGES_PER_FILE',
  'MAX_DIAGNOSTICS_PER_FILE',
  'MAX_EVIDENCE_DB_ROUND_TRIPS',
  'MAX_EVIDENCE_PROVENANCE',
]);
export type EvidenceExhaustedBudget = z.infer<typeof EvidenceExhaustedBudgetSchema>;

function sha256Canonical(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

export type CanonicalEvidenceItemKeyInput =
  | { investigationId: string; itemKind: 'SYMBOL'; symbolId: string }
  | { investigationId: string; itemKind: 'FILE'; filePath: string }
  | { investigationId: string; itemKind: 'DIAGNOSTIC'; diagnosticId: string }
  | { investigationId: string; itemKind: 'FILE_OUTCOME'; fileOutcomeId: string }
  | { investigationId: string; itemKind: 'EXTERNAL_PACKAGE'; externalPackage: string }
  | {
      investigationId: string;
      itemKind: 'UNRESOLVED_TARGET';
      edgeSourceKind: 'SYMBOL_EDGE' | 'MODULE_EDGE';
      canonicalEdgeId: string;
    };

/**
 * Computes a deterministic 64-hex SHA-256 identity for an InvestigationEvidenceItem.
 * Anchors UNRESOLVED_TARGET items to their canonical source edge to avoid collapsing distinct unresolved sites.
 */
export function computeEvidenceItemKey(input: CanonicalEvidenceItemKeyInput): string {
  switch (input.itemKind) {
    case 'SYMBOL':
      return sha256Canonical([input.investigationId, 'SYMBOL', input.symbolId]);
    case 'FILE':
      return sha256Canonical([input.investigationId, 'FILE', input.filePath]);
    case 'DIAGNOSTIC':
      return sha256Canonical([input.investigationId, 'DIAGNOSTIC', input.diagnosticId]);
    case 'FILE_OUTCOME':
      return sha256Canonical([input.investigationId, 'FILE_OUTCOME', input.fileOutcomeId]);
    case 'EXTERNAL_PACKAGE':
      return sha256Canonical([input.investigationId, 'EXTERNAL_PACKAGE', input.externalPackage]);
    case 'UNRESOLVED_TARGET':
      return sha256Canonical([
        input.investigationId,
        'UNRESOLVED_TARGET',
        input.edgeSourceKind,
        input.canonicalEdgeId,
      ]);
  }
}

export function computeEvidenceEdgeKey(input: {
  investigationId: string;
  sourceItemKey: string;
  targetItemKey: string;
  relationType: EvidenceRelationType;
  canonicalEdgeRef: string;
}): string {
  return sha256Canonical([
    input.investigationId,
    input.sourceItemKey,
    input.targetItemKey,
    input.relationType,
    input.canonicalEdgeRef,
  ]);
}

export function computeEvidenceProvenanceKey(input: {
  investigationId: string;
  evidenceItemKey: string;
  symptomId: string;
  localizationId: string | null;
  role: EvidenceProvenanceRole;
}): string {
  return sha256Canonical([
    input.investigationId,
    input.evidenceItemKey,
    input.symptomId,
    input.localizationId ?? '',
    input.role,
  ]);
}

export function computeEvidenceBuildDigest(input: {
  builderVersion: string;
  effectiveVersionHash: string | null;
  analyzerVersion: SemVer;
  config: Record<string, unknown>;
  localizations: ReadonlyArray<{
    localizationKey: string;
    score: number;
    certainty: z.infer<typeof LocalizationCertaintySchema>;
  }>;
}): string {
  const sortedLocalizations = [...input.localizations].sort((a, b) =>
    a.localizationKey.localeCompare(b.localizationKey),
  );
  return sha256Canonical({
    builderVersion: input.builderVersion,
    effectiveVersionHash: input.effectiveVersionHash ?? '',
    analyzerVersion: input.analyzerVersion,
    config: input.config,
    localizations: sortedLocalizations,
  });
}

type SemVer = z.infer<typeof SemVerSchema>;

export const EvidenceLocalizationContextDtoSchema = z.object({
  localizationId: z.string().uuid(),
  localizationKey: Sha256HexSchema,
  filePath: z.string().min(1),
  startLine: z.number().int().min(1).nullable(),
  startColumn: z.number().int().min(1).nullable(),
  matchKind: LocalizationMatchKindSchema,
  certainty: LocalizationCertaintySchema,
  score: z.number().int().min(0),
});
export type EvidenceLocalizationContextDto = z.infer<typeof EvidenceLocalizationContextDtoSchema>;

export const InvestigationEvidenceProvenanceDtoSchema = z.object({
  id: z.string().uuid(),
  evidenceItemId: z.string().uuid(),
  symptomId: z.string().uuid(),
  localizationId: z.string().uuid().nullable(),
  provenanceKey: Sha256HexSchema,
  role: EvidenceProvenanceRoleSchema,
  attributionCertainty: SymptomAttributionCertaintySchema,
  hopDistance: z.number().int().min(0),
  localization: EvidenceLocalizationContextDtoSchema.nullable().optional(),
  createdAt: z.string().datetime(),
});
export type InvestigationEvidenceProvenanceDto = z.infer<
  typeof InvestigationEvidenceProvenanceDtoSchema
>;

export const InvestigationEvidenceItemDtoSchema = z.object({
  id: z.string().uuid(),
  investigationId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  evidenceKey: Sha256HexSchema,
  itemKind: EvidenceItemKindSchema,
  factStatus: RepositoryFactStatusSchema,
  attributionSummary: SymptomAttributionCertaintySchema,
  hopDistance: z.number().int().min(0),
  relevanceScore: z.number().int().min(0),
  label: z.string().min(1),
  filePath: z.string().min(1).nullable(),
  externalPackage: z.string().min(1).nullable(),
  symbolId: Sha256HexSchema.nullable(),
  diagnosticId: z.string().uuid().nullable(),
  fileOutcomeId: z.string().uuid().nullable(),
  provenance: z.array(InvestigationEvidenceProvenanceDtoSchema).optional(),
  createdAt: z.string().datetime(),
});
export type InvestigationEvidenceItemDto = z.infer<typeof InvestigationEvidenceItemDtoSchema>;

export const InvestigationEvidenceItemReadDtoSchema = InvestigationEvidenceItemDtoSchema.extend({
  provenance: z.array(InvestigationEvidenceProvenanceDtoSchema),
  provenanceCount: z.number().int().min(0),
  provenanceTruncated: z.boolean(),
});
export type InvestigationEvidenceItemReadDto = z.infer<
  typeof InvestigationEvidenceItemReadDtoSchema
>;

export const InvestigationEvidenceEdgeDtoSchema = z.object({
  id: z.string().uuid(),
  investigationId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  edgeKey: Sha256HexSchema,
  sourceItemId: z.string().uuid(),
  targetItemId: z.string().uuid(),
  relationType: EvidenceRelationTypeSchema,
  factStatus: RepositoryFactStatusSchema,
  directionFromSeed: EvidenceDirectionSchema,
  resolutionStatus: z.string().min(1).nullable(),
  resolutionReason: z.string().min(1).nullable(),
  hopDistance: z.number().int().min(0),
  symbolEdgeId: Sha256HexSchema.nullable(),
  moduleEdgeId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
});
export type InvestigationEvidenceEdgeDto = z.infer<typeof InvestigationEvidenceEdgeDtoSchema>;

export const InvestigationEvidenceEdgeReadDtoSchema = InvestigationEvidenceEdgeDtoSchema.extend({
  sourceItemKey: Sha256HexSchema,
  targetItemKey: Sha256HexSchema,
});
export type InvestigationEvidenceEdgeReadDto = z.infer<
  typeof InvestigationEvidenceEdgeReadDtoSchema
>;

export const ListEvidenceItemsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_EVIDENCE_PAGE_LIMIT)
    .default(DEFAULT_EVIDENCE_PAGE_LIMIT),
  cursor: z.string().min(1).optional(),
  itemKind: EvidenceItemKindSchema.optional(),
  factStatus: RepositoryFactStatusSchema.optional(),
  attributionSummary: SymptomAttributionCertaintySchema.optional(),
  hopDistance: z.coerce.number().int().min(0).optional(),
});
export type ListEvidenceItemsQuery = z.infer<typeof ListEvidenceItemsQuerySchema>;

export const ListEvidenceEdgesQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_EVIDENCE_PAGE_LIMIT)
    .default(DEFAULT_EVIDENCE_PAGE_LIMIT),
  cursor: z.string().min(1).optional(),
  relationType: EvidenceRelationTypeSchema.optional(),
  factStatus: RepositoryFactStatusSchema.optional(),
  directionFromSeed: EvidenceDirectionSchema.optional(),
});
export type ListEvidenceEdgesQuery = z.infer<typeof ListEvidenceEdgesQuerySchema>;

export const ListSymptomEvidenceQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_EVIDENCE_PAGE_LIMIT)
    .default(DEFAULT_EVIDENCE_PAGE_LIMIT),
  cursor: z.string().min(1).optional(),
  itemKind: EvidenceItemKindSchema.optional(),
  factStatus: RepositoryFactStatusSchema.optional(),
});
export type ListSymptomEvidenceQuery = z.infer<typeof ListSymptomEvidenceQuerySchema>;

export const EvidenceItemCursorSchema = z
  .object({
    v: z.literal(1),
    endpoint: z.literal('EVIDENCE_ITEMS'),
    investigationId: z.string().uuid(),
    filters: z
      .object({
        itemKind: EvidenceItemKindSchema.nullable(),
        factStatus: RepositoryFactStatusSchema.nullable(),
        attributionSummary: SymptomAttributionCertaintySchema.nullable(),
        hopDistance: z.number().int().min(0).nullable(),
      })
      .strict(),
    hopDistance: z.number().int().min(0),
    relevanceScore: z.number().int().min(0),
    evidenceKey: Sha256HexSchema,
  })
  .strict();
export type EvidenceItemCursor = z.infer<typeof EvidenceItemCursorSchema>;

export const EvidenceEdgeCursorSchema = z
  .object({
    v: z.literal(1),
    endpoint: z.literal('EVIDENCE_EDGES'),
    investigationId: z.string().uuid(),
    filters: z
      .object({
        relationType: EvidenceRelationTypeSchema.nullable(),
        factStatus: RepositoryFactStatusSchema.nullable(),
        directionFromSeed: EvidenceDirectionSchema.nullable(),
      })
      .strict(),
    hopDistance: z.number().int().min(0),
    edgeKey: Sha256HexSchema,
  })
  .strict();
export type EvidenceEdgeCursor = z.infer<typeof EvidenceEdgeCursorSchema>;

export const SymptomEvidenceCursorSchema = z
  .object({
    v: z.literal(1),
    endpoint: z.literal('SYMPTOM_EVIDENCE'),
    investigationId: z.string().uuid(),
    symptomId: z.string().uuid(),
    filters: z
      .object({
        itemKind: EvidenceItemKindSchema.nullable(),
        factStatus: RepositoryFactStatusSchema.nullable(),
      })
      .strict(),
    hopDistance: z.number().int().min(0),
    relevanceScore: z.number().int().min(0),
    evidenceKey: Sha256HexSchema,
  })
  .strict();
export type SymptomEvidenceCursor = z.infer<typeof SymptomEvidenceCursorSchema>;

export const ListEvidenceItemsResponseSchema = z.object({
  contractVersion: z.literal(EVIDENCE_CONTRACT_VERSION),
  investigationId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  evidenceStatus: InvestigationEvidenceStatusSchema,
  evidenceTruncated: z.boolean(),
  items: z.array(InvestigationEvidenceItemReadDtoSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});
export type ListEvidenceItemsResponse = z.infer<typeof ListEvidenceItemsResponseSchema>;

export const ListEvidenceEdgesResponseSchema = z.object({
  contractVersion: z.literal(EVIDENCE_CONTRACT_VERSION),
  investigationId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  edges: z.array(InvestigationEvidenceEdgeReadDtoSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});
export type ListEvidenceEdgesResponse = z.infer<typeof ListEvidenceEdgesResponseSchema>;

export const ListSymptomEvidenceResponseSchema = z.object({
  contractVersion: z.literal(EVIDENCE_CONTRACT_VERSION),
  investigationId: z.string().uuid(),
  symptomId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  evidenceStatus: InvestigationEvidenceStatusSchema,
  evidenceTruncated: z.boolean(),
  items: z.array(InvestigationEvidenceItemReadDtoSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});
export type ListSymptomEvidenceResponse = z.infer<typeof ListSymptomEvidenceResponseSchema>;
