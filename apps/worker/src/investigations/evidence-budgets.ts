import type { EvidenceExhaustedBudget } from '@forgelens/contracts';

export interface EvidenceBudgets {
  maxSeeds: number;
  maxDepth: number;
  maxAmbiguousSeedEdges: number;
  maxEdgesPerHopBatch: number;
  quantumPageSize: number;
  maxEvidenceItems: number;
  maxEvidenceEdges: number;
  maxEvidenceProvenance: number;
  maxModuleEdgesPerFile: number;
  maxDiagnosticsPerFile: number;
  maxDbRoundTrips: number;
}

export const DEFAULT_EVIDENCE_BUDGETS: EvidenceBudgets = {
  maxSeeds: 100,
  maxDepth: 2,
  maxAmbiguousSeedEdges: 10,
  maxEdgesPerHopBatch: 100,
  quantumPageSize: 25,
  maxEvidenceItems: 500,
  maxEvidenceEdges: 1_000,
  maxEvidenceProvenance: 5_000,
  maxModuleEdgesPerFile: 25,
  maxDiagnosticsPerFile: 20,
  maxDbRoundTrips: 100,
};

export interface EvidenceBudgetStats {
  ownershipRoundTrips: number;
  dbRoundTrips: number;
  retainedItems: number;
  retainedEdges: number;
  retainedProvenance: number;
  exhaustedBudgets: EvidenceExhaustedBudget[];
}

export type BudgetedQueryResult<T> =
  { ok: true; value: T } | { ok: false; exhaustedBudget: 'MAX_EVIDENCE_DB_ROUND_TRIPS' };

/**
 * Shared budget tracker for deterministic evidence graph construction.
 * Enforces hard DB round-trip, item, edge, and per-task caps before execution.
 */
export class EvidenceBudgetTracker {
  private ownershipRoundTrips = 0;
  private dbRoundTrips = 0;
  private retainedItems = 0;
  private retainedEdges = 0;
  private retainedProvenance = 0;
  private readonly exhaustedBudgets = new Set<EvidenceExhaustedBudget>();

  constructor(readonly limits: EvidenceBudgets = DEFAULT_EVIDENCE_BUDGETS) {}

  recordOwnershipQuery(): void {
    this.ownershipRoundTrips += 1;
  }

  hasRemainingRoundTrips(): boolean {
    return this.dbRoundTrips < this.limits.maxDbRoundTrips;
  }

  async runBudgetedQuery<T>(fn: () => Promise<T>): Promise<BudgetedQueryResult<T>> {
    if (this.dbRoundTrips >= this.limits.maxDbRoundTrips) {
      this.exhaustedBudgets.add('MAX_EVIDENCE_DB_ROUND_TRIPS');
      return { ok: false, exhaustedBudget: 'MAX_EVIDENCE_DB_ROUND_TRIPS' };
    }

    this.dbRoundTrips += 1;
    const value = await fn();
    return { ok: true, value };
  }

  markExhausted(budget: EvidenceExhaustedBudget): void {
    this.exhaustedBudgets.add(budget);
  }

  remainingItems(): number {
    return Math.max(0, this.limits.maxEvidenceItems - this.retainedItems);
  }

  remainingEdges(): number {
    return Math.max(0, this.limits.maxEvidenceEdges - this.retainedEdges);
  }

  canAddItem(): boolean {
    if (this.retainedItems >= this.limits.maxEvidenceItems) {
      this.exhaustedBudgets.add('MAX_EVIDENCE_ITEMS');
      return false;
    }
    return true;
  }

  recordAddedItem(): void {
    this.retainedItems += 1;
  }

  canAddEdge(): boolean {
    if (this.retainedEdges >= this.limits.maxEvidenceEdges) {
      this.exhaustedBudgets.add('MAX_EVIDENCE_EDGES');
      return false;
    }
    return true;
  }

  recordAddedEdge(): void {
    this.retainedEdges += 1;
  }

  canAddProvenance(): boolean {
    if (this.retainedProvenance >= this.limits.maxEvidenceProvenance) {
      this.exhaustedBudgets.add('MAX_EVIDENCE_PROVENANCE');
      return false;
    }
    return true;
  }

  recordAddedProvenance(): void {
    this.retainedProvenance += 1;
  }

  getStats(): EvidenceBudgetStats {
    return {
      ownershipRoundTrips: this.ownershipRoundTrips,
      dbRoundTrips: this.dbRoundTrips,
      retainedItems: this.retainedItems,
      retainedEdges: this.retainedEdges,
      retainedProvenance: this.retainedProvenance,
      exhaustedBudgets: [...this.exhaustedBudgets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    };
  }
}
