export interface SymbolSpan {
  symbolId: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface EnclosingSymbolSelection<T extends SymbolSpan> {
  candidates: T[];
  isAmbiguous: boolean;
}

function comparePositions(l1: number, c1: number, l2: number, c2: number): number {
  return l1 - l2 || c1 - c2;
}

/**
 * 1-based UTF-16 start-inclusive, end-exclusive point containment for precise (line, column) hints.
 */
export function spanContainsPoint(span: SymbolSpan, line: number, column: number): boolean {
  const afterStart =
    line > span.startLine || (line === span.startLine && column >= span.startColumn);
  const beforeEnd = line < span.endLine || (line === span.endLine && column < span.endColumn);
  return afterStart && beforeEnd;
}

/**
 * Line-interval intersection for line-only hints without inventing a column.
 * End-exclusive spans ending at (line, 1) consume 0 characters on `line` and are excluded.
 */
export function spanIntersectsLine(span: SymbolSpan, line: number): boolean {
  if (span.startLine > line) {
    return false;
  }
  return span.endLine > line || (span.endLine === line && span.endColumn > 1);
}

/**
 * Strict containment partial order: returns true iff `outer` strictly contains `inner`.
 */
export function strictlyContainsSpan(outer: SymbolSpan, inner: SymbolSpan): boolean {
  const startCmp = comparePositions(
    outer.startLine,
    outer.startColumn,
    inner.startLine,
    inner.startColumn,
  );
  const endCmp = comparePositions(inner.endLine, inner.endColumn, outer.endLine, outer.endColumn);
  return startCmp <= 0 && endCmp <= 0 && (startCmp < 0 || endCmp < 0);
}

/**
 * Strictly transitive presentation-order comparator for surviving innermost spans.
 */
export function comparePresentationOrder(a: SymbolSpan, b: SymbolSpan): number {
  const startLineDiff = b.startLine - a.startLine;
  if (startLineDiff !== 0) return startLineDiff;

  const startColDiff = b.startColumn - a.startColumn;
  if (startColDiff !== 0) return startColDiff;

  const endLineDiff = a.endLine - b.endLine;
  if (endLineDiff !== 0) return endLineDiff;

  const endColDiff = a.endColumn - b.endColumn;
  if (endColDiff !== 0) return endColDiff;

  if (a.symbolId < b.symbolId) return -1;
  if (a.symbolId > b.symbolId) return 1;
  return 0;
}

/**
 * Collects enclosing symbols using precise point containment or line-only intersection,
 * reduces to structurally innermost candidates via strict containment, preserves identical
 * or incomparable overlapping spans as ambiguity, and sorts with a transitive key.
 */
export function selectEnclosingSymbols<T extends SymbolSpan>(
  symbols: readonly T[],
  line: number,
  column: number | null,
): EnclosingSymbolSelection<T> {
  const enclosing = symbols.filter((s) =>
    column !== null ? spanContainsPoint(s, line, column) : spanIntersectsLine(s, line),
  );

  if (enclosing.length === 0) {
    return { candidates: [], isAmbiguous: false };
  }

  const innermost = enclosing.filter(
    (candidate) =>
      !enclosing.some((other) => other !== candidate && strictlyContainsSpan(candidate, other)),
  );

  innermost.sort(comparePresentationOrder);

  return {
    candidates: innermost,
    isAmbiguous: innermost.length > 1,
  };
}
