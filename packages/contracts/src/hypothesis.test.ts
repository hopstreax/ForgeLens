import { describe, expect, it } from 'vitest';
import {
  canonicalJsonStringify,
  computeCausalClaimFingerprint,
  computeHypothesisKey,
  computeHypothesisRunDigest,
  computeValidatedResponseDigest,
  CreateHypothesisRunRequestSchema,
  EvidenceEdgeAliasSchema,
  EvidenceItemAliasSchema,
  getCanonicalJsonUtf8Bytes,
  HypothesisSnippetAliasSchema,
  InvestigationHypothesisDtoSchema,
  InvestigationHypothesisRunDtoSchema,
  InvestigationHypothesisSnippetDtoSchema,
  MAX_VALIDATED_RESPONSE_BYTES,
  ModelHypothesisOutputSchema,
  normalizeHypothesisClaimText,
} from './hypothesis.js';

const UUID1 = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const UUID4 = '44444444-4444-4444-8444-444444444444';
const UUID5 = '55555555-5555-4555-8555-555555555555';
const UUID6 = '66666666-6666-4666-8666-666666666666';
const HEX64 = 'a'.repeat(64);
const HEX40 = 'b'.repeat(40);
const NOW_ISO = '2026-12-23T12:00:00.000Z';

function makeValidModelClaim(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Missing null guard in AuthService.login',
    summary: 'AuthService.login dereferences token before checking null.',
    mechanism: 'AuthService.login(token) accesses token.sub without !== null check.',
    addressedSymptomIds: [UUID1],
    supportingEvidence: [{ ref: 'E1', rationale: 'Exact seed symbol AuthService.login' }],
    contradictingEvidence: [],
    contextualEvidence: [],
    supportingEdges: [{ ref: 'R1', rationale: 'Calls verifyToken' }],
    contradictingEdges: [],
    contextualEdges: [],
    supportingSnippets: [{ ref: 'S1', rationale: 'Line 12 dereferences token.sub' }],
    contradictingSnippets: [],
    contextualSnippets: [],
    missingEvidence: [],
    ambiguities: [],
    modelConfidence: 'HIGH',
    ...overrides,
  };
}

