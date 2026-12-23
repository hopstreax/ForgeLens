import type {
  EvidenceDirection,
  EvidenceEdgeAlias,
  EvidenceItemAlias,
  EvidenceItemKind,
  EvidenceProvenanceRole,
  EvidenceRelationType,
  RepositoryFactStatus,
  SymptomAttributionCertainty,
} from '@forgelens/contracts';

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export interface HypothesisSelectionBudgets {
  maxSelectedItems: number;
  maxSelectedEdges: number;
  maxProvenancePerItem: number;
}

export const DEFAULT_HYPOTHESIS_SELECTION_BUDGETS: HypothesisSelectionBudgets = {
  maxSelectedItems: 120,
  maxSelectedEdges: 250,
  maxProvenancePerItem: 5,
};

export type HypothesisSelectionExhaustedBudget =
  'MAX_SELECTED_ITEMS' | 'MAX_SELECTED_EDGES' | 'MAX_PROVENANCE_PER_ITEM';

export interface SelectableEvidenceItem {
  id: string;
  evidenceKey: string;
  itemKind: EvidenceItemKind;
  factStatus: RepositoryFactStatus;
  attributionSummary: SymptomAttributionCertainty;
  hopDistance: number;
  relevanceScore: number;
  label: string;
  filePath: string | null;
  externalPackage: string | null;
  symbolId: string | null;
  diagnosticId: string | null;
  fileOutcomeId: string | null;
}

export interface SelectableEvidenceEdge {
  id: string;
  edgeKey: string;
  sourceItemId: string;
  targetItemId: string;
  relationType: EvidenceRelationType;
  factStatus: RepositoryFactStatus;
  directionFromSeed: EvidenceDirection;
  resolutionStatus: string | null;
  resolutionReason: string | null;
  hopDistance: number;
  symbolEdgeId: string | null;
  moduleEdgeId: string | null;
}

export interface SelectableEvidenceProvenance {
  id: string;
  evidenceItemId: string;
  symptomId: string;
  localizationId: string | null;
  provenanceKey: string;
  role: EvidenceProvenanceRole;
  attributionCertainty: SymptomAttributionCertainty;
  hopDistance: number;
}

export interface SelectHypothesisEvidenceInput {
  items: readonly SelectableEvidenceItem[];
  edges: readonly SelectableEvidenceEdge[];
  provenance: readonly SelectableEvidenceProvenance[];
}

export type SelectedEvidenceProvenance = SelectableEvidenceProvenance;

export interface SelectedEvidenceItem extends SelectableEvidenceItem {
  alias: EvidenceItemAlias;
  provenance: SelectedEvidenceProvenance[];
  totalProvenanceCount: number;
  provenanceTruncated: boolean;
}

export interface SelectedEvidenceEdge extends SelectableEvidenceEdge {
  alias: EvidenceEdgeAlias;
  sourceAlias: EvidenceItemAlias;
  targetAlias: EvidenceItemAlias;
  sourceItemKey: string;
  targetItemKey: string;
}

export interface HypothesisEvidenceSelectionResult {
  items: SelectedEvidenceItem[];
  edges: SelectedEvidenceEdge[];
  provenance: SelectedEvidenceProvenance[];
  selectionTruncated: boolean;
  itemsTruncated: boolean;
  edgesTruncated: boolean;
  provenanceTruncated: boolean;
  exhaustedBudgets: HypothesisSelectionExhaustedBudget[];
  summary: {
    totalInputItems: number;
    totalInputEdges: number;
    totalEligibleEdges: number;
    totalInputProvenance: number;
    selectedItemCount: number;
    selectedEdgeCount: number;
    selectedProvenanceCount: number;
    provenanceTruncatedItemCount: number;
  };
}

export class HypothesisSelectionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HypothesisSelectionError';
    this.code = code;
  }
}

const SEED_PRIORITY: Record<SymptomAttributionCertainty, number> = {
  EXACT_SEED: 3,
  FILE_SEED: 2,
  AMBIGUOUS_SEED: 1,
  TRAVERSAL_FROM_EXACT: 0,
  TRAVERSAL_FROM_AMBIGUOUS: 0,
  CONTEXT_ONLY: 0,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertNonEmptyId(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HypothesisSelectionError(
      'INVALID_EVIDENCE_IDENTITY',
      `${label} must be a non-empty identifier`,
    );
  }
}

function assertFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new HypothesisSelectionError(
      'INVALID_EVIDENCE_IDENTITY',
      `${label} must be a finite number`,
    );
  }
}

function assertValidSha256(value: string, label: string): void {
  if (!SHA256_HEX_REGEX.test(value)) {
    throw new HypothesisSelectionError(
      'INVALID_EVIDENCE_IDENTITY',
      `${label} must be a 64-character lowercase hex SHA-256 digest`,
    );
  }
}

function areEvidenceItemsEqual(a: SelectableEvidenceItem, b: SelectableEvidenceItem): boolean {
  return (
    a.id === b.id &&
    a.evidenceKey === b.evidenceKey &&
    a.itemKind === b.itemKind &&
    a.factStatus === b.factStatus &&
    a.attributionSummary === b.attributionSummary &&
    a.hopDistance === b.hopDistance &&
    a.relevanceScore === b.relevanceScore &&
    a.label === b.label &&
    a.filePath === b.filePath &&
    a.externalPackage === b.externalPackage &&
    a.symbolId === b.symbolId &&
    a.diagnosticId === b.diagnosticId &&
    a.fileOutcomeId === b.fileOutcomeId
  );
}

function areEvidenceEdgesEqual(a: SelectableEvidenceEdge, b: SelectableEvidenceEdge): boolean {
  return (
    a.id === b.id &&
    a.edgeKey === b.edgeKey &&
    a.sourceItemId === b.sourceItemId &&
    a.targetItemId === b.targetItemId &&
    a.relationType === b.relationType &&
    a.factStatus === b.factStatus &&
    a.directionFromSeed === b.directionFromSeed &&
    a.resolutionStatus === b.resolutionStatus &&
    a.resolutionReason === b.resolutionReason &&
    a.hopDistance === b.hopDistance &&
    a.symbolEdgeId === b.symbolEdgeId &&
    a.moduleEdgeId === b.moduleEdgeId
  );
}

function areEvidenceProvenanceEqual(
  a: SelectableEvidenceProvenance,
  b: SelectableEvidenceProvenance,
): boolean {
  return (
    a.id === b.id &&
    a.evidenceItemId === b.evidenceItemId &&
    a.symptomId === b.symptomId &&
    a.localizationId === b.localizationId &&
    a.provenanceKey === b.provenanceKey &&
    a.role === b.role &&
    a.attributionCertainty === b.attributionCertainty &&
    a.hopDistance === b.hopDistance
  );
}

function deduplicateByIdAndKey<T extends { id: string }>(
  records: readonly T[],
  getKey: (r: T) => string,
  validate: (r: T) => void,
  isEqual: (a: T, b: T) => boolean,
  kindLabel: string,
): T[] {
  const byId = new Map<string, T>();
  const byKey = new Map<string, T>();
  const unique: T[] = [];

  for (const rec of records) {
    validate(rec);
    const key = getKey(rec);

    const existingById = byId.get(rec.id);
    const existingByKey = byKey.get(key);

    if (existingById && getKey(existingById) !== key) {
      throw new HypothesisSelectionError(
        'CONFLICTING_EVIDENCE_IDENTITY',
        `Conflicting ${kindLabel} key for id ${rec.id}`,
      );
    }
    if (existingByKey && existingByKey.id !== rec.id) {
      throw new HypothesisSelectionError(
        'CONFLICTING_EVIDENCE_IDENTITY',
        `Conflicting ${kindLabel} id for key ${key}`,
      );
    }

    if (existingById) {
      if (!isEqual(existingById, rec)) {
        throw new HypothesisSelectionError(
          'CONFLICTING_EVIDENCE_IDENTITY',
          `Conflicting ${kindLabel} payload for id ${rec.id} and key ${key}`,
        );
      }
      continue;
    }

    byId.set(rec.id, rec);
    byKey.set(key, rec);
    unique.push(rec);
  }

  return unique;
}

/**
 * Deterministically selects bounded evidence items (E1..En), relationships (R1..Rm),
 * and per-item provenance records from a completed investigation's evidence graph.
 */
