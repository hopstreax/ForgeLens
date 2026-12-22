import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EvidenceExhaustedBudgetSchema, InvestigationEvidenceStatusSchema } from './evidence.js';

export const INVESTIGATION_CONTRACT_VERSION = 'v1' as const;
export const INVESTIGATION_QUEUE = 'investigation' as const;
export const OUTBOX_EVENT_INVESTIGATION_REQUESTED = 'investigation.requested.v1' as const;

export const MAX_INVESTIGATION_IDEMPOTENCY_KEY_CHARS = 128;
export const MAX_INVESTIGATION_BUG_REPORT_CHARS = 32_768;
export const MAX_INVESTIGATION_SYMPTOMS = 25;
export const MAX_INVESTIGATION_SYMPTOM_CHARS = 4_096;
export const MAX_LOCALIZATIONS_PER_SYMPTOM = 20;
export const MAX_LOCALIZATIONS_PER_INVESTIGATION = 100;
export const MAX_INVESTIGATION_EXECUTION_ATTEMPTS = 3;
export const MAX_INVESTIGATION_SHUTDOWN_REQUEUES = 3;

export const InvestigationStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
export type InvestigationStatus = z.infer<typeof InvestigationStatusSchema>;

export const CreateInvestigationRequestSchema = z.object({
  idempotencyKey: z
    .string()
    .trim()
    .min(1, 'idempotencyKey must not be empty')
    .max(
      MAX_INVESTIGATION_IDEMPOTENCY_KEY_CHARS,
      `idempotencyKey must not exceed ${MAX_INVESTIGATION_IDEMPOTENCY_KEY_CHARS} characters`,
    ),
  revisionId: z.string().uuid('revisionId must be a valid UUID'),
  indexId: z.string().uuid('indexId must be a valid UUID'),
  generationId: z.string().uuid('generationId must be a valid UUID'),
  generation: z.number().int().min(1, 'generation must be >= 1'),
  bugReport: z
    .string()
    .max(
      MAX_INVESTIGATION_BUG_REPORT_CHARS,
      `bugReport must not exceed ${MAX_INVESTIGATION_BUG_REPORT_CHARS} characters`,
    )
    .refine((v) => v.trim().length > 0, 'bugReport must not be empty or whitespace-only'),
  symptoms: z
    .array(
      z
        .string()
        .max(
          MAX_INVESTIGATION_SYMPTOM_CHARS,
          `symptom must not exceed ${MAX_INVESTIGATION_SYMPTOM_CHARS} characters`,
        )
        .refine((v) => v.trim().length > 0, 'symptom must not be empty or whitespace-only'),
    )
    .min(1, 'At least one symptom description is required')
    .max(
      MAX_INVESTIGATION_SYMPTOMS,
      `symptoms must not exceed ${MAX_INVESTIGATION_SYMPTOMS} items`,
    ),
});
export type CreateInvestigationRequest = z.infer<typeof CreateInvestigationRequestSchema>;

function normalizeInvestigationText(value: string): string {
  return value.replace(/\r\n/g, '\n');
}

/**
 * Computes a deterministic SHA-256 digest of all semantically relevant investigation
 * request fields.
 *
 * Normalization policy:
 * - Normalizes Windows CRLF (`\r\n`) to Unix LF (`\n`) for cross-platform line-ending equivalence.
 * - Preserves leading, trailing, and internal whitespace without trimming or collapsing.
 * - Preserves exact symptom ordering and generation identity.
 * - Original submitted text is persisted unchanged in PostgreSQL.
 */
