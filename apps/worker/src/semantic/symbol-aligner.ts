import type { SemanticStructuralSymbolRef } from '@forgelens/contracts';
import ts from 'typescript';
import { classifyVirtualPath } from './path-utils.js';

export type SymbolAlignmentResult =
  | { status: 'MATCHED'; symbolId: string; filePath: string }
  | { status: 'AMBIGUOUS' }
  | { status: 'UNALIGNED' };

export interface Span1Based {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/**
 * Converts a TypeScript AST node's start/end offsets to canonical 1-based UTF-16 coordinates.
 */
export function getNodeSpan1Based(node: ts.Node, sourceFile: ts.SourceFile): Span1Based {
  const start = node.getStart(sourceFile);
  const end = node.getEnd();
  const s = sourceFile.getLineAndCharacterOfPosition(start);
  const e = sourceFile.getLineAndCharacterOfPosition(Math.max(start, end));
  return {
    startLine: s.line + 1,
    startColumn: s.character + 1,
    endLine: e.line + 1,
    endColumn: Math.max(s.character + 2, e.character + 1),
  };
}

function getDeclarationName(decl: ts.Declaration): string | null {
  const named = decl as ts.NamedDeclaration;
  if (named.name) {
    if (
      ts.isIdentifier(named.name) ||
      ts.isStringLiteral(named.name) ||
      ts.isNumericLiteral(named.name)
    ) {
      return named.name.text;
    }
    return named.name.getText();
  }
  if (ts.isExportAssignment(decl)) {
    return 'default';
  }
  return null;
}

function spanContains(outer: Span1Based, inner: Span1Based): boolean {
  const startsBefore =
    outer.startLine < inner.startLine ||
    (outer.startLine === inner.startLine && outer.startColumn <= inner.startColumn);
  const endsAfter =
    outer.endLine > inner.endLine ||
    (outer.endLine === inner.endLine && outer.endColumn >= inner.endColumn);
  return startsBefore && endsAfter;
}

export class StructuralSymbolIndex {
  private readonly byFile = new Map<string, SemanticStructuralSymbolRef[]>();

  constructor(symbols: readonly SemanticStructuralSymbolRef[]) {
    for (const sym of symbols) {
      const list = this.byFile.get(sym.filePath) ?? [];
      list.push(sym);
      this.byFile.set(sym.filePath, list);
    }
  }

  /**
   * Maps a resolved TypeScript declaration strictly to an existing Tree-sitter
   * `SemanticStructuralSymbolRef`. Never invents or guesses a `symbolId`.
   */
  alignDeclaration(decl: ts.Declaration): SymbolAlignmentResult {
    const sf = decl.getSourceFile();
    const classified = classifyVirtualPath(sf.fileName);
    if (classified.root !== 'REPO' || classified.repoPath.length === 0) {
      return { status: 'UNALIGNED' };
    }

    const filePath = classified.repoPath;
    const candidates = this.byFile.get(filePath);
    if (!candidates || candidates.length === 0) {
      return { status: 'UNALIGNED' };
    }

    const declSpan = getNodeSpan1Based(decl, sf);
    const declName = getDeclarationName(decl);

    // 1. Exact span match
    const exactMatches = candidates.filter(
      (c) =>
        c.startLine === declSpan.startLine &&
        c.startColumn === declSpan.startColumn &&
        c.endLine === declSpan.endLine &&
        c.endColumn === declSpan.endColumn &&
        (declName === null || c.name === declName),
    );
    if (exactMatches.length === 1) {
      return { status: 'MATCHED', symbolId: exactMatches[0]!.symbolId, filePath };
    }
    if (exactMatches.length > 1) {
      return { status: 'AMBIGUOUS' };
    }

    // 2. Named span containment match (e.g. `export function foo` vs `function foo` or `const x = ...`)
    if (declName !== null) {
      const nameAndSpanMatches = candidates.filter(
        (c) => c.name === declName && (spanContains(c, declSpan) || spanContains(declSpan, c)),
      );
      if (nameAndSpanMatches.length === 1) {
        return { status: 'MATCHED', symbolId: nameAndSpanMatches[0]!.symbolId, filePath };
      }
      if (nameAndSpanMatches.length > 1) {
        // Disambiguate by closest startLine
        const sameStartLine = nameAndSpanMatches.filter((c) => c.startLine === declSpan.startLine);
        if (sameStartLine.length === 1) {
          return { status: 'MATCHED', symbolId: sameStartLine[0]!.symbolId, filePath };
        }
        return { status: 'AMBIGUOUS' };
      }
    }

    return { status: 'UNALIGNED' };
  }

  /**
   * Finds the innermost structural symbol enclosing `(line, column)` in `filePath`,
   * or `null` for top-level module statements.
   */
  findEnclosingSymbolId(filePath: string, line: number, column: number): string | null {
    const candidates = this.byFile.get(filePath);
    if (!candidates) return null;

    const point: Span1Based = {
      startLine: line,
      startColumn: column,
      endLine: line,
      endColumn: column + 1,
    };

    const enclosing = candidates.filter((c) => spanContains(c, point));
    if (enclosing.length === 0) return null;

    enclosing.sort((a, b) => {
      const aLines = a.endLine - a.startLine;
      const bLines = b.endLine - b.startLine;
      if (aLines !== bLines) return aLines - bLines;
      return b.startColumn - a.startColumn;
    });
    return enclosing[0]!.symbolId;
  }
}