export function selectHypothesisEvidenceContext(
  input: SelectHypothesisEvidenceInput,
  budgets: Partial<HypothesisSelectionBudgets> = {},
): HypothesisEvidenceSelectionResult {
  const limits: HypothesisSelectionBudgets = {
    ...DEFAULT_HYPOTHESIS_SELECTION_BUDGETS,
    ...budgets,
  };

  if (
    !Number.isInteger(limits.maxSelectedItems) ||
    limits.maxSelectedItems < 1 ||
    !Number.isInteger(limits.maxSelectedEdges) ||
    limits.maxSelectedEdges < 0 ||
    !Number.isInteger(limits.maxProvenancePerItem) ||
    limits.maxProvenancePerItem < 0
  ) {
    throw new HypothesisSelectionError(
      'INVALID_SELECTION_BUDGETS',
      'Hypothesis selection budgets must be valid non-negative integers (maxSelectedItems >= 1)',
    );
  }

  const uniqueItems = deduplicateByIdAndKey(
    input.items,
    (i) => i.evidenceKey,
    (item) => {
      assertNonEmptyId(item.id, 'evidenceItem.id');
      assertValidSha256(item.evidenceKey, 'evidenceItem key');
      assertFiniteNumber(item.hopDistance, 'evidenceItem.hopDistance');
      assertFiniteNumber(item.relevanceScore, 'evidenceItem.relevanceScore');
    },
    areEvidenceItemsEqual,
    'evidenceItem',
  );
  const uniqueEdges = deduplicateByIdAndKey(
    input.edges,
    (e) => e.edgeKey,
    (edge) => {
      assertNonEmptyId(edge.id, 'evidenceEdge.id');
      assertNonEmptyId(edge.sourceItemId, 'evidenceEdge.sourceItemId');
      assertNonEmptyId(edge.targetItemId, 'evidenceEdge.targetItemId');
      assertValidSha256(edge.edgeKey, 'evidenceEdge key');
      assertFiniteNumber(edge.hopDistance, 'evidenceEdge.hopDistance');
    },
    areEvidenceEdgesEqual,
    'evidenceEdge',
  );
  const uniqueProvenance = deduplicateByIdAndKey(
    input.provenance,
    (p) => p.provenanceKey,
    (prov) => {
      assertNonEmptyId(prov.id, 'evidenceProvenance.id');
      assertNonEmptyId(prov.evidenceItemId, 'evidenceProvenance.evidenceItemId');
      assertNonEmptyId(prov.symptomId, 'evidenceProvenance.symptomId');
      assertValidSha256(prov.provenanceKey, 'evidenceProvenance key');
      assertFiniteNumber(prov.hopDistance, 'evidenceProvenance.hopDistance');
    },
    areEvidenceProvenanceEqual,
    'evidenceProvenance',
  );

  const allInputItemIds = new Set(uniqueItems.map((item) => item.id));
  for (const edge of uniqueEdges) {
    if (!allInputItemIds.has(edge.sourceItemId) || !allInputItemIds.has(edge.targetItemId)) {
      throw new HypothesisSelectionError(
        'MISSING_EVIDENCE_REFERENCE',
        `Evidence edge ${edge.id} references missing item`,
      );
    }
  }
  for (const prov of uniqueProvenance) {
    if (!allInputItemIds.has(prov.evidenceItemId)) {
      throw new HypothesisSelectionError(
        'MISSING_EVIDENCE_REFERENCE',
        `Evidence provenance ${prov.id} references missing item ${prov.evidenceItemId}`,
      );
    }
  }

  const sortedItems = [...uniqueItems].sort((a, b) => {
    const prioDiff = SEED_PRIORITY[b.attributionSummary] - SEED_PRIORITY[a.attributionSummary];
    if (prioDiff !== 0) return prioDiff;

    const hopDiff = a.hopDistance - b.hopDistance;
    if (hopDiff !== 0) return hopDiff;

    const scoreDiff = b.relevanceScore - a.relevanceScore;
    if (scoreDiff !== 0) return scoreDiff;

    return compareLex(a.evidenceKey, b.evidenceKey);
  });

  const itemsTruncated = sortedItems.length > limits.maxSelectedItems;
  const admittedRawItems = sortedItems.slice(0, limits.maxSelectedItems);

  const provByItemId = new Map<string, SelectableEvidenceProvenance[]>();
  for (const prov of uniqueProvenance) {
    const list = provByItemId.get(prov.evidenceItemId) ?? [];
    list.push({ ...prov });
    provByItemId.set(prov.evidenceItemId, list);
  }

  let provenanceTruncatedItemCount = 0;
  const selectedItemById = new Map<string, SelectedEvidenceItem>();
  const selectedProvenance: SelectedEvidenceProvenance[] = [];

  const selectedItems: SelectedEvidenceItem[] = admittedRawItems.map((item, idx) => {
    const alias = `E${idx + 1}` as EvidenceItemAlias;
    const rawProvs = provByItemId.get(item.id) ?? [];
    const sortedProvs = [...rawProvs].sort((a, b) => {
      const hopDiff = a.hopDistance - b.hopDistance;
      if (hopDiff !== 0) return hopDiff;
      return compareLex(a.provenanceKey, b.provenanceKey);
    });

    const itemProvTruncated = sortedProvs.length > limits.maxProvenancePerItem;
    if (itemProvTruncated) {
      provenanceTruncatedItemCount += 1;
    }

    const admittedProvs = sortedProvs.slice(0, limits.maxProvenancePerItem);
    for (const p of admittedProvs) {
      selectedProvenance.push(p);
    }

    const selected: SelectedEvidenceItem = {
      ...item,
      alias,
      provenance: admittedProvs,
      totalProvenanceCount: sortedProvs.length,
      provenanceTruncated: itemProvTruncated,
    };
    selectedItemById.set(item.id, selected);
    return selected;
  });

  const eligibleEdges = uniqueEdges.filter(
    (edge) => selectedItemById.has(edge.sourceItemId) && selectedItemById.has(edge.targetItemId),
  );

  const sortedEligibleEdges = [...eligibleEdges].sort((a, b) => {
    const hopDiff = a.hopDistance - b.hopDistance;
    if (hopDiff !== 0) return hopDiff;
    return compareLex(a.edgeKey, b.edgeKey);
  });

  const edgesTruncated = sortedEligibleEdges.length > limits.maxSelectedEdges;
  const admittedRawEdges = sortedEligibleEdges.slice(0, limits.maxSelectedEdges);

  const selectedEdges: SelectedEvidenceEdge[] = admittedRawEdges.map((edge, idx) => {
    const src = selectedItemById.get(edge.sourceItemId)!;
    const tgt = selectedItemById.get(edge.targetItemId)!;
    return {
      ...edge,
      alias: `R${idx + 1}` as EvidenceEdgeAlias,
      sourceAlias: src.alias,
      targetAlias: tgt.alias,
      sourceItemKey: src.evidenceKey,
      targetItemKey: tgt.evidenceKey,
    };
  });

  const provenanceTruncated = provenanceTruncatedItemCount > 0;
  const exhaustedBudgets: HypothesisSelectionExhaustedBudget[] = [];
  if (itemsTruncated) exhaustedBudgets.push('MAX_SELECTED_ITEMS');
  if (edgesTruncated) exhaustedBudgets.push('MAX_SELECTED_EDGES');
  if (provenanceTruncated) exhaustedBudgets.push('MAX_PROVENANCE_PER_ITEM');
  exhaustedBudgets.sort(compareLex);

  return {
    items: selectedItems,
    edges: selectedEdges,
    provenance: selectedProvenance,
    selectionTruncated: itemsTruncated || edgesTruncated,
    itemsTruncated,
    edgesTruncated,
    provenanceTruncated,
    exhaustedBudgets,
    summary: {
      totalInputItems: uniqueItems.length,
      totalInputEdges: uniqueEdges.length,
      totalEligibleEdges: sortedEligibleEdges.length,
      totalInputProvenance: uniqueProvenance.length,
      selectedItemCount: selectedItems.length,
      selectedEdgeCount: selectedEdges.length,
      selectedProvenanceCount: selectedProvenance.length,
      provenanceTruncatedItemCount,
    },
  };
}