export function computeInvestigationRequestDigest(input: {
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  bugReport: string;
  symptoms: readonly string[];
}): string {
  const canonical = JSON.stringify({
    revisionId: input.revisionId,
    indexId: input.indexId,
    generationId: input.generationId,
    generation: input.generation,
    bugReport: normalizeInvestigationText(input.bugReport),
    symptoms: input.symptoms.map(normalizeInvestigationText),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export const OutboxInvestigationRequestedPayloadSchema = z.object({
  schemaVersion: z.literal(INVESTIGATION_CONTRACT_VERSION),
  investigationId: z.string().uuid(),
  repositoryId: z.string().uuid(),
  revisionId: z.string().uuid(),
  indexId: z.string().uuid(),
  generationId: z.string().uuid(),
  generation: z.number().int().min(1),
});
export type OutboxInvestigationRequestedPayload = z.infer<
  typeof OutboxInvestigationRequestedPayloadSchema
>;

export const InvestigationJobPayloadSchema = OutboxInvestigationRequestedPayloadSchema.extend({
  outboxEventId: z.string().uuid(),
});
export type InvestigationJobPayload = z.infer<typeof InvestigationJobPayloadSchema>;

export const LocalizationMatchKindSchema = z.enum([
  'FILE_LINE_HIT',
  'EXACT_PATH',
  'PATH_SUFFIX',
  'QUALIFIED_NAME',
  'EXACT_SYMBOL',
]);
export type LocalizationMatchKind = z.infer<typeof LocalizationMatchKindSchema>;

export const LocalizationOutcomeSchema = z.enum(['EXACT', 'AMBIGUOUS', 'FILE_ONLY', 'UNLOCALIZED']);
export type LocalizationOutcome = z.infer<typeof LocalizationOutcomeSchema>;

export const LocalizationCertaintySchema = z.enum(['EXACT', 'AMBIGUOUS', 'FILE_ONLY']);
export type LocalizationCertainty = z.infer<typeof LocalizationCertaintySchema>;

export const LocalizationAmbiguityReasonSchema = z.enum([
  'MULTIPLE_FILES_MATCH_SUFFIX',
  'MULTIPLE_SYMBOLS_MATCH_QUALIFIED_NAME',
  'MULTIPLE_SYMBOLS_MATCH_NAME',
  'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS',
  'RETRIEVAL_BUDGET_EXHAUSTED',
]);
export type LocalizationAmbiguityReason = z.infer<typeof LocalizationAmbiguityReasonSchema>;

export const LocalizationExhaustedBudgetSchema = z.enum([
  'GLOBAL_ROUND_TRIP_BUDGET',
  'GLOBAL_ROW_BUDGET',
  'PER_GROUP_ROW_CAP',
  'ANCESTOR_BUDGET_EXHAUSTED',
]);
export type LocalizationExhaustedBudget = z.infer<typeof LocalizationExhaustedBudgetSchema>;

/**
 * Computes a deterministic 64-char SHA-256 localizationKey for an InvestigationLocalization
 * candidate, guaranteeing duplicate prevention uniformly whether symbolId/startLine are null or non-null.
 */
export function computeInvestigationLocalizationKey(input: {
  symptomId: string;
  matchKind: LocalizationMatchKind;
  filePath: string;
  symbolId: string | null;
  startLine: number | null;
  startColumn: number | null;
}): string {
  const canonical = JSON.stringify([
    input.symptomId,
    input.matchKind,
    input.filePath,
    input.symbolId ?? '',
    input.startLine ?? -1,
    input.startColumn ?? -1,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export const InvestigationLocalizationDtoSchema = z.object({
  id: z.string().uuid(),
  investigationId: z.string().uuid(),
  symptomId: z.string().uuid(),
  indexId: z.string().uuid(),
  generation: z.number().int().min(1),
  symbolId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  localizationKey: z.string().regex(/^[0-9a-f]{64}$/),
  filePath: z.string().min(1),
  startLine: z.number().int().min(1).nullable(),
  startColumn: z.number().int().min(1).nullable(),
  matchKind: LocalizationMatchKindSchema,
  score: z.number().int().min(0),
  matchedToken: z.string().min(1),
  certainty: LocalizationCertaintySchema,
  ambiguityReason: LocalizationAmbiguityReasonSchema.nullable(),
  truncated: z.boolean(),
  evidenceGroupIds: z.array(z.string().min(1)).min(1),
  createdAt: z.string().datetime(),
});
export type InvestigationLocalizationDto = z.infer<typeof InvestigationLocalizationDtoSchema>;

export const InvestigationSymptomDtoSchema = z.object({
  id: z.string().uuid(),
  investigationId: z.string().uuid(),
  ordinal: z.number().int().min(0),
  description: z.string(),
  createdAt: z.string().datetime(),
});
export type InvestigationSymptomDto = z.infer<typeof InvestigationSymptomDtoSchema>;

export const InvestigationDtoSchema = z.object({
  id: z.string().uuid(),
  repositoryId: z.string().uuid(),
  revisionId: z.string().uuid(),
  indexId: z.string().uuid(),
  generationId: z.string().uuid(),
  generation: z.number().int().min(1),
  idempotencyKey: z.string(),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  bugReport: z.string(),
  status: InvestigationStatusSchema,
  localizationOutcome: LocalizationOutcomeSchema.nullable(),
  localizationTruncated: z.boolean(),
  localizationExhaustedBudgets: z.array(LocalizationExhaustedBudgetSchema),
  evidenceStatus: InvestigationEvidenceStatusSchema.nullable(),
  evidenceTruncated: z.boolean(),
  evidenceExhaustedBudgets: z.array(EvidenceExhaustedBudgetSchema),
  evidenceBuildDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  symptoms: z.array(InvestigationSymptomDtoSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type InvestigationDto = z.infer<typeof InvestigationDtoSchema>;

export const InvestigationEvidenceCountsDtoSchema = z.object({
  items: z.number().int().min(0),
  edges: z.number().int().min(0),
  provenance: z.number().int().min(0),
});
export type InvestigationEvidenceCountsDto = z.infer<typeof InvestigationEvidenceCountsDtoSchema>;

export const InvestigationSummaryDtoSchema = InvestigationDtoSchema.extend({
  attemptCount: z.number().int().min(0),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  evidenceCounts: InvestigationEvidenceCountsDtoSchema.nullable(),
});
export type InvestigationSummaryDto = z.infer<typeof InvestigationSummaryDtoSchema>;

export const GetInvestigationResponseSchema = z.object({
  contractVersion: z.literal(INVESTIGATION_CONTRACT_VERSION),
  investigation: InvestigationSummaryDtoSchema,
});
export type GetInvestigationResponse = z.infer<typeof GetInvestigationResponseSchema>;

export const CreateInvestigationResponseSchema = z.object({
  contractVersion: z.literal(INVESTIGATION_CONTRACT_VERSION),
  investigation: InvestigationDtoSchema,
});
export type CreateInvestigationResponse = z.infer<typeof CreateInvestigationResponseSchema>;
