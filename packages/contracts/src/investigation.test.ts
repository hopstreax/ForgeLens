import { describe, expect, it } from 'vitest';
import {
  computeInvestigationLocalizationKey,
  computeInvestigationRequestDigest,
  CreateInvestigationRequestSchema,
  INVESTIGATION_QUEUE,
  InvestigationJobPayloadSchema,
  MAX_INVESTIGATION_BUG_REPORT_CHARS,
  MAX_INVESTIGATION_EXECUTION_ATTEMPTS,
  MAX_INVESTIGATION_SYMPTOM_CHARS,
  MAX_INVESTIGATION_SYMPTOMS,
  MAX_LOCALIZATIONS_PER_INVESTIGATION,
  MAX_LOCALIZATIONS_PER_SYMPTOM,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
  OutboxInvestigationRequestedPayloadSchema,
} from './investigation.js';

const REV_ID = '11111111-1111-4111-8111-111111111111';
const INDEX_ID = '22222222-2222-4222-8222-222222222222';
const GEN_ID = '33333333-3333-4333-8333-333333333333';
const INV_ID = '44444444-4444-4444-8444-444444444444';
const REPO_ID = '55555555-5555-4555-8555-555555555555';

describe('investigation contracts', () => {
  it('accepts valid creation request and preserves original bugReport and symptom text', () => {
    const parsed = CreateInvestigationRequestSchema.parse({
      idempotencyKey: '  req-123  ',
      revisionId: REV_ID,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 2,
      bugReport: '  NullPointer in auth middleware\nwhen token expires  ',
      symptoms: ['  500 on /api/v1/login  ', 'TypeError: cannot read property id'],
    });

    expect(parsed.idempotencyKey).toBe('req-123');
    expect(parsed.bugReport).toBe('  NullPointer in auth middleware\nwhen token expires  ');
    expect(parsed.symptoms).toEqual([
      '  500 on /api/v1/login  ',
      'TypeError: cannot read property id',
    ]);
  });

  it('rejects empty/whitespace-only bugReport and symptom text and enforces size/count limits', () => {
    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: '   \n\t  ',
        symptoms: ['valid'],
      }),
    ).toThrow(/whitespace-only/i);

    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'valid report',
        symptoms: ['   '],
      }),
    ).toThrow(/whitespace-only/i);

    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'valid report',
        symptoms: [],
      }),
    ).toThrow();

    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'x'.repeat(MAX_INVESTIGATION_BUG_REPORT_CHARS + 1),
        symptoms: ['s1'],
      }),
    ).toThrow();

    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'valid',
        symptoms: ['x'.repeat(MAX_INVESTIGATION_SYMPTOM_CHARS + 1)],
      }),
    ).toThrow();

    expect(() =>
      CreateInvestigationRequestSchema.parse({
        idempotencyKey: 'k1',
        revisionId: REV_ID,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        bugReport: 'valid',
        symptoms: Array.from({ length: MAX_INVESTIGATION_SYMPTOMS + 1 }, (_, i) => `s${i}`),
      }),
    ).toThrow();
  });

  it('computes deterministic request digest sensitive to content, whitespace, generation, and symptom order', () => {
    const base = {
      revisionId: REV_ID,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 1,
      bugReport: 'Crash on login\nstack line 1',
      symptoms: ['500 error', 'timeout'],
    };

    const d1 = computeInvestigationRequestDigest(base);
    const d1Crlf = computeInvestigationRequestDigest({
      ...base,
      bugReport: 'Crash on login\r\nstack line 1',
      symptoms: ['500 error', 'timeout'],
    });
    expect(d1).toBe(d1Crlf);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);

    // Leading whitespace differences change digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        bugReport: ' Crash on login\nstack line 1',
      }),
    ).not.toBe(d1);

    // Trailing whitespace differences change digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        symptoms: ['500 error ', 'timeout'],
      }),
    ).not.toBe(d1);

    // Internal whitespace differences change digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        bugReport: 'Crash  on login\nstack line 1',
      }),
    ).not.toBe(d1);

    // Symptom order changes digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        symptoms: ['timeout', '500 error'],
      }),
    ).not.toBe(d1);

    // Generation changes digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        generation: 2,
      }),
    ).not.toBe(d1);

    // Bug report changes digest
    expect(
      computeInvestigationRequestDigest({
        ...base,
        bugReport: 'Different crash',
      }),
    ).not.toBe(d1);
  });

  it('validates minimal identifier-only outbox payload', () => {
    const payload = OutboxInvestigationRequestedPayloadSchema.parse({
      schemaVersion: 'v1',
      investigationId: INV_ID,
      repositoryId: REPO_ID,
      revisionId: REV_ID,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 1,
    });
    expect(payload.investigationId).toBe(INV_ID);
    expect(OUTBOX_EVENT_INVESTIGATION_REQUESTED).toBe('investigation.requested.v1');
    expect(INVESTIGATION_QUEUE).toBe('investigation');
    expect(MAX_LOCALIZATIONS_PER_SYMPTOM).toBe(20);
    expect(MAX_LOCALIZATIONS_PER_INVESTIGATION).toBe(100);
    expect(MAX_INVESTIGATION_EXECUTION_ATTEMPTS).toBe(3);

    const jobPayload = InvestigationJobPayloadSchema.parse({
      ...payload,
      outboxEventId: '66666666-6666-4666-8666-666666666666',
    });
    expect(jobPayload.outboxEventId).toBe('66666666-6666-4666-8666-666666666666');
  });

  it('computes deterministic localizationKey handling nullable symbolId and coordinates', () => {
    const symId = 'a'.repeat(64);
    const k1 = computeInvestigationLocalizationKey({
      symptomId: INV_ID,
      matchKind: 'EXACT_SYMBOL',
      filePath: 'src/auth.ts',
      symbolId: symId,
      startLine: 10,
      startColumn: 5,
    });
    const k2 = computeInvestigationLocalizationKey({
      symptomId: INV_ID,
      matchKind: 'EXACT_SYMBOL',
      filePath: 'src/auth.ts',
      symbolId: symId,
      startLine: 10,
      startColumn: 5,
    });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);

    const kNullSym = computeInvestigationLocalizationKey({
      symptomId: INV_ID,
      matchKind: 'EXACT_PATH',
      filePath: 'src/auth.ts',
      symbolId: null,
      startLine: null,
      startColumn: null,
    });
    const kNullLineDiff = computeInvestigationLocalizationKey({
      symptomId: INV_ID,
      matchKind: 'FILE_LINE_HIT',
      filePath: 'src/auth.ts',
      symbolId: null,
      startLine: 42,
      startColumn: null,
    });
    expect(kNullSym).toMatch(/^[0-9a-f]{64}$/);
    expect(kNullSym).not.toBe(kNullLineDiff);
    expect(kNullSym).not.toBe(k1);
  });
});
