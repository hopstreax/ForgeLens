import {
  computeEvidenceBuildDigest,
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
  EVIDENCE_BUILDER_VERSION,
  type LocalizationCertainty,
  type RepositoryFactStatus,
  type SymptomAttributionCertainty,
} from '@forgelens/contracts';

export {
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
  EVIDENCE_BUILDER_VERSION,
};

export interface EvidenceSeedInput {
  localizationId: string;
  symptomId: string;
  symptomOrdinal: number;
  localizationKey: string;
  symbolId: string | null;
  filePath: string;
  startLine: number | null;
  startColumn: number | null;
  score: number;
  certainty: LocalizationCertainty;
}

const SEED_CERTAINTY_PRIORITY: Record<LocalizationCertainty, number> = {
  EXACT: 3,
  FILE_ONLY: 2,
  AMBIGUOUS: 1,
};

export function sortEvidenceSeedsDeterministically<T extends EvidenceSeedInput>(
  seeds: readonly T[],
): T[] {
  return [...seeds].sort((a, b) => {
    const certDiff = SEED_CERTAINTY_PRIORITY[b.certainty] - SEED_CERTAINTY_PRIORITY[a.certainty];
    if (certDiff !== 0) return certDiff;

    const scoreDiff = b.score - a.score;
    if (scoreDiff !== 0) return scoreDiff;

    const ordDiff = a.symptomOrdinal - b.symptomOrdinal;
    if (ordDiff !== 0) return ordDiff;

    const pathDiff = a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0;
    if (pathDiff !== 0) return pathDiff;

    const lineA = a.startLine ?? Number.MAX_SAFE_INTEGER;
    const lineB = b.startLine ?? Number.MAX_SAFE_INTEGER;
    if (lineA !== lineB) return lineA - lineB;

    return a.localizationKey < b.localizationKey
      ? -1
      : a.localizationKey > b.localizationKey
        ? 1
        : 0;
  });
}

const ATTRIBUTION_CERTAINTY_RANK: Record<SymptomAttributionCertainty, number> = {
  EXACT_SEED: 6,
  FILE_SEED: 5,
  AMBIGUOUS_SEED: 4,
  TRAVERSAL_FROM_EXACT: 3,
  TRAVERSAL_FROM_AMBIGUOUS: 2,
  CONTEXT_ONLY: 1,
};

export function pickStrongerAttributionCertainty(
  a: SymptomAttributionCertainty,
  b: SymptomAttributionCertainty,
): SymptomAttributionCertainty {
  return ATTRIBUTION_CERTAINTY_RANK[a] >= ATTRIBUTION_CERTAINTY_RANK[b] ? a : b;
}

const FACT_STATUS_RANK: Record<RepositoryFactStatus, number> = {
  VERIFIED_PRESENT: 4,
  EXTERNAL_TARGET: 3,
  UNRESOLVED_TARGET: 2,
  PARTIAL_ANALYSIS: 1,
};

/**
 * Ensures an independently verified repository fact (VERIFIED_PRESENT) is never downgraded
 * by partial analysis or sibling incomplete outcomes.
 */
export function mergeRepositoryFactStatus(
  existing: RepositoryFactStatus,
  incoming: RepositoryFactStatus,
): RepositoryFactStatus {
  return FACT_STATUS_RANK[existing] >= FACT_STATUS_RANK[incoming] ? existing : incoming;
}

export function seedCertaintyToAttribution(
  certainty: LocalizationCertainty,
): SymptomAttributionCertainty {
  switch (certainty) {
    case 'EXACT':
      return 'EXACT_SEED';
    case 'FILE_ONLY':
      return 'FILE_SEED';
    case 'AMBIGUOUS':
      return 'AMBIGUOUS_SEED';
  }
}

export function computeEvidenceRelevanceScore(input: {
  attributionCertainty: SymptomAttributionCertainty;
  hopDistance: number;
  seedScore?: number;
}): number {
  const baseByCertainty: Record<SymptomAttributionCertainty, number> = {
    EXACT_SEED: 1_000,
    FILE_SEED: 800,
    AMBIGUOUS_SEED: 600,
    TRAVERSAL_FROM_EXACT: 500,
    TRAVERSAL_FROM_AMBIGUOUS: 300,
    CONTEXT_ONLY: 200,
  };
  const hopPenalty = Math.max(0, input.hopDistance) * 100;
  const seedBonus = Math.min(200, Math.max(0, Math.floor((input.seedScore ?? 0) / 10)));
  return Math.max(0, baseByCertainty[input.attributionCertainty] + seedBonus - hopPenalty);
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = canonicalizeJsonValue(v);
    }
    return out;
  }
  return value;
}

export function computeCanonicalEvidenceBuildDigest(input: {
  effectiveVersionHash: string | null;
  analyzerVersion: string;
  config: Record<string, unknown>;
  localizations: ReadonlyArray<{
    localizationKey: string;
    score: number;
    certainty: LocalizationCertainty;
  }>;
}): string {
  return computeEvidenceBuildDigest({
    builderVersion: EVIDENCE_BUILDER_VERSION,
    effectiveVersionHash: input.effectiveVersionHash,
    analyzerVersion: input.analyzerVersion,
    config: canonicalizeJsonValue(input.config) as Record<string, unknown>,
    localizations: input.localizations,
  });
}
