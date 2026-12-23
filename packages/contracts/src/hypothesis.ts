import { createHash } from 'node:crypto';
import { z } from 'zod';
import { GitObjectShaSchema, Sha256HexSchema } from './indexing.js';
import { CommitShaSchema } from './repository.js';

export const HYPOTHESIS_CONTRACT_VERSION = 'v1' as const;
export const HYPOTHESIS_QUEUE = 'hypothesis' as const;
export const OUTBOX_EVENT_HYPOTHESIS_REQUESTED = 'hypothesis.requested.v1' as const;
export const HYPOTHESIS_PROMPT_VERSION = '1.0.0' as const;
export const HYPOTHESIS_OUTPUT_SCHEMA_VERSION = '1.0.0' as const;

export const MAX_HYPOTHESIS_IDEMPOTENCY_KEY_CHARS = 128 as const;
export const MAX_VALIDATED_RESPONSE_BYTES = 65_536 as const;
export const MAX_HYPOTHESES_PER_RUN = 5 as const;
export const MAX_HYPOTHESIS_TITLE_CHARS = 200 as const;
export const MAX_HYPOTHESIS_SUMMARY_CHARS = 1_500 as const;
export const MAX_HYPOTHESIS_MECHANISM_CHARS = 4_000 as const;
export const MAX_HYPOTHESIS_RATIONALE_CHARS = 1_000 as const;
export const MAX_HYPOTHESIS_NOTE_CHARS = 500 as const;
export const MAX_HYPOTHESIS_MISSING_EVIDENCE_ITEMS = 20 as const;
export const MAX_HYPOTHESIS_AMBIGUITIES = 20 as const;

export const HypothesisRunStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
]);
export type HypothesisRunStatus = z.infer<typeof HypothesisRunStatusSchema>;

export const HypothesisEvidenceStanceSchema = z.enum(['SUPPORTING', 'CONTRADICTING', 'CONTEXTUAL']);
export type HypothesisEvidenceStance = z.infer<typeof HypothesisEvidenceStanceSchema>;

export const HypothesisConfidenceLabelSchema = z.enum(['HIGH', 'MEDIUM', 'LOW', 'SPECULATIVE']);
export type HypothesisConfidenceLabel = z.infer<typeof HypothesisConfidenceLabelSchema>;

export const HypothesisGroundingStatusSchema = z.enum([
  'WEAKLY_GROUNDED',
  'PARTIALLY_GROUNDED',
  'FULLY_GROUNDED',
]);
export type HypothesisGroundingStatus = z.infer<typeof HypothesisGroundingStatusSchema>;

export const HypothesisSymptomAttributionKindSchema = z.enum([
  'DIRECT_PROVENANCE',
  'INDIRECT_EVIDENCE_SUPPORTED',
  'MODEL_CLAIMED_UNVERIFIED',
]);
export type HypothesisSymptomAttributionKind = z.infer<
  typeof HypothesisSymptomAttributionKindSchema
>;

export const EvidenceItemAliasSchema = z
  .string()
  .regex(/^E[1-9][0-9]*$/, 'Evidence item alias must match E<n> (1-indexed)');
export type EvidenceItemAlias = z.infer<typeof EvidenceItemAliasSchema>;

export const EvidenceEdgeAliasSchema = z
  .string()
  .regex(/^R[1-9][0-9]*$/, 'Evidence edge alias must match R<n> (1-indexed)');
export type EvidenceEdgeAlias = z.infer<typeof EvidenceEdgeAliasSchema>;

export const HypothesisSnippetAliasSchema = z
  .string()
  .regex(/^S[1-9][0-9]*$/, 'Source snippet alias must match S<n> (1-indexed)');
export type HypothesisSnippetAlias = z.infer<typeof HypothesisSnippetAliasSchema>;

function boundedNonEmptyString(maxChars: number, label: string) {
  return z
    .string()
    .trim()
    .min(1, `${label} must not be empty`)
    .max(maxChars, `${label} must not exceed ${maxChars} characters`);
}

function assertRelativeRepoPath(value: string): boolean {
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:[/\\]/.test(value)) return false;
  return !value.split(/[/\\]/).includes('..');
}

export const RepoRelativePathSchema = z
  .string()
  .min(1, 'filePath must not be empty')
  .refine(assertRelativeRepoPath, 'filePath must be a repository-relative path');

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (v !== undefined) {
        out[k] = canonicalizeJsonValue(v);
      }
    }
    return out;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function getCanonicalJsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(canonicalJsonStringify(value), 'utf8');
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Normalizes model-generated claim text for identity fingerprinting without lowercasing,
 * preserving case-sensitive identifiers, operators, and punctuation.
 */