describe('hypothesis contracts', () => {
  it('validates E#/R#/S# aliases and rejects malformed or database-ID aliases', () => {
    expect(EvidenceItemAliasSchema.parse('E1')).toBe('E1');
    expect(EvidenceEdgeAliasSchema.parse('R42')).toBe('R42');
    expect(HypothesisSnippetAliasSchema.parse('S9')).toBe('S9');

    for (const bad of ['E0', 'R0', 'S0', 'X1', 'E-1', '1', UUID1, '']) {
      expect(() => EvidenceItemAliasSchema.parse(bad)).toThrow();
      expect(() => EvidenceEdgeAliasSchema.parse(bad)).toThrow();
      expect(() => HypothesisSnippetAliasSchema.parse(bad)).toThrow();
    }
  });

  it('preserves identifier casing in causalClaimFingerprint and distinguishes mechanisms', () => {
    expect(normalizeHypothesisClaimText('  AuthService.login !==   null \r\n')).toBe(
      'AuthService.login !== null',
    );

    const fpUpper = computeCausalClaimFingerprint('AuthService.login fails');
    const fpLower = computeCausalClaimFingerprint('authservice.login fails');
    expect(fpUpper).not.toBe(fpLower);

    const k1 = computeHypothesisKey({
      hypothesisRunId: UUID1,
      supportingItemKeys: [HEX64],
      supportingEdgeKeys: [],
      addressedSymptomIds: [UUID2],
      title: 'Auth bug',
      causalClaimFingerprint: fpUpper,
    });
    const k2 = computeHypothesisKey({
      hypothesisRunId: UUID1,
      supportingItemKeys: [HEX64],
      supportingEdgeKeys: [],
      addressedSymptomIds: [UUID2],
      title: 'Auth bug',
      causalClaimFingerprint: computeCausalClaimFingerprint('Token parser throws on empty header'),
    });
    expect(k1).not.toBe(k2);

    const rd1 = computeHypothesisRunDigest({
      investigationId: UUID1,
      evidenceBuildDigest: HEX64,
      modelProvider: 'gemini',
      modelId: 'gemini-2.5-pro',
      modelParams: { temperature: 0, maxOutputTokens: 4096 },
      promptVersion: '1.0.0',
      outputSchemaVersion: '1.0.0',
      selectionConfig: { maxSelectedItems: 120 },
    });
    const rd2 = computeHypothesisRunDigest({
      investigationId: UUID1,
      evidenceBuildDigest: HEX64,
      modelProvider: 'gemini',
      modelId: 'gemini-2.5-pro',
      modelParams: { maxOutputTokens: 4096, temperature: 0 },
      promptVersion: '1.0.0',
      outputSchemaVersion: '1.0.0',
      selectionConfig: { maxSelectedItems: 120 },
    });
    expect(rd1).toBe(rd2);
  });

  it('validates ModelHypothesisOutputSchema strictly and enforces exact 65,536/65,537 byte boundary', () => {
    const valid = ModelHypothesisOutputSchema.parse({
      hypotheses: [makeValidModelClaim()],
    });
    expect(computeValidatedResponseDigest(valid)).toMatch(/^[0-9a-f]{64}$/);

    // Reject unknown fields at root, claim, and ref levels
    expect(() =>
      ModelHypothesisOutputSchema.parse({ hypotheses: [makeValidModelClaim()], extra: true }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [makeValidModelClaim({ extraField: 'nope' })],
      }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [
          makeValidModelClaim({
            supportingEvidence: [{ ref: 'E1', rationale: 'ok', extraRef: 1 }],
          }),
        ],
      }),
    ).toThrow();

    // Reject empty supportingEvidence, empty addressedSymptomIds, and duplicate aliases/symptoms
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [makeValidModelClaim({ supportingEvidence: [] })],
      }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [makeValidModelClaim({ addressedSymptomIds: [] })],
      }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [
          makeValidModelClaim({
            supportingEvidence: [{ ref: 'E1', rationale: 'a' }],
            contradictingEvidence: [{ ref: 'E1', rationale: 'b' }],
          }),
        ],
      }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [
          makeValidModelClaim({
            supportingSnippets: [
              { ref: 'S1', rationale: 'a' },
              { ref: 'S1', rationale: 'b' },
            ],
          }),
        ],
      }),
    ).toThrow();
    expect(() =>
      ModelHypothesisOutputSchema.parse({
        hypotheses: [makeValidModelClaim({ addressedSymptomIds: [UUID1, UUID1] })],
      }),
    ).toThrow();

    // Canonical byte boundary: 65,536 accepted, 65,537 rejected
    // Build 5 valid hypotheses with bounded fields (~13 KB each) and adjust the final note to hit exact 65,536 vs 65,537 bytes.
    const makePaddedClaim = (idx: number, extraNote: string) =>
      makeValidModelClaim({
        title: `Hypothesis ${idx}`,
        summary: 's'.repeat(1_150),
        mechanism: `M${idx}_` + 'm'.repeat(3_900),
        supportingEvidence: Array.from({ length: 8 }, (_, j) => ({
          ref: `E${j + 1}`,
          rationale: 'r'.repeat(900),
        })),
        missingEvidence: [extraNote],
      });

    const fourClaims = [0, 1, 2, 3].map((i) => makePaddedClaim(i, 'n'.repeat(100)));
    const probeOutput = { hypotheses: [...fourClaims, makePaddedClaim(4, 'x')] };
    const baseBytes = getCanonicalJsonUtf8Bytes(probeOutput) - 1;
    const needed = MAX_VALIDATED_RESPONSE_BYTES - baseBytes;
    expect(needed).toBeGreaterThan(0);
    expect(needed).toBeLessThanOrEqual(500);

    const exactOutput = {
      hypotheses: [...fourClaims, makePaddedClaim(4, 'x'.repeat(needed))],
    };
    expect(getCanonicalJsonUtf8Bytes(exactOutput)).toBe(MAX_VALIDATED_RESPONSE_BYTES);
    expect(() => ModelHypothesisOutputSchema.parse(exactOutput)).not.toThrow();

    const overOutput = {
      hypotheses: [...fourClaims, makePaddedClaim(4, 'x'.repeat(needed + 1))],
    };
    expect(getCanonicalJsonUtf8Bytes(overOutput)).toBe(MAX_VALIDATED_RESPONSE_BYTES + 1);
    expect(() => ModelHypothesisOutputSchema.parse(overOutput)).toThrow();
    expect(canonicalJsonStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('validates HypothesisRunDto, HypothesisDto, SnippetDto, and rejects inconsistent states or host paths', () => {
    const completedRun = InvestigationHypothesisRunDtoSchema.parse({
      id: UUID1,
      investigationId: UUID2,
      indexId: UUID3,
      generation: 1,
      idempotencyKey: 'run-1',
      runDigest: HEX64,
      evidenceBuildDigest: HEX64,
      status: 'COMPLETED',
      attemptCount: 1,
      providerAttemptCount: 1,
      shutdownRequeueCount: 0,
      modelProvider: 'gemini',
      modelId: 'gemini-2.5-pro',
      modelParams: { temperature: 0 },
      promptVersion: '1.0.0',
      promptHash: HEX64,
      outputSchemaVersion: '1.0.0',
      providerRequestId: 'req-123',
      selectionDigest: HEX64,
      validatedResponseDigest: HEX64,
      validatedResponseBytes: 1024,
      selectionTruncated: false,
      snippetTruncated: false,
      selectedItemCount: 10,
      selectedEdgeCount: 12,
      selectedSnippetCount: 3,
      rejectedClaimCount: 0,
      errorCode: null,
      errorMessage: null,
      startedAt: NOW_ISO,
      completedAt: NOW_ISO,
      durationMs: 250,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(completedRun.status).toBe('COMPLETED');

    // PARTIAL run with rejectedClaimCount > 0 is valid
    expect(() =>
      InvestigationHypothesisRunDtoSchema.parse({
        ...completedRun,
        status: 'PARTIAL',
        rejectedClaimCount: 2,
      }),
    ).not.toThrow();

    // COMPLETED with rejectedClaimCount > 0 or missing digest/bytes rejected
    expect(() =>
      InvestigationHypothesisRunDtoSchema.parse({
        ...completedRun,
        rejectedClaimCount: 1,
      }),
    ).toThrow();
    expect(() =>
      InvestigationHypothesisRunDtoSchema.parse({
        ...completedRun,
        validatedResponseBytes: null,
      }),
    ).toThrow();

    // Claim token / internal fields rejected by .strict()
    expect(() =>
      InvestigationHypothesisRunDtoSchema.parse({
        ...completedRun,
        claimToken: 'secret',
      }),
    ).toThrow();

    // Host paths rejected in SnippetDto
    const validSnippet = InvestigationHypothesisSnippetDtoSchema.parse({
      id: UUID4,
      hypothesisRunId: UUID1,
      investigationId: UUID2,
      indexId: UUID3,
      generation: 1,
      snippetKey: HEX64,
      alias: 'S1',
      filePath: 'src/auth/login.ts',
      objectSha: HEX40,
      commitSha: HEX40,
      startLine: 1,
      endLine: 20,
      snippetSha256: HEX64,
      createdAt: NOW_ISO,
    });
    expect(validSnippet.alias).toBe('S1');

    for (const badPath of ['/etc/passwd', 'C:\\repo\\src\\a.ts', '../secret.ts']) {
      expect(() =>
        InvestigationHypothesisSnippetDtoSchema.parse({ ...validSnippet, filePath: badPath }),
      ).toThrow();
    }

    // HypothesisDto grounding & rankingScore bounds
    const validHyp = InvestigationHypothesisDtoSchema.parse({
      id: UUID5,
      hypothesisRunId: UUID1,
      investigationId: UUID2,
      indexId: UUID3,
      generation: 1,
      hypothesisKey: HEX64,
      causalClaimFingerprint: HEX64,
      rank: 1,
      title: 'Null guard missing',
      summary: 'Summary',
      mechanism: 'Mechanism',
      rankingScore: 850,
      modelConfidence: 'HIGH',
      groundingStatus: 'FULLY_GROUNDED',
      rejectedRefCount: 0,
      missingEvidence: [],
      ambiguities: [],
      evidenceLinks: [
        {
          id: UUID6,
          hypothesisId: UUID5,
          evidenceItemId: UUID4,
          evidenceKey: HEX64,
          alias: 'E1',
          stance: 'SUPPORTING',
          rationale: 'Direct seed',
          createdAt: NOW_ISO,
        },
      ],
      edgeLinks: [],
      snippetLinks: [],
      symptomLinks: [
        {
          id: UUID1,
          hypothesisId: UUID5,
          symptomId: UUID2,
          claimedByModel: true,
          attributionKind: 'DIRECT_PROVENANCE',
          createdAt: NOW_ISO,
        },
      ],
      createdAt: NOW_ISO,
    });
    expect(validHyp.rankingScore).toBe(850);

    // Invalid rankingScore & invalid FULLY_GROUNDED with INDIRECT_EVIDENCE_SUPPORTED
    expect(() =>
      InvestigationHypothesisDtoSchema.parse({ ...validHyp, rankingScore: 1001 }),
    ).toThrow();
    expect(() =>
      InvestigationHypothesisDtoSchema.parse({
        ...validHyp,
        symptomLinks: [
          { ...validHyp.symptomLinks[0]!, attributionKind: 'INDIRECT_EVIDENCE_SUPPORTED' },
        ],
      }),
    ).toThrow();

    // CreateHypothesisRunRequestSchema strictness
    expect(CreateHypothesisRunRequestSchema.parse({ idempotencyKey: 'k1' }).idempotencyKey).toBe(
      'k1',
    );
    expect(() =>
      CreateHypothesisRunRequestSchema.parse({ idempotencyKey: 'k1', extra: 1 }),
    ).toThrow();
  });
});
