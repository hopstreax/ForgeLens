import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HYPOTHESIS_SELECTION_BUDGETS,
  HypothesisSelectionError,
  type SelectableEvidenceEdge,
  type SelectableEvidenceItem,
  type SelectableEvidenceProvenance,
  selectHypothesisEvidenceContext,
} from './evidence-selector.js';

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function makeItem(
  idx: number,
  overrides: Partial<SelectableEvidenceItem> = {},
): SelectableEvidenceItem {
  return {
    id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    evidenceKey: sha64(`item-${idx}`),
    itemKind: 'SYMBOL',
    factStatus: 'VERIFIED_PRESENT',
    attributionSummary: 'CONTEXT_ONLY',
    hopDistance: 1,
    relevanceScore: 500,
    label: `sym${idx}`,
    filePath: `src/f${idx}.ts`,
    externalPackage: null,
    symbolId: sha64(`sym-${idx}`),
    diagnosticId: null,
    fileOutcomeId: null,
    ...overrides,
  };
}

function makeEdge(
  idx: number,
  sourceItemId: string,
  targetItemId: string,
  overrides: Partial<SelectableEvidenceEdge> = {},
): SelectableEvidenceEdge {
  return {
    id: `10000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    edgeKey: sha64(`edge-${idx}`),
    sourceItemId,
    targetItemId,
    relationType: 'CALLS',
    factStatus: 'VERIFIED_PRESENT',
    directionFromSeed: 'OUTGOING',
    resolutionStatus: 'RESOLVED_INTERNAL',
    resolutionReason: null,
    hopDistance: 1,
    symbolEdgeId: sha64(`sym-edge-${idx}`),
    moduleEdgeId: null,
    ...overrides,
  };
}

function makeProv(
  idx: number,
  evidenceItemId: string,
  overrides: Partial<SelectableEvidenceProvenance> = {},
): SelectableEvidenceProvenance {
  return {
    id: `20000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    evidenceItemId,
    symptomId: '30000000-0000-4000-8000-000000000001',
    localizationId: null,
    provenanceKey: sha64(`prov-${idx}`),
    role: 'GRAPH_NEIGHBOR',
    attributionCertainty: 'TRAVERSAL_FROM_EXACT',
    hopDistance: 1,
    ...overrides,
  };
}