export function normalizeHypothesisClaimText(text: string): string {
  return text.normalize('NFKC').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

export function computeCausalClaimFingerprint(mechanism: string): string {
  return sha256Utf8(normalizeHypothesisClaimText(mechanism));
}

export function computeHypothesisKey(input: {
  hypothesisRunId: string;
  supportingItemKeys: readonly string[];
  supportingEdgeKeys: readonly string[];
  addressedSymptomIds: readonly string[];
  title: string;
  causalClaimFingerprint: string;
}): string {
  return sha256Utf8(
    canonicalJsonStringify([
      input.hypothesisRunId,
      [...new Set(input.supportingItemKeys)].sort(),
      [...new Set(input.supportingEdgeKeys)].sort(),
      [...new Set(input.addressedSymptomIds)].sort(),
      normalizeHypothesisClaimText(input.title),
      input.causalClaimFingerprint,
    ]),
  );
}

export function computeHypothesisRunDigest(input: {
  investigationId: string;
  evidenceBuildDigest: string;
  modelProvider: string;
  modelId: string;
  modelParams: Record<string, unknown>;
  promptVersion: string;
  outputSchemaVersion: string;
  selectionConfig: Record<string, unknown>;
}): string {
  return sha256Utf8(
    canonicalJsonStringify({
      investigationId: input.investigationId,
      evidenceBuildDigest: input.evidenceBuildDigest,
      modelProvider: input.modelProvider,
      modelId: input.modelId,
      modelParams: input.modelParams,
      promptVersion: input.promptVersion,
      outputSchemaVersion: input.outputSchemaVersion,
      selectionConfig: input.selectionConfig,
    }),
  );
}

export const ModelEvidenceRefSchema = z
  .object({
    ref: EvidenceItemAliasSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
  })
  .strict();
export type ModelEvidenceRef = z.infer<typeof ModelEvidenceRefSchema>;

export const ModelEdgeRefSchema = z
  .object({
    ref: EvidenceEdgeAliasSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
  })
  .strict();
export type ModelEdgeRef = z.infer<typeof ModelEdgeRefSchema>;

export const ModelSnippetRefSchema = z
  .object({
    ref: HypothesisSnippetAliasSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
  })
  .strict();
export type ModelSnippetRef = z.infer<typeof ModelSnippetRefSchema>;

const HypothesisNoteSchema = boundedNonEmptyString(MAX_HYPOTHESIS_NOTE_CHARS, 'note');

function findDuplicateStrings(values: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return null;
}

export const ModelHypothesisClaimSchema = z
  .object({
    title: boundedNonEmptyString(MAX_HYPOTHESIS_TITLE_CHARS, 'title'),
    summary: boundedNonEmptyString(MAX_HYPOTHESIS_SUMMARY_CHARS, 'summary'),
    mechanism: boundedNonEmptyString(MAX_HYPOTHESIS_MECHANISM_CHARS, 'mechanism'),
    addressedSymptomIds: z
      .array(z.string().uuid('addressedSymptomIds entries must be valid UUIDs'))
      .min(1, 'At least one addressedSymptomId is required'),
    supportingEvidence: z
      .array(ModelEvidenceRefSchema)
      .min(1, 'At least one SUPPORTING E# evidence item is required'),
    contradictingEvidence: z.array(ModelEvidenceRefSchema).default([]),
    contextualEvidence: z.array(ModelEvidenceRefSchema).default([]),
    supportingEdges: z.array(ModelEdgeRefSchema).default([]),
    contradictingEdges: z.array(ModelEdgeRefSchema).default([]),
    contextualEdges: z.array(ModelEdgeRefSchema).default([]),
    supportingSnippets: z.array(ModelSnippetRefSchema).default([]),
    contradictingSnippets: z.array(ModelSnippetRefSchema).default([]),
    contextualSnippets: z.array(ModelSnippetRefSchema).default([]),
    missingEvidence: z
      .array(HypothesisNoteSchema)
      .max(MAX_HYPOTHESIS_MISSING_EVIDENCE_ITEMS)
      .default([]),
    ambiguities: z.array(HypothesisNoteSchema).max(MAX_HYPOTHESIS_AMBIGUITIES).default([]),
    modelConfidence: HypothesisConfidenceLabelSchema,
  })
  .strict()
  .superRefine((claim, ctx) => {
    const dupSymptom = findDuplicateStrings(claim.addressedSymptomIds);
    if (dupSymptom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate addressedSymptomId "${dupSymptom}" within hypothesis`,
        path: ['addressedSymptomIds'],
      });
    }

    const dupItem = findDuplicateStrings([
      ...claim.supportingEvidence.map((r) => r.ref),
      ...claim.contradictingEvidence.map((r) => r.ref),
      ...claim.contextualEvidence.map((r) => r.ref),
    ]);
    if (dupItem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate evidence item alias "${dupItem}" within hypothesis`,
        path: ['supportingEvidence'],
      });
    }

    const dupEdge = findDuplicateStrings([
      ...claim.supportingEdges.map((r) => r.ref),
      ...claim.contradictingEdges.map((r) => r.ref),
      ...claim.contextualEdges.map((r) => r.ref),
    ]);
    if (dupEdge) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate evidence edge alias "${dupEdge}" within hypothesis`,
        path: ['supportingEdges'],
      });
    }

    const dupSnippet = findDuplicateStrings([
      ...claim.supportingSnippets.map((r) => r.ref),
      ...claim.contradictingSnippets.map((r) => r.ref),
      ...claim.contextualSnippets.map((r) => r.ref),
    ]);
    if (dupSnippet) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate snippet alias "${dupSnippet}" within hypothesis`,
        path: ['supportingSnippets'],
      });
    }
  });
