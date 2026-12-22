import { describe, expect, it } from 'vitest';
import {
  computeEvidenceBuildDigest,
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
  EVIDENCE_BUILDER_VERSION,
  EvidenceEdgeCursorSchema,
  EvidenceItemCursorSchema,
  InvestigationEvidenceEdgeDtoSchema,
  InvestigationEvidenceItemDtoSchema,
  ListEvidenceEdgesQuerySchema,
  ListEvidenceItemsQuerySchema,
  ListSymptomEvidenceQuerySchema,
  SymptomEvidenceCursorSchema,
} from './evidence.js';

describe('evidence contracts', () => {
  const invId = '11111111-1111-4111-8111-111111111111';
  const symId = 'a'.repeat(64);

  it('computes distinct UNRESOLVED_TARGET keys per canonical source edge and deduplicates EXTERNAL_PACKAGE', () => {
    const u1 = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'UNRESOLVED_TARGET',
      edgeSourceKind: 'SYMBOL_EDGE',
      canonicalEdgeId: 'b'.repeat(64),
    });
    const u2 = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'UNRESOLVED_TARGET',
      edgeSourceKind: 'SYMBOL_EDGE',
      canonicalEdgeId: 'c'.repeat(64),
    });
    const u3 = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'UNRESOLVED_TARGET',
      edgeSourceKind: 'MODULE_EDGE',
      canonicalEdgeId: '22222222-2222-4222-8222-222222222222',
    });

    expect(u1).toMatch(/^[0-9a-f]{64}$/);
    expect(u1).not.toBe(u2);
    expect(u1).not.toBe(u3);

    const ext1 = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'EXTERNAL_PACKAGE',
      externalPackage: 'lodash',
    });
    const ext2 = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'EXTERNAL_PACKAGE',
      externalPackage: 'lodash',
    });
    expect(ext1).toBe(ext2);
  });

  it('computes deterministic edge, provenance, and order-independent build digests', () => {
    const itemKey = computeEvidenceItemKey({
      investigationId: invId,
      itemKind: 'SYMBOL',
      symbolId: symId,
    });
    const edgeKey = computeEvidenceEdgeKey({
      investigationId: invId,
      sourceItemKey: itemKey,
      targetItemKey: itemKey,
      relationType: 'CALLS',
      canonicalEdgeRef: 'd'.repeat(64),
    });
    expect(edgeKey).toMatch(/^[0-9a-f]{64}$/);

    const provKey = computeEvidenceProvenanceKey({
      investigationId: invId,
      evidenceItemKey: itemKey,
      symptomId: '33333333-3333-4333-8333-333333333333',
      localizationId: null,
      role: 'GRAPH_NEIGHBOR',
    });
    expect(provKey).toMatch(/^[0-9a-f]{64}$/);

    const d1 = computeEvidenceBuildDigest({
      builderVersion: EVIDENCE_BUILDER_VERSION,
      effectiveVersionHash: 'e'.repeat(64),
      analyzerVersion: '1.0.0',
      config: { maxTraversalDepth: 2 },
      localizations: [
        { localizationKey: 'f'.repeat(64), score: 800, certainty: 'FILE_ONLY' },
        { localizationKey: '1'.repeat(64), score: 1000, certainty: 'EXACT' },
      ],
    });
    const d2 = computeEvidenceBuildDigest({
      builderVersion: EVIDENCE_BUILDER_VERSION,
      effectiveVersionHash: 'e'.repeat(64),
      analyzerVersion: '1.0.0',
      config: { maxTraversalDepth: 2 },
      localizations: [
        { localizationKey: '1'.repeat(64), score: 1000, certainty: 'EXACT' },
        { localizationKey: 'f'.repeat(64), score: 800, certainty: 'FILE_ONLY' },
      ],
    });
    expect(d1).toBe(d2);
  });

  it('validates InvestigationEvidenceItemDto and InvestigationEvidenceEdgeDto schemas', () => {
    const item = InvestigationEvidenceItemDtoSchema.parse({
      id: '44444444-4444-4444-8444-444444444444',
      investigationId: invId,
      indexId: '55555555-5555-4555-8555-555555555555',
      generation: 1,
      evidenceKey: 'a'.repeat(64),
      itemKind: 'SYMBOL',
      factStatus: 'VERIFIED_PRESENT',
      attributionSummary: 'AMBIGUOUS_SEED',
      hopDistance: 0,
      relevanceScore: 600,
      label: 'AuthService.login',
      filePath: 'src/auth.ts',
      externalPackage: null,
      symbolId: symId,
      diagnosticId: null,
      fileOutcomeId: null,
      createdAt: new Date().toISOString(),
    });
    expect(item.factStatus).toBe('VERIFIED_PRESENT');

    const edge = InvestigationEvidenceEdgeDtoSchema.parse({
      id: '66666666-6666-4666-8666-666666666666',
      investigationId: invId,
      indexId: '55555555-5555-4555-8555-555555555555',
      generation: 1,
      edgeKey: 'b'.repeat(64),
      sourceItemId: item.id,
      targetItemId: item.id,
      relationType: 'CALLS',
      factStatus: 'VERIFIED_PRESENT',
      directionFromSeed: 'OUTGOING',
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'DIRECT_DECLARATION',
      hopDistance: 1,
      symbolEdgeId: 'c'.repeat(64),
      moduleEdgeId: null,
      createdAt: new Date().toISOString(),
    });
    expect(edge.relationType).toBe('CALLS');
  });

  it('validates read query bounds and cursor schemas', () => {
    expect(ListEvidenceItemsQuerySchema.parse({}).limit).toBe(50);
    expect(() => ListEvidenceItemsQuerySchema.parse({ limit: 0 })).toThrow();
    expect(() => ListEvidenceItemsQuerySchema.parse({ limit: 101 })).toThrow();
    expect(ListEvidenceEdgesQuerySchema.parse({ limit: '25' }).limit).toBe(25);
    expect(ListSymptomEvidenceQuerySchema.parse({ limit: '10' }).limit).toBe(10);

    const itemCursor = EvidenceItemCursorSchema.parse({
      v: 1,
      endpoint: 'EVIDENCE_ITEMS',
      investigationId: invId,
      filters: {
        itemKind: null,
        factStatus: null,
        attributionSummary: null,
        hopDistance: null,
      },
      hopDistance: 0,
      relevanceScore: 1000,
      evidenceKey: 'a'.repeat(64),
    });
    expect(itemCursor.endpoint).toBe('EVIDENCE_ITEMS');

    const edgeCursor = EvidenceEdgeCursorSchema.parse({
      v: 1,
      endpoint: 'EVIDENCE_EDGES',
      investigationId: invId,
      filters: {
        relationType: null,
        factStatus: null,
        directionFromSeed: null,
      },
      hopDistance: 1,
      edgeKey: 'b'.repeat(64),
    });
    expect(edgeCursor.endpoint).toBe('EVIDENCE_EDGES');

    const symCursor = SymptomEvidenceCursorSchema.parse({
      v: 1,
      endpoint: 'SYMPTOM_EVIDENCE',
      investigationId: invId,
      symptomId: '22222222-2222-4222-8222-222222222222',
      filters: {
        itemKind: null,
        factStatus: null,
      },
      hopDistance: 0,
      relevanceScore: 800,
      evidenceKey: 'c'.repeat(64),
    });
    expect(symCursor.endpoint).toBe('SYMPTOM_EVIDENCE');

    expect(() => EvidenceItemCursorSchema.parse({ ...itemCursor, extra: 'tampered' })).toThrow();
    expect(() =>
      EvidenceItemCursorSchema.parse({
        ...itemCursor,
        filters: { ...itemCursor.filters, extraFilter: true },
      }),
    ).toThrow();
    expect(() => EvidenceEdgeCursorSchema.parse({ ...edgeCursor, extra: 'tampered' })).toThrow();
    expect(() => SymptomEvidenceCursorSchema.parse({ ...symCursor, extra: 'tampered' })).toThrow();

    expect(() =>
      EvidenceItemCursorSchema.parse({ ...itemCursor, extra: 'tampered' }),
    ).toThrow();
    expect(() =>
      EvidenceItemCursorSchema.parse({
        ...itemCursor,
        filters: { ...itemCursor.filters, extraFilter: true },
      }),
    ).toThrow();
    expect(() =>
      EvidenceEdgeCursorSchema.parse({ ...edgeCursor, extra: 'tampered' }),
    ).toThrow();
    expect(() =>
      SymptomEvidenceCursorSchema.parse({ ...symCursor, extra: 'tampered' }),
    ).toThrow();
  });
});
