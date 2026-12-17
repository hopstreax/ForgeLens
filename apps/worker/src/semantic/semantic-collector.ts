import { computeCanonicalSymbolEdgeId, type ExtractedSemanticEdge } from '@forgelens/contracts';
import type { SemanticSubprocessDiagnostic } from './subprocess-contracts.js';

/**
 * Shared per-project semantic edge collector that enforces the per-file edge limit
 * across all edge kinds (`IMPORTS_SYMBOL`, `RE_EXPORTS_SYMBOL`, `CALLS`, `REFERENCES`,
 * `TYPE_REFERENCES`, `EXTENDS`, `IMPLEMENTS`) and deduplicates by canonical `edgeId`.
 */
export class SemanticEdgeCollector {
  private readonly maxEdgesPerFile: number;
  private readonly edges: ExtractedSemanticEdge[] = [];
  private readonly diagnostics: SemanticSubprocessDiagnostic[] = [];
  private readonly seenEdgeIds = new Set<string>();
  private readonly fileEdgeCounts = new Map<string, number>();
  private readonly truncatedFiles = new Set<string>();

  constructor(maxEdgesPerFile: number) {
    this.maxEdgesPerFile = maxEdgesPerFile;
  }

  get isTruncated(): boolean {
    return this.truncatedFiles.size > 0;
  }

  pushEdge(input: Omit<ExtractedSemanticEdge, 'edgeId' | 'semanticSource'>): boolean {
    if (this.truncatedFiles.has(input.sourceFilePath)) {
      return false;
    }

    const edgeId = computeCanonicalSymbolEdgeId({
      sourceFilePath: input.sourceFilePath,
      sourceSymbolId: input.sourceSymbolId,
      edgeKind: input.edgeKind,
      resolutionStatus: input.resolutionStatus,
      targetFilePath: input.targetFilePath,
      targetSymbolId: input.targetSymbolId,
      externalPackage: input.externalPackage,
      rawName: input.rawName,
      startLine: input.startLine,
      startColumn: input.startColumn,
      endLine: input.endLine,
      endColumn: input.endColumn,
    });

    if (this.seenEdgeIds.has(edgeId)) {
      return false;
    }

    const currentCount = this.fileEdgeCounts.get(input.sourceFilePath) ?? 0;
    if (currentCount >= this.maxEdgesPerFile) {
      this.truncatedFiles.add(input.sourceFilePath);
      this.diagnostics.push({
        filePath: input.sourceFilePath,
        severity: 'ERROR',
        code: 'SEMANTIC_EDGE_LIMIT_EXCEEDED',
        message: `Semantic edge count exceeded limit ${this.maxEdgesPerFile} in '${input.sourceFilePath}'`,
        startLine: input.startLine,
        startColumn: input.startColumn,
      });
      return false;
    }

    this.seenEdgeIds.add(edgeId);
    this.fileEdgeCounts.set(input.sourceFilePath, currentCount + 1);
    this.edges.push({
      ...input,
      edgeId,
      semanticSource: 'TS_COMPILER_API',
    });
    return true;
  }

  pushDiagnostic(diag: SemanticSubprocessDiagnostic): void {
    this.diagnostics.push(diag);
  }

  getEdges(): ExtractedSemanticEdge[] {
    return [...this.edges].sort((a, b) => {
      if (a.sourceFilePath !== b.sourceFilePath) {
        return a.sourceFilePath < b.sourceFilePath ? -1 : 1;
      }
      if (a.startLine !== b.startLine) return a.startLine - b.startLine;
      if (a.startColumn !== b.startColumn) return a.startColumn - b.startColumn;
      if (a.edgeKind !== b.edgeKind) return a.edgeKind < b.edgeKind ? -1 : 1;
      return a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0;
    });
  }

  getDiagnostics(): SemanticSubprocessDiagnostic[] {
    return [...this.diagnostics];
  }
}