export type ModelHypothesisClaim = z.infer<typeof ModelHypothesisClaimSchema>;

export const ModelHypothesisOutputSchema = z
  .object({
    hypotheses: z.array(ModelHypothesisClaimSchema).min(1).max(MAX_HYPOTHESES_PER_RUN),
  })
  .strict()
  .superRefine((output, ctx) => {
    const bytes = getCanonicalJsonUtf8Bytes(output);
    if (bytes > MAX_VALIDATED_RESPONSE_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Canonical validated response (${bytes} bytes) exceeds ${MAX_VALIDATED_RESPONSE_BYTES} byte limit`,
        path: ['hypotheses'],
      });
    }
  });
export type ModelHypothesisOutput = z.infer<typeof ModelHypothesisOutputSchema>;

export function computeValidatedResponseDigest(validatedResponse: ModelHypothesisOutput): string {
  return sha256Utf8(canonicalJsonStringify(validatedResponse));
}

export const CreateHypothesisRunRequestSchema = z
  .object({
    idempotencyKey: boundedNonEmptyString(MAX_HYPOTHESIS_IDEMPOTENCY_KEY_CHARS, 'idempotencyKey'),
    selectionBudgets: z
      .object({
        maxSelectedItems: z.number().int().min(1).max(500).optional(),
        maxSelectedEdges: z.number().int().min(0).max(1000).optional(),
        maxSnippetFiles: z.number().int().min(0).max(50).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CreateHypothesisRunRequest = z.infer<typeof CreateHypothesisRunRequestSchema>;

export const InvestigationHypothesisSnippetDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisRunId: z.string().uuid(),
    investigationId: z.string().uuid(),
    indexId: z.string().uuid(),
    generation: z.number().int().min(1),
    snippetKey: Sha256HexSchema,
    alias: HypothesisSnippetAliasSchema,
    filePath: RepoRelativePathSchema,
    objectSha: GitObjectShaSchema,
    commitSha: CommitShaSchema,
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    snippetSha256: Sha256HexSchema,
    createdAt: z.string().datetime(),
  })
  .strict()
  .superRefine((snip, ctx) => {
    if (snip.endLine < snip.startLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'endLine must be >= startLine',
        path: ['endLine'],
      });
    }
  });
export type InvestigationHypothesisSnippetDto = z.infer<
  typeof InvestigationHypothesisSnippetDtoSchema
>;

export const InvestigationHypothesisEvidenceLinkDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisId: z.string().uuid(),
    evidenceItemId: z.string().uuid(),
    evidenceKey: Sha256HexSchema,
    alias: EvidenceItemAliasSchema.optional(),
    stance: HypothesisEvidenceStanceSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
    createdAt: z.string().datetime(),
  })
  .strict();
export type InvestigationHypothesisEvidenceLinkDto = z.infer<
  typeof InvestigationHypothesisEvidenceLinkDtoSchema
>;

export const InvestigationHypothesisEdgeLinkDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisId: z.string().uuid(),
    evidenceEdgeId: z.string().uuid(),
    edgeKey: Sha256HexSchema,
    alias: EvidenceEdgeAliasSchema.optional(),
    stance: HypothesisEvidenceStanceSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
    createdAt: z.string().datetime(),
  })
  .strict();
export type InvestigationHypothesisEdgeLinkDto = z.infer<
  typeof InvestigationHypothesisEdgeLinkDtoSchema
>;

export const InvestigationHypothesisSnippetLinkDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisId: z.string().uuid(),
    snippetId: z.string().uuid(),
    snippetKey: Sha256HexSchema,
    alias: HypothesisSnippetAliasSchema,
    stance: HypothesisEvidenceStanceSchema,
    rationale: boundedNonEmptyString(MAX_HYPOTHESIS_RATIONALE_CHARS, 'rationale'),
    createdAt: z.string().datetime(),
  })
  .strict();
export type InvestigationHypothesisSnippetLinkDto = z.infer<
  typeof InvestigationHypothesisSnippetLinkDtoSchema
>;

export const InvestigationHypothesisSymptomLinkDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisId: z.string().uuid(),
    symptomId: z.string().uuid(),
    claimedByModel: z.boolean(),
    attributionKind: HypothesisSymptomAttributionKindSchema,
    createdAt: z.string().datetime(),
  })
  .strict();
export type InvestigationHypothesisSymptomLinkDto = z.infer<
  typeof InvestigationHypothesisSymptomLinkDtoSchema
>;

export const InvestigationHypothesisDtoSchema = z
  .object({
    id: z.string().uuid(),
    hypothesisRunId: z.string().uuid(),
    investigationId: z.string().uuid(),
    indexId: z.string().uuid(),
    generation: z.number().int().min(1),
    hypothesisKey: Sha256HexSchema,
    causalClaimFingerprint: Sha256HexSchema,
    rank: z.number().int().min(1),
    title: boundedNonEmptyString(MAX_HYPOTHESIS_TITLE_CHARS, 'title'),
    summary: boundedNonEmptyString(MAX_HYPOTHESIS_SUMMARY_CHARS, 'summary'),
    mechanism: boundedNonEmptyString(MAX_HYPOTHESIS_MECHANISM_CHARS, 'mechanism'),
    rankingScore: z.number().int().min(0).max(1000),
    modelConfidence: HypothesisConfidenceLabelSchema,
    groundingStatus: HypothesisGroundingStatusSchema,
    rejectedRefCount: z.number().int().min(0),
    missingEvidence: z.array(HypothesisNoteSchema),
    ambiguities: z.array(HypothesisNoteSchema),
    evidenceLinks: z.array(InvestigationHypothesisEvidenceLinkDtoSchema),
    edgeLinks: z.array(InvestigationHypothesisEdgeLinkDtoSchema),
    snippetLinks: z.array(InvestigationHypothesisSnippetLinkDtoSchema),
    symptomLinks: z.array(InvestigationHypothesisSymptomLinkDtoSchema),
    createdAt: z.string().datetime(),
  })
  .strict()
  .superRefine((hyp, ctx) => {
    const supportingItems = hyp.evidenceLinks.filter((l) => l.stance === 'SUPPORTING');
    if (supportingItems.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Accepted hypothesis must have at least one SUPPORTING evidence item link',
        path: ['evidenceLinks'],
      });
    }

    const dupItem = findDuplicateStrings(
      hyp.evidenceLinks.map((l) => `${l.evidenceItemId}:${l.stance}`),
    );
    if (dupItem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Duplicate evidence link within hypothesis',
        path: ['evidenceLinks'],
      });
    }

    const dupEdge = findDuplicateStrings(
      hyp.edgeLinks.map((l) => `${l.evidenceEdgeId}:${l.stance}`),
    );
    if (dupEdge) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Duplicate edge link within hypothesis',
        path: ['edgeLinks'],
      });
    }

    const dupSnippet = findDuplicateStrings(
      hyp.snippetLinks.map((l) => `${l.snippetId}:${l.stance}`),
    );
    if (dupSnippet) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Duplicate snippet link within hypothesis',
        path: ['snippetLinks'],
      });
    }

    const dupSymptom = findDuplicateStrings(hyp.symptomLinks.map((l) => l.symptomId));
    if (dupSymptom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Duplicate symptom link within hypothesis',
        path: ['symptomLinks'],
      });
    }

    if (hyp.groundingStatus === 'FULLY_GROUNDED') {
      const hasContradicting =
        hyp.evidenceLinks.some((l) => l.stance === 'CONTRADICTING') ||
        hyp.edgeLinks.some((l) => l.stance === 'CONTRADICTING') ||
        hyp.snippetLinks.some((l) => l.stance === 'CONTRADICTING');
      const allDirect =
        hyp.symptomLinks.length > 0 &&
        hyp.symptomLinks.every((s) => s.attributionKind === 'DIRECT_PROVENANCE');

      if (
        hyp.rejectedRefCount > 0 ||
        hasContradicting ||
        hyp.missingEvidence.length > 0 ||
        hyp.ambiguities.length > 0 ||
        !allDirect
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'FULLY_GROUNDED hypothesis cannot have rejected refs, contradicting links, missing evidence, ambiguities, or non-direct symptom attribution',
          path: ['groundingStatus'],
        });
      }
    }
  });
export type InvestigationHypothesisDto = z.infer<typeof InvestigationHypothesisDtoSchema>;

export const InvestigationHypothesisRunDtoSchema = z
  .object({
    id: z.string().uuid(),
    investigationId: z.string().uuid(),
    indexId: z.string().uuid(),
    generation: z.number().int().min(1),
    idempotencyKey: boundedNonEmptyString(MAX_HYPOTHESIS_IDEMPOTENCY_KEY_CHARS, 'idempotencyKey'),
    runDigest: Sha256HexSchema,
    evidenceBuildDigest: Sha256HexSchema,
    status: HypothesisRunStatusSchema,
    attemptCount: z.number().int().min(0).max(3),
    providerAttemptCount: z.number().int().min(0),
    shutdownRequeueCount: z.number().int().min(0).max(3),
    modelProvider: z.string().min(1),
    modelId: z.string().min(1),
    modelParams: z.record(z.unknown()),
    promptVersion: z.string().min(1),
    promptHash: Sha256HexSchema,
    outputSchemaVersion: z.string().min(1),
    providerRequestId: z.string().min(1).nullable(),
    selectionDigest: Sha256HexSchema,
    validatedResponseDigest: Sha256HexSchema.nullable(),
    validatedResponseBytes: z.number().int().min(2).max(MAX_VALIDATED_RESPONSE_BYTES).nullable(),
    selectionTruncated: z.boolean(),
    snippetTruncated: z.boolean(),
    selectedItemCount: z.number().int().min(0),
    selectedEdgeCount: z.number().int().min(0),
    selectedSnippetCount: z.number().int().min(0),
    rejectedClaimCount: z.number().int().min(0),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    durationMs: z.number().int().min(0).nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((run, ctx) => {
    const isSuccessTerminal = run.status === 'COMPLETED' || run.status === 'PARTIAL';
    if (isSuccessTerminal) {
      if (
        run.validatedResponseDigest === null ||
        run.validatedResponseBytes === null ||
        run.completedAt === null ||
        run.errorCode !== null ||
        run.errorMessage !== null
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${run.status} hypothesis run requires validatedResponseDigest, validatedResponseBytes, completedAt, and null error fields`,
          path: ['status'],
        });
      }
      if (run.status === 'COMPLETED' && run.rejectedClaimCount > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'COMPLETED hypothesis run cannot have rejectedClaimCount > 0',
          path: ['rejectedClaimCount'],
        });
      }
    } else {
      if (run.validatedResponseDigest !== null || run.validatedResponseBytes !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${run.status} hypothesis run must not have validatedResponseDigest or validatedResponseBytes`,
          path: ['status'],
        });
      }
    }
  });
export type InvestigationHypothesisRunDto = z.infer<typeof InvestigationHypothesisRunDtoSchema>;

export const CreateHypothesisRunResponseSchema = z
  .object({
    contractVersion: z.literal(HYPOTHESIS_CONTRACT_VERSION),
    run: InvestigationHypothesisRunDtoSchema,
  })
  .strict();
export type CreateHypothesisRunResponse = z.infer<typeof CreateHypothesisRunResponseSchema>;

export const OutboxHypothesisRequestedPayloadSchema = z
  .object({
    schemaVersion: z.literal(HYPOTHESIS_CONTRACT_VERSION),
    hypothesisRunId: z.string().uuid(),
    investigationId: z.string().uuid(),
    repositoryId: z.string().uuid(),
    revisionId: z.string().uuid(),
    indexId: z.string().uuid(),
    generationId: z.string().uuid(),
    generation: z.number().int().min(1),
  })
  .strict();
export type OutboxHypothesisRequestedPayload = z.infer<
  typeof OutboxHypothesisRequestedPayloadSchema
>;

export const HypothesisJobPayloadSchema = OutboxHypothesisRequestedPayloadSchema.extend({
  outboxEventId: z.string().uuid(),
}).strict();
export type HypothesisJobPayload = z.infer<typeof HypothesisJobPayloadSchema>;
