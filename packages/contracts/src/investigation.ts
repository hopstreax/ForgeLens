import { createHash } from 'node:crypto';
import { z } from 'zod';

export const INVESTIGATION_CONTRACT_VERSION = 'v1' as const;
export const OUTBOX_EVENT_INVESTIGATION_REQUESTED = 'investigation.requested.v1' as const;

export const MAX_INVESTIGATION_IDEMPOTENCY_KEY_CHARS = 128;
export const MAX_INVESTIGATION_BUG_REPORT_CHARS = 32_768;
export const MAX_INVESTIGATION_SYMPTOMS = 25;
export const MAX_INVESTIGATION_SYMPTOM_CHARS = 4_096;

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
  symptoms: z.array(InvestigationSymptomDtoSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type InvestigationDto = z.infer<typeof InvestigationDtoSchema>;

export const CreateInvestigationResponseSchema = z.object({
  contractVersion: z.literal(INVESTIGATION_CONTRACT_VERSION),
  investigation: InvestigationDtoSchema,
});
export type CreateInvestigationResponse = z.infer<typeof CreateInvestigationResponseSchema>;
