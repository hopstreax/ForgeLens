import { createHash } from 'node:crypto';
import type {
  AnalyzeConfigFile,
  AnalyzeResourceLimits,
  AnalyzeSourceFile,
  ExtractedSymbol,
  SupportedSourceLanguage,
} from '@forgelens/contracts';

export interface BatchDigestInput {
  contractVersion: string;
  analyzerVersion: string;
  effectiveVersionHash: string;
  enableCompilerEnrichment: boolean;
  limits: AnalyzeResourceLimits;
  files: ReadonlyArray<Pick<AnalyzeSourceFile, 'path' | 'objectSha' | 'language'>>;
  configFiles: ReadonlyArray<Pick<AnalyzeConfigFile, 'path' | 'objectSha'>>;
}

/**
 * Computes a deterministic SHA-256 digest over all analysis-output-affecting inputs.
 * Intentionally excludes job/delivery metadata (indexId, generation, revisionId,
 * commitSha, outboxEventId, claimToken).
 */
export function computeBatchDigest(input: BatchDigestInput): string {
  const sortedFiles = [...input.files]
    .map((f) => [f.path, f.objectSha, f.language] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1].localeCompare(b[1])));

  const sortedConfigFiles = [...input.configFiles]
    .map((c) => [c.path, c.objectSha] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1].localeCompare(b[1])));

  const canonical = JSON.stringify([
    input.contractVersion,
    input.analyzerVersion,
    input.effectiveVersionHash,
    input.enableCompilerEnrichment,
    [
      input.limits.parseTimeoutMs,
      input.limits.compilerTimeoutMs,
      input.limits.maxFileBytes,
      input.limits.maxAstNodes,
      input.limits.compilerMaxOldSpaceMb,
    ],
    sortedFiles,
    sortedConfigFiles,
  ]);

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface PlannableSourceFile extends AnalyzeSourceFile {
  byteLength: number;
}

/**
 * Groups source files sorted deterministically by path into bounded batches.
 * A single file whose byteLength exceeds maxBytes is emitted alone so the processor
 * can handle its size violation explicitly without splitting source text.
 */
export function buildBoundedBatches(
  files: readonly PlannableSourceFile[],
  limits: { maxFiles: number; maxBytes: number },
): PlannableSourceFile[][] {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const batches: PlannableSourceFile[][] = [];
  let current: PlannableSourceFile[] = [];
  let currentBytes = 0;

  for (const file of sorted) {
    const wouldExceedCount = current.length >= limits.maxFiles;
    const wouldExceedBytes = current.length > 0 && currentBytes + file.byteLength > limits.maxBytes;

    if (wouldExceedCount || wouldExceedBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(file);
    currentBytes += file.byteLength;

    if (file.byteLength > limits.maxBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

/**
 * Deterministically splits a multi-file batch into two non-empty sub-batches.
 * Callers must check `files.length > 1` before splitting.
 */
export function splitBatchDeterministically<T>(files: readonly T[]): [T[], T[]] {
  if (files.length < 2) {
    throw new Error('Cannot split a batch with fewer than 2 files');
  }
  const mid = Math.ceil(files.length / 2);
  return [files.slice(0, mid), files.slice(mid)];
}

/**
 * Orders extracted symbols so every parent symbol appears before any child referencing it.
 * Detects missing parents and cycles before database insertion so PostgreSQL's composite
 * self-referential FK is never violated.
 */
export function orderSymbolsParentsFirst(symbols: readonly ExtractedSymbol[]): ExtractedSymbol[] {
  const byId = new Map<string, ExtractedSymbol>();
  for (const sym of symbols) {
    if (byId.has(sym.symbolId)) {
      throw new Error(`Duplicate symbolId '${sym.symbolId}' in analyzer response batch`);
    }
    byId.set(sym.symbolId, sym);
  }

  const ordered: ExtractedSymbol[] = [];
  const state = new Map<string, 'visiting' | 'visited'>();

  const visit = (sym: ExtractedSymbol) => {
    const s = state.get(sym.symbolId);
    if (s === 'visited') return;
    if (s === 'visiting') {
      throw new Error(`Cycle detected in symbol parent hierarchy at '${sym.symbolId}'`);
    }
    state.set(sym.symbolId, 'visiting');
    if (sym.parentSymbolId !== null) {
      const parent = byId.get(sym.parentSymbolId);
      if (parent) {
        visit(parent);
      }
    }
    state.set(sym.symbolId, 'visited');
    ordered.push(sym);
  };

  for (const sym of symbols) {
    visit(sym);
  }
  return ordered;
}

/**
 * Reserved integer slot stride per root batch so binary split-tree nodes map to
 * collision-free deterministic `batchIndex` values without decrementing or reusing indices.
 * With max 50 files per root batch, binary split depth is at most 6 (<= 127 heap nodes).
 */
export const BATCH_SPLIT_STRIDE = 1024;

export function computeSplitBatchIndex(rootIndex: number, nodeIndex: number): number {
  if (!Number.isInteger(rootIndex) || rootIndex < 0) {
    throw new Error(`Invalid root batch index: ${rootIndex}`);
  }
  if (!Number.isInteger(nodeIndex) || nodeIndex < 1 || nodeIndex >= BATCH_SPLIT_STRIDE) {
    throw new Error(
      `Split-tree node index ${nodeIndex} exceeds maximum stride ${BATCH_SPLIT_STRIDE}`,
    );
  }
  return rootIndex * BATCH_SPLIT_STRIDE + nodeIndex;
}

export function getRootBatchStrideRange(rootIndex: number): { start: number; end: number } {
  return {
    start: rootIndex * BATCH_SPLIT_STRIDE + 1,
    end: (rootIndex + 1) * BATCH_SPLIT_STRIDE - 1,
  };
}

/**
 * Returns true if `candidateNode` is a proper descendant of `ancestorNode` in a binary heap
 * split tree (where children of `n` are `2n` and `2n + 1`).
 */
export function isProperDescendantNode(ancestorNode: number, candidateNode: number): boolean {
  let current = candidateNode;
  while (current > ancestorNode) {
    current = Math.floor(current / 2);
  }
  return current === ancestorNode && candidateNode > ancestorNode;
}

/**
 * Checks whether any already-persisted batch index within the same root batch stride
 * conflicts structurally with `nodeIndex` (either an ancestor or a descendant exists).
 */
export function findSplitTreeConflict(
  existingBatchIndices: readonly number[],
  rootIndex: number,
  nodeIndex: number,
): { hasAncestor: boolean; hasDescendant: boolean; conflictBatchIndex: number | null } {
  const base = rootIndex * BATCH_SPLIT_STRIDE;
  let hasAncestor = false;
  let hasDescendant = false;
  let conflictBatchIndex: number | null = null;

  for (const existingBatchIndex of existingBatchIndices) {
    const existingNode = existingBatchIndex - base;
    if (existingNode < 1 || existingNode >= BATCH_SPLIT_STRIDE || existingNode === nodeIndex) {
      continue;
    }
    if (isProperDescendantNode(existingNode, nodeIndex)) {
      hasAncestor = true;
      conflictBatchIndex ??= existingBatchIndex;
    } else if (isProperDescendantNode(nodeIndex, existingNode)) {
      hasDescendant = true;
      conflictBatchIndex ??= existingBatchIndex;
    }
  }

  return { hasAncestor, hasDescendant, conflictBatchIndex };
}

export function isSupportedLanguage(lang: string | null): lang is SupportedSourceLanguage {
  return lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx';
}