describe('selectHypothesisEvidenceContext', () => {
  it('handles an empty evidence graph deterministically', () => {
    const res = selectHypothesisEvidenceContext({ items: [], edges: [], provenance: [] });
    expect(res.items).toEqual([]);
    expect(res.edges).toEqual([]);
    expect(res.provenance).toEqual([]);
    expect(res.selectionTruncated).toBe(false);
    expect(res.itemsTruncated).toBe(false);
    expect(res.edgesTruncated).toBe(false);
    expect(res.provenanceTruncated).toBe(false);
    expect(res.exhaustedBudgets).toEqual([]);
    expect(res.summary.selectedItemCount).toBe(0);
  });

  it('orders seeds by EXACT_SEED > FILE_SEED > AMBIGUOUS_SEED, then non-seeds by hop ASC, score DESC, key ASC', () => {
    const nonSeedHighScore = makeItem(1, {
      attributionSummary: 'TRAVERSAL_FROM_EXACT',
      hopDistance: 0,
      relevanceScore: 999,
    });
    const ambSeed = makeItem(2, {
      attributionSummary: 'AMBIGUOUS_SEED',
      hopDistance: 0,
      relevanceScore: 600,
    });
    const fileSeed = makeItem(3, {
      attributionSummary: 'FILE_SEED',
      hopDistance: 0,
      relevanceScore: 800,
    });
    const exactSeed = makeItem(4, {
      attributionSummary: 'EXACT_SEED',
      hopDistance: 0,
      relevanceScore: 1000,
    });
    const tieA = makeItem(5, {
      evidenceKey: '1'.repeat(64),
      attributionSummary: 'CONTEXT_ONLY',
      hopDistance: 2,
      relevanceScore: 200,
    });
    const tieB = makeItem(6, {
      evidenceKey: '2'.repeat(64),
      attributionSummary: 'TRAVERSAL_FROM_AMBIGUOUS',
      hopDistance: 2,
      relevanceScore: 200,
    });

    const input = {
      items: [tieB, nonSeedHighScore, ambSeed, tieA, exactSeed, fileSeed],
      edges: [],
      provenance: [],
    };
    const res = selectHypothesisEvidenceContext(input);

    expect(res.items.map((i) => i.id)).toEqual([
      exactSeed.id,
      fileSeed.id,
      ambSeed.id,
      nonSeedHighScore.id,
      tieA.id,
      tieB.id,
    ]);
    expect(res.items.map((i) => i.alias)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
  });

  it('produces identical E# and R# aliases under shuffled input order and does not mutate inputs', () => {
    const items = [1, 2, 3, 4].map((i) =>
      makeItem(i, {
        attributionSummary: i === 1 ? 'EXACT_SEED' : 'TRAVERSAL_FROM_EXACT',
        hopDistance: i === 1 ? 0 : 1,
        relevanceScore: 1000 - i * 10,
      }),
    );
    const edges = [
      makeEdge(1, items[0]!.id, items[1]!.id, { hopDistance: 1 }),
      makeEdge(2, items[1]!.id, items[2]!.id, { hopDistance: 2 }),
      makeEdge(3, items[0]!.id, items[3]!.id, { hopDistance: 1 }),
    ];
    const provenance = [
      makeProv(1, items[0]!.id, { hopDistance: 0 }),
      makeProv(2, items[1]!.id, { hopDistance: 1 }),
    ];

    const frozenItems = Object.freeze(items.map((x) => Object.freeze({ ...x })));
    const frozenEdges = Object.freeze(edges.map((x) => Object.freeze({ ...x })));
    const frozenProv = Object.freeze(provenance.map((x) => Object.freeze({ ...x })));
    const r1 = selectHypothesisEvidenceContext({
      items: frozenItems,
      edges: frozenEdges,
      provenance: frozenProv,
    });
    const r2 = selectHypothesisEvidenceContext({
      items: [...items].reverse(),
      edges: [...edges].reverse(),
      provenance: [...provenance].reverse(),
    });

    expect(r1.items.map((i) => [i.alias, i.evidenceKey])).toEqual(
      r2.items.map((i) => [i.alias, i.evidenceKey]),
    );
    expect(r1.edges.map((e) => [e.alias, e.edgeKey, e.sourceAlias, e.targetAlias])).toEqual(
      r2.edges.map((e) => [e.alias, e.edgeKey, e.sourceAlias, e.targetAlias]),
    );
    expect(r1.provenance.map((p) => p.provenanceKey)).toEqual(
      r2.provenance.map((p) => p.provenanceKey),
    );
  });

  it('enforces exact 120-item, 250-edge, and 5-provenance-per-item default boundaries and endpoint filtering', () => {
    // 1. Exact default boundary (120 items, 250 edges, 5 prov/item -> no truncation)
    const items120 = Array.from({ length: 120 }, (_, i) =>
      makeItem(i + 1, { relevanceScore: 1000 - i }),
    );
    const edges250 = Array.from({ length: 250 }, (_, i) =>
      makeEdge(i + 1, items120[0]!.id, items120[(i % 119) + 1]!.id),
    );
    const prov5 = Array.from({ length: 5 }, (_, i) => makeProv(i + 1, items120[0]!.id));

    expect(DEFAULT_HYPOTHESIS_SELECTION_BUDGETS).toEqual({
      maxSelectedItems: 120,
      maxSelectedEdges: 250,
      maxProvenancePerItem: 5,
    });

    const exactRes = selectHypothesisEvidenceContext({
      items: items120,
      edges: edges250,
      provenance: prov5,
    });
    expect(exactRes.items).toHaveLength(120);
    expect(exactRes.edges).toHaveLength(250);
    expect(exactRes.provenance).toHaveLength(5);
    expect(exactRes.selectionTruncated).toBe(false);
    expect(exactRes.provenanceTruncated).toBe(false);

    // 2. Exceeding item, edge, and provenance caps + filtering edges with unselected endpoints
    const extraItem = makeItem(121, { relevanceScore: 1, hopDistance: 5 });
    const droppedEdge = makeEdge(251, items120[0]!.id, extraItem.id, { hopDistance: 0 });
    const extraEligibleEdge = makeEdge(252, items120[0]!.id, items120[1]!.id, { hopDistance: 9 });
    const extraProv = makeProv(6, items120[0]!.id, { hopDistance: 9 });

    const overRes = selectHypothesisEvidenceContext({
      items: [...items120, extraItem],
      edges: [...edges250, droppedEdge, extraEligibleEdge],
      provenance: [...prov5, extraProv],
    });
    expect(overRes.items).toHaveLength(120);
    expect(overRes.edges).toHaveLength(250);
    expect(overRes.edges.some((e) => e.id === droppedEdge.id)).toBe(false);
    expect(overRes.items[0]!.provenance).toHaveLength(5);
    expect(overRes.items[0]!.totalProvenanceCount).toBe(6);
    expect(overRes.items[0]!.provenanceTruncated).toBe(true);
    expect(overRes.itemsTruncated).toBe(true);
    expect(overRes.edgesTruncated).toBe(true);
    expect(overRes.provenanceTruncated).toBe(true);
    expect(overRes.selectionTruncated).toBe(true);
    expect(overRes.exhaustedBudgets).toEqual([
      'MAX_PROVENANCE_PER_ITEM',
      'MAX_SELECTED_EDGES',
      'MAX_SELECTED_ITEMS',
    ]);
  });

  it('deduplicates identical duplicates and rejects invalid or conflicting evidence identities', () => {
    const item = makeItem(1);
    const dupRes = selectHypothesisEvidenceContext({
      items: [item, { ...item }],
      edges: [],
      provenance: [],
    });
    expect(dupRes.items).toHaveLength(1);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [makeItem(1, { evidenceKey: 'bad-hex' })],
        edges: [],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [item, makeItem(2, { id: item.id, evidenceKey: sha64('different-key') })],
        edges: [],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [item, makeItem(2, { evidenceKey: item.evidenceKey })],
        edges: [],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);
  });

  it('deduplicates identical edges and provenance, and rejects conflicting payloads sharing (id, key)', () => {
    const itemA = makeItem(1);
    const itemB = makeItem(2);
    const edge = makeEdge(1, itemA.id, itemB.id);
    const prov = makeProv(1, itemA.id);

    const deduped = selectHypothesisEvidenceContext({
      items: [itemA, itemB],
      edges: [edge, { ...edge }],
      provenance: [prov, { ...prov }],
    });
    expect(deduped.edges).toHaveLength(1);
    expect(deduped.provenance).toHaveLength(1);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [itemA, { ...itemA, relevanceScore: itemA.relevanceScore + 1 }],
        edges: [],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [itemA, itemB],
        edges: [edge, { ...edge, hopDistance: edge.hopDistance + 1 }],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [itemA, itemB],
        edges: [],
        provenance: [prov, { ...prov, role: 'LOCALIZATION_SEED' }],
      }),
    ).toThrow(HypothesisSelectionError);
  });

  it('rejects empty/whitespace IDs, non-finite sort values, and invalid budgets', () => {
    const itemA = makeItem(1);
    const itemB = makeItem(2);
    const validEdge = makeEdge(1, itemA.id, itemB.id);
    const validProv = makeProv(1, itemA.id);

    for (const badId of ['', '   ', '\t\n']) {
      expect(() =>
        selectHypothesisEvidenceContext({
          items: [makeItem(1, { id: badId })],
          edges: [],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA, itemB],
          edges: [{ ...validEdge, id: badId }],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA, itemB],
          edges: [{ ...validEdge, sourceItemId: badId }],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA, itemB],
          edges: [{ ...validEdge, targetItemId: badId }],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA],
          edges: [],
          provenance: [{ ...validProv, id: badId }],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA],
          edges: [],
          provenance: [{ ...validProv, evidenceItemId: badId }],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA],
          edges: [],
          provenance: [{ ...validProv, symptomId: badId }],
        }),
      ).toThrow(HypothesisSelectionError);
    }

    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        selectHypothesisEvidenceContext({
          items: [makeItem(1, { hopDistance: badNum })],
          edges: [],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [makeItem(1, { relevanceScore: badNum })],
          edges: [],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA, itemB],
          edges: [{ ...validEdge, hopDistance: badNum }],
          provenance: [],
        }),
      ).toThrow(HypothesisSelectionError);

      expect(() =>
        selectHypothesisEvidenceContext({
          items: [itemA],
          edges: [],
          provenance: [{ ...validProv, hopDistance: badNum }],
        }),
      ).toThrow(HypothesisSelectionError);
    }

    for (const badBudgets of [
      { maxSelectedItems: 0 },
      { maxSelectedItems: -1 },
      { maxSelectedItems: 1.5 },
      { maxSelectedItems: Number.NaN },
      { maxSelectedItems: Number.POSITIVE_INFINITY },
      { maxSelectedEdges: -1 },
      { maxProvenancePerItem: -1 },
    ]) {
      expect(() =>
        selectHypothesisEvidenceContext({ items: [], edges: [], provenance: [] }, badBudgets),
      ).toThrow(HypothesisSelectionError);
    }
  });

  it('rejects dangling references while safely ignoring budget-excluded item references', () => {
    const kept = makeItem(1, { attributionSummary: 'EXACT_SEED', hopDistance: 0 });
    const excluded = makeItem(2, { attributionSummary: 'CONTEXT_ONLY', hopDistance: 5 });
    const excludedEdge = makeEdge(1, kept.id, excluded.id);
    const excludedProv = makeProv(1, excluded.id);

    const res = selectHypothesisEvidenceContext(
      {
        items: [kept, excluded],
        edges: [excludedEdge],
        provenance: [excludedProv],
      },
      { maxSelectedItems: 1, maxProvenancePerItem: 1 },
    );
    expect(res.items.map((i) => i.id)).toEqual([kept.id]);
    expect(res.edges).toEqual([]);
    expect(res.provenance).toEqual([]);
    expect(res.provenanceTruncated).toBe(false);
    expect(res.exhaustedBudgets).toEqual(['MAX_SELECTED_ITEMS']);

    const missingId = '99999999-9999-4999-8999-999999999999';
    expect(() =>
      selectHypothesisEvidenceContext({
        items: [kept],
        edges: [makeEdge(2, kept.id, missingId)],
        provenance: [],
      }),
    ).toThrow(HypothesisSelectionError);

    expect(() =>
      selectHypothesisEvidenceContext({
        items: [kept],
        edges: [],
        provenance: [makeProv(2, missingId)],
      }),
    ).toThrow(HypothesisSelectionError);
  });

  it('orders provenance per item, isolates per-item budgets, and breaks ties on edges and same-tier seeds', () => {
    const seedA = makeItem(1, {
      attributionSummary: 'EXACT_SEED',
      hopDistance: 0,
      relevanceScore: 900,
      evidenceKey: 'b'.repeat(64),
    });
    const seedB = makeItem(2, {
      attributionSummary: 'EXACT_SEED',
      hopDistance: 0,
      relevanceScore: 900,
      evidenceKey: 'a'.repeat(64),
    });
    const seedC = makeItem(3, {
      attributionSummary: 'EXACT_SEED',
      hopDistance: 0,
      relevanceScore: 950,
      evidenceKey: 'c'.repeat(64),
    });
    const excluded = makeItem(4, {
      attributionSummary: 'CONTEXT_ONLY',
      hopDistance: 4,
      relevanceScore: 100,
    });

    const provsSeedC = [
      makeProv(1, seedC.id, { hopDistance: 2, provenanceKey: 'a'.repeat(64) }),
      makeProv(2, seedC.id, { hopDistance: 0, provenanceKey: 'c'.repeat(64) }),
      makeProv(3, seedC.id, { hopDistance: 0, provenanceKey: 'b'.repeat(64) }),
      makeProv(4, seedC.id, { hopDistance: 1, provenanceKey: 'd'.repeat(64) }),
    ];
    const provSeedB = makeProv(5, seedB.id, { hopDistance: 0 });
    const provExcluded = [
      makeProv(6, excluded.id, { hopDistance: 0 }),
      makeProv(7, excluded.id, { hopDistance: 1 }),
      makeProv(8, excluded.id, { hopDistance: 2 }),
    ];

    const edge1 = makeEdge(1, seedC.id, seedB.id, { hopDistance: 1, edgeKey: 'd'.repeat(64) });
    const edge2 = makeEdge(2, seedC.id, seedA.id, { hopDistance: 1, edgeKey: 'a'.repeat(64) });
    const edge3 = makeEdge(3, seedB.id, seedA.id, { hopDistance: 2, edgeKey: '0'.repeat(64) });

    const res = selectHypothesisEvidenceContext(
      {
        items: [seedA, seedB, seedC, excluded],
        edges: [edge1, edge2, edge3],
        provenance: [...provsSeedC, provSeedB, ...provExcluded],
      },
      { maxSelectedItems: 3, maxSelectedEdges: 2, maxProvenancePerItem: 2 },
    );

    expect(res.items.map((i) => i.id)).toEqual([seedC.id, seedB.id, seedA.id]);
    expect(res.items[0]!.provenance.map((p) => p.provenanceKey)).toEqual([
      'b'.repeat(64),
      'c'.repeat(64),
    ]);
    expect(res.items[0]!.totalProvenanceCount).toBe(4);
    expect(res.items[0]!.provenanceTruncated).toBe(true);
    expect(res.items[1]!.provenance).toHaveLength(1);
    expect(res.items[1]!.provenanceTruncated).toBe(false);
    expect(res.summary.provenanceTruncatedItemCount).toBe(1);
    expect(res.edges.map((e) => e.edgeKey)).toEqual(['a'.repeat(64), 'd'.repeat(64)]);
    expect(res.edges.map((e) => e.alias)).toEqual(['R1', 'R2']);
  });
});
