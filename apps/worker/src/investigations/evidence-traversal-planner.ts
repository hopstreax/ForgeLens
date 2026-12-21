import type { SymptomAttributionCertainty, SymbolEdgeKind } from '@forgelens/contracts';
import type {
  DiagnosticCursor,
  ModuleEdgeCursor,
  SymbolEdgeCursor,
} from './prisma-evidence-lookup.js';

export const ALL_SYMBOL_EDGE_KINDS: readonly SymbolEdgeKind[] = [
  'CALLS',
  'REFERENCES',
  'TYPE_REFERENCES',
  'EXTENDS',
  'IMPLEMENTS',
  'IMPORTS_SYMBOL',
  'RE_EXPORTS_SYMBOL',
];

export const HOP1_INCOMING_SYMBOL_EDGE_KINDS: readonly SymbolEdgeKind[] = [
  'CALLS',
  'EXTENDS',
  'IMPLEMENTS',
];

export type EvidenceTraversalTask =
  | {
      kind: 'SYMBOL_EDGE';
      hop: 0 | 1;
      symbolId: string;
      itemKey: string;
      direction: 'OUTGOING' | 'INCOMING';
      allowedEdgeKinds: readonly SymbolEdgeKind[];
      seedOrigin: 'EXACT' | 'AMBIGUOUS';
      remainingCap: number | null;
      cursor: SymbolEdgeCursor | null;
      symptomId: string;
      localizationId: string;
      seedScore: number;
    }
  | {
      kind: 'MODULE_EDGE';
      hop: 0 | 1;
      filePath: string;
      itemKey: string;
      direction: 'OUTGOING' | 'INCOMING';
      cursor: ModuleEdgeCursor | null;
      attributionCertainty: SymptomAttributionCertainty;
      symptomId: string;
      localizationId: string | null;
      seedScore: number;
    }
  | {
      kind: 'DIAGNOSTIC';
      hop: 0 | 1;
      filePath: string;
      itemKey: string;
      remainingCap: number;
      cursor: DiagnosticCursor | null;
      symptomId: string;
      localizationId: string | null;
      seedScore: number;
    };

export function getAllowedSymbolEdgeKinds(input: {
  hop: 0 | 1;
  seedOrigin: 'EXACT' | 'AMBIGUOUS';
  direction: 'OUTGOING' | 'INCOMING';
}): readonly SymbolEdgeKind[] {
  if (input.seedOrigin === 'AMBIGUOUS') {
    return input.direction === 'OUTGOING' ? ALL_SYMBOL_EDGE_KINDS : [];
  }
  if (input.hop === 0) {
    // Original exact localization seed at Hop 0: all 7 types in both directions
    return ALL_SYMBOL_EDGE_KINDS;
  }
  // Exact symbol reached at Hop 1: CALLS/EXTENDS/IMPLEMENTS both directions; others outgoing only
  return input.direction === 'OUTGOING' ? ALL_SYMBOL_EDGE_KINDS : HOP1_INCOMING_SYMBOL_EDGE_KINDS;
}

export class RoundRobinTaskQueue {
  private readonly queue: EvidenceTraversalTask[] = [];

  enqueue(task: EvidenceTraversalTask): void {
    this.queue.push(task);
  }

  enqueueMany(tasks: readonly EvidenceTraversalTask[]): void {
    for (const task of tasks) {
      this.queue.push(task);
    }
  }

  pop(): EvidenceTraversalTask | undefined {
    return this.queue.shift();
  }

  get length(): number {
    return this.queue.length;
  }
}
