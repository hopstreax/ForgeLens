import { createHash } from 'node:crypto';
import {
  MAX_LOCALIZATIONS_PER_INVESTIGATION,
  MAX_LOCALIZATIONS_PER_SYMPTOM,
} from '@forgelens/contracts';
import { describe, expect, it } from 'vitest';
import { localizeInvestigationSymptoms } from './localization-engine.js';
import {
  type AncestorSymbolRecord,
  type IndexedFileRecord,
  type IndexedSymbolRecord,
  LocalizationCancelledError,
  type LocalizationLookupPort,
  type PinnedLocalizationScope,
} from './prisma-localization-lookup.js';
import { selectEnclosingSymbols, spanContainsPoint, spanIntersectsLine } from './span-selector.js';
import { extractSymptomTokens } from './token-extractor.js';

function symId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function makeScope(): PinnedLocalizationScope {
  return {
    investigationId: 'inv-1',
    indexId: 'idx-1',
    generationId: 'gen-1',
    generation: 2,
    inventoryId: 'invn-1',
    inventoryGeneration: 1,
  };
}

function makeMockLookup(data: {
  files?: IndexedFileRecord[];
  symbols?: IndexedSymbolRecord[];
  ancestors?: AncestorSymbolRecord[];
  onQuery?: (kind: string, key: string, limit: number) => void;
}): LocalizationLookupPort {
  const files = [...(data.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
  const symbols = [...(data.symbols ?? [])].sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.startLine - b.startLine ||
      a.symbolId.localeCompare(b.symbolId),
  );
  const ancestorMap = new Map<string, AncestorSymbolRecord>();
  for (const s of symbols) {
    ancestorMap.set(s.symbolId, {
      symbolId: s.symbolId,
      name: s.name,
      parentSymbolId: s.parentSymbolId,
    });
  }
  for (const a of data.ancestors ?? []) {
    ancestorMap.set(a.symbolId, a);
  }

  const scope = makeScope();

  return {
    async verifyOwnershipAndScope() {
      return scope;
    },
    async findExactFile(_scope, filePath) {
      data.onQuery?.('EXACT_FILE', filePath, 1);
      return files.find((f) => f.path === filePath) ?? null;
    },
    async findSuffixFilesPage(_scope, { suffix, limit, cursorPath }) {
      data.onQuery?.('SUFFIX_FILE', suffix, limit);
      const matching = files.filter(
        (f) => f.path.endsWith(`/${suffix}`) && (cursorPath === null || f.path > cursorPath),
      );
      const hasMore = matching.length > limit;
      const items = hasMore ? matching.slice(0, limit) : matching;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last ? last.path : cursorPath,
      };
    },
    async findSymbolsInFileLinesPage(_scope, { filePath, minLine, maxLine, limit, cursor }) {
      data.onQuery?.('FILE_LINE', filePath, limit);
      const matching = symbols
        .filter(
          (s) =>
            s.filePath === filePath &&
            s.startLine <= maxLine &&
            s.endLine >= minLine &&
            (cursor === null ||
              s.startLine > cursor.startLine ||
              (s.startLine === cursor.startLine && s.symbolId > cursor.symbolId)),
        )
        .sort((a, b) => a.startLine - b.startLine || a.symbolId.localeCompare(b.symbolId));
      const hasMore = matching.length > limit;
      const items = hasMore ? matching.slice(0, limit) : matching;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last ? { startLine: last.startLine, symbolId: last.symbolId } : cursor,
      };
    },
    async findSymbolsByNamePage(_scope, { name, limit, cursor }) {
      data.onQuery?.('SYMBOL_NAME', name, limit);
      const matching = symbols.filter(
        (s) =>
          s.name === name &&
          (cursor === null ||
            s.filePath > cursor.filePath ||
            (s.filePath === cursor.filePath && s.startLine > cursor.startLine) ||
            (s.filePath === cursor.filePath &&
              s.startLine === cursor.startLine &&
              s.symbolId > cursor.symbolId)),
      );
      const hasMore = matching.length > limit;
      const items = hasMore ? matching.slice(0, limit) : matching;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? { filePath: last.filePath, startLine: last.startLine, symbolId: last.symbolId }
          : cursor,
      };
    },
    async findAncestorSymbolsByIds(_scope, symbolIds) {
      data.onQuery?.('ANCESTOR', symbolIds.join(','), symbolIds.length);
      return symbolIds
        .map((id) => ancestorMap.get(id))
        .filter((r): r is AncestorSymbolRecord => r !== undefined);
    },
  };
}

describe('token-extractor', () => {
  it('extracts stack traces, #L anchors, git diff paths, qualified names, and filters unsafe/zero hints', () => {
    const tokens = extractSymptomTokens(
      [
        'TypeError at a/src/auth/verify.ts:42:10',
        'See b/src/db/pool.ts#L15C3 and File "src/py/handler.py", line 8',
        'Failed in AuthService.verifyToken and pkg::Session::refresh',
        'Ignore ../etc/passwd:10 and C:\\secret\\file.ts:5 and zero.ts:0:0',
      ].join('\n'),
    );

    expect(tokens.fileLineHints).toEqual([
      {
        rawToken: 'a/src/auth/verify.ts:42:10',
        normalizedPath: 'src/auth/verify.ts',
        line: 42,
        column: 10,
      },
      {
        rawToken: 'b/src/db/pool.ts#L15C3',
        normalizedPath: 'src/db/pool.ts',
        line: 15,
        column: 3,
      },
      {
        rawToken: 'File "src/py/handler.py", line 8',
        normalizedPath: 'src/py/handler.py',
        line: 8,
        column: null,
      },
    ]);
    expect(tokens.pathTokens.map((p) => p.normalizedPath)).toEqual([
      'src/auth/verify.ts',
      'src/db/pool.ts',
      'src/py/handler.py',
      'zero.ts',
    ]);
    expect(tokens.qualifiedNames.map((q) => q.canonicalQualifiedName)).toEqual([
      'AuthService.verifyToken',
      'pkg.Session.refresh',
    ]);
    expect(tokens.symbolNames.map((s) => s.name)).toContain('verifyToken');
    expect(tokens.symbolNames.map((s) => s.name)).toContain('refresh');
    expect(tokens.symbolNames.map((s) => s.name)).not.toContain('TypeError');
  });
});

describe('span-selector boundary semantics', () => {
  it('handles the 5 mandatory line-only and precise column boundary cases', () => {
    // 1. Multiline symbol (10,1) -> (20,2) with line-only hint line=15
    const multiLine = {
      symbolId: symId('multi'),
      startLine: 10,
      startColumn: 1,
      endLine: 20,
      endColumn: 2,
    };
    expect(spanIntersectsLine(multiLine, 15)).toBe(true);

    // 2. Symbol ending at column 1 on hinted line (10,1) -> (15,1) with line-only hint line=15
    const endsAtCol1 = {
      symbolId: symId('end-col1'),
      startLine: 10,
      startColumn: 1,
      endLine: 15,
      endColumn: 1,
    };
    expect(spanIntersectsLine(endsAtCol1, 15)).toBe(false);

    // 3. Symbol starting on hinted line (15,5) -> (18,2) with line-only hint line=15
    const startsOnLine = {
      symbolId: symId('start-line'),
      startLine: 15,
      startColumn: 5,
      endLine: 18,
      endColumn: 2,
    };
    expect(spanIntersectsLine(startsOnLine, 15)).toBe(true);

    // 4. Precise column hint at exclusive end boundary (15,5) -> (15,20), hint (15, 20)
    const singleLine = {
      symbolId: symId('single'),
      startLine: 15,
      startColumn: 5,
      endLine: 15,
      endColumn: 20,
    };
    expect(spanContainsPoint(singleLine, 15, 20)).toBe(false);

    // 5. Precise column hint at inclusive start boundary (15,5) -> (15,20), hint (15, 5)
    expect(spanContainsPoint(singleLine, 15, 5)).toBe(true);
  });

  it('selects strictly innermost symbol even when outer has endColumn < startColumn, and preserves identical/overlapping spans as AMBIGUOUS', () => {
    const outer = {
      symbolId: symId('outer'),
      startLine: 5,
      startColumn: 40,
      endLine: 25,
      endColumn: 2,
    };
    const inner = {
      symbolId: symId('inner'),
      startLine: 12,
      startColumn: 3,
      endLine: 14,
      endColumn: 5,
    };
    const nested = selectEnclosingSymbols([outer, inner], 13, null);
    expect(nested.isAmbiguous).toBe(false);
    expect(nested.candidates.map((c) => c.symbolId)).toEqual([inner.symbolId]);

    const overloadA = {
      symbolId: symId('overloadA'),
      startLine: 12,
      startColumn: 3,
      endLine: 14,
      endColumn: 5,
    };
    const overloadB = {
      symbolId: symId('overloadB'),
      startLine: 12,
      startColumn: 3,
      endLine: 14,
      endColumn: 5,
    };
    const identical = selectEnclosingSymbols([outer, overloadA, overloadB], 13, null);
    expect(identical.isAmbiguous).toBe(true);
    expect(identical.candidates).toHaveLength(2);
  });
});

describe('localization-engine semantics', () => {
  const baseInput = {
    investigationId: 'inv-1',
    repositoryId: 'repo-1',
    revisionId: 'rev-1',
    indexId: 'idx-1',
    generationId: 'gen-1',
    generation: 2,
  };

  it('enforces exact-path precedence over suffix matches and keeps distinct equal-score groups non-ambiguous', async () => {
    const lookup = makeMockLookup({
      files: [
        { path: 'verify.ts', language: 'typescript' },
        { path: 'src/nested/verify.ts', language: 'typescript' },
        { path: 'src/other.ts', language: 'typescript' },
      ],
    });

    const result = await localizeInvestigationSymptoms(lookup, {
      ...baseInput,
      symptoms: [{ id: 'sym-1', ordinal: 0, description: 'Check verify.ts and src/other.ts' }],
    });

    expect(result.outcome).toBe('FILE_ONLY');
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates.every((c) => c.matchKind === 'EXACT_PATH')).toBe(true);
    expect(result.candidates.every((c) => c.certainty === 'FILE_ONLY')).toBe(true);
    expect(result.candidates.map((c) => c.filePath)).toEqual(['src/other.ts', 'verify.ts']);
  });

  it('keeps EXACT candidate certainty intact while unrelated truncated group forces symptom/investigation outcome to AMBIGUOUS', async () => {
    const commonSymbols: IndexedSymbolRecord[] = Array.from({ length: 65 }, (_, i) => ({
      symbolId: symId(`common-${String(i).padStart(3, '0')}`),
      filePath: `src/f${String(i).padStart(3, '0')}.ts`,
      name: 'commonId',
      fullyQualifiedName: null,
      kind: 'VARIABLE',
      isExported: false,
      parentSymbolId: null,
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 10,
    }));
    const exactTarget: IndexedSymbolRecord = {
      symbolId: symId('verifySignature'),
      filePath: 'src/auth/sig.ts',
      name: 'verifySignature',
      fullyQualifiedName: null,
      kind: 'FUNCTION',
      isExported: true,
      parentSymbolId: null,
      startLine: 10,
      startColumn: 1,
      endLine: 25,
      endColumn: 2,
    };

    const lookup = makeMockLookup({
      files: [
        { path: 'src/auth/sig.ts', language: 'typescript' },
        ...commonSymbols.map((s) => ({ path: s.filePath, language: 'typescript' })),
      ],
      symbols: [exactTarget, ...commonSymbols],
    });

    const result = await localizeInvestigationSymptoms(lookup, {
      ...baseInput,
      symptoms: [
        { id: 'sym-1', ordinal: 0, description: 'commonId failed inside verifySignature' },
      ],
    });

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.symptoms[0]!.outcome).toBe('AMBIGUOUS');

    const exactCand = result.candidates.find((c) => c.symbolId === exactTarget.symbolId);
    expect(exactCand).toBeDefined();
    expect(exactCand!.certainty).toBe('EXACT');
    expect(exactCand!.truncated).toBe(false);
  });

  it('fairly admits interleaved groups across symptoms when unique groups exceed maxDbRoundTrips (180 > 150) and marks unadmitted groups truncated', async () => {
    const tokensPerSymptom = 60;
    const symptoms = [0, 1, 2].map((ord) => ({
      id: `sym-${ord}`,
      ordinal: ord,
      description: Array.from({ length: tokensPerSymptom }, (_, j) => `sym${ord}Tok${j}`).join(' '),
    }));

    const symbols: IndexedSymbolRecord[] = [];
    const files: IndexedFileRecord[] = [];
    for (let ord = 0; ord < 3; ord += 1) {
      for (let j = 0; j < tokensPerSymptom; j += 1) {
        const filePath = `src/s${ord}/f${j}.ts`;
        files.push({ path: filePath, language: 'typescript' });
        symbols.push({
          symbolId: symId(`s${ord}-t${j}`),
          filePath,
          name: `sym${ord}Tok${j}`,
          fullyQualifiedName: null,
          kind: 'FUNCTION',
          isExported: true,
          parentSymbolId: null,
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 2,
        });
      }
    }

    const queriedTokens: string[] = [];
    const lookup = makeMockLookup({
      files,
      symbols,
      onQuery: (kind, key) => {
        if (kind === 'SYMBOL_NAME') queriedTokens.push(key);
      },
    });

    const result = await localizeInvestigationSymptoms(
      lookup,
      { ...baseInput, symptoms },
      { budgets: { maxDbRoundTrips: 150 } },
    );

    expect(queriedTokens).toHaveLength(150);
    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.exhaustedBudgets).toContain('GLOBAL_ROUND_TRIP_BUDGET');

    // Fair interleaving: each of the 3 symptoms had its first 50 slots admitted (50 * 3 = 150),
    // and its last 10 slots unadmitted and explicitly marked truncated=true.
    for (const sOutcome of result.symptoms) {
      const admitted = sOutcome.evidenceGroups.filter((g) => g.admitted);
      const unadmitted = sOutcome.evidenceGroups.filter((g) => !g.admitted);
      expect(admitted).toHaveLength(50);
      expect(unadmitted).toHaveLength(10);
      expect(unadmitted.every((g) => g.truncated && g.certainty === 'AMBIGUOUS')).toBe(true);
    }
  });

  it('never counts probe rows toward maxTotalRetrievedRows or perGroupCap', async () => {
    const symbols: IndexedSymbolRecord[] = Array.from({ length: 16 }, (_, i) => ({
      symbolId: symId(`probe-${i}`),
      filePath: `src/p${i}.ts`,
      name: 'probeTarget',
      fullyQualifiedName: null,
      kind: 'FUNCTION',
      isExported: false,
      parentSymbolId: null,
      startLine: 1,
      startColumn: 1,
      endLine: 2,
      endColumn: 2,
    }));
    const lookup = makeMockLookup({
      files: symbols.map((s) => ({ path: s.filePath, language: 'typescript' })),
      symbols,
    });

    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        ...baseInput,
        symptoms: [{ id: 'sym-1', ordinal: 0, description: 'probeTarget failed' }],
      },
      {
        budgets: {
          quantumRows: 15,
          perSymbolNameCap: 15,
          maxTotalRetrievedRows: 15,
        },
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.candidates).toHaveLength(15);
  });

  it('resolves multi-level QUALIFIED_NAME chains, rejects cycles/missing/budget-exhausted chains, and enforces caps', async () => {
    const rootId = symId('root-ns');
    const classId = symId('auth-class');
    const methodId = symId('verify-method');
    const cycleA = symId('cycle-a');
    const cycleB = symId('cycle-b');
    const orphanChild = symId('orphan-child');

    const lookup = makeMockLookup({
      files: [
        { path: 'src/auth.ts', language: 'typescript' },
        { path: 'src/cycle.ts', language: 'typescript' },
        { path: 'src/orphan.ts', language: 'typescript' },
      ],
      symbols: [
        {
          symbolId: methodId,
          filePath: 'src/auth.ts',
          name: 'verify',
          fullyQualifiedName: null,
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: classId,
          startLine: 10,
          startColumn: 3,
          endLine: 20,
          endColumn: 4,
        },
        {
          symbolId: cycleA,
          filePath: 'src/cycle.ts',
          name: 'verify',
          fullyQualifiedName: null,
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: cycleB,
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 2,
        },
        {
          symbolId: orphanChild,
          filePath: 'src/orphan.ts',
          name: 'verify',
          fullyQualifiedName: null,
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: symId('does-not-exist'),
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 2,
        },
      ],
      ancestors: [
        { symbolId: classId, name: 'AuthService', parentSymbolId: rootId },
        { symbolId: rootId, name: 'Security', parentSymbolId: null },
        { symbolId: cycleB, name: 'AuthService', parentSymbolId: cycleA },
      ],
    });

    const result = await localizeInvestigationSymptoms(lookup, {
      ...baseInput,
      symptoms: [{ id: 'sym-1', ordinal: 0, description: 'Check Security.AuthService.verify' }],
    });

    const qnGroup = result.symptoms[0]!.evidenceGroups.find(
      (g) => g.evidenceType === 'QUALIFIED_NAME',
    );
    expect(qnGroup).toBeDefined();
    expect(qnGroup!.certainty).toBe('EXACT');
    expect(qnGroup!.matchCount).toBe(1);

    const qnCand = result.candidates.find((c) => c.matchKind === 'QUALIFIED_NAME');
    expect(qnCand?.symbolId).toBe(methodId);
  });

  it('caps candidates at 20 per symptom and 100 per investigation and returns UNLOCALIZED when complete with 0 matches', async () => {
    const emptyLookup = makeMockLookup({ files: [], symbols: [] });
    const unlocalized = await localizeInvestigationSymptoms(emptyLookup, {
      ...baseInput,
      symptoms: [{ id: 'sym-1', ordinal: 0, description: 'nonExistentSymbol' }],
    });
    expect(unlocalized.outcome).toBe('UNLOCALIZED');
    expect(unlocalized.truncated).toBe(false);

    // 6 symptoms * 25 exact files = 150 candidates -> capped at 20/symptom, 100/investigation
    const files: IndexedFileRecord[] = [];
    const symptoms = [];
    for (let s = 0; s < 6; s += 1) {
      const paths: string[] = [];
      for (let f = 0; f < 25; f += 1) {
        const p = `src/s${s}/file${f}.ts`;
        files.push({ path: p, language: 'typescript' });
        paths.push(p);
      }
      symptoms.push({ id: `sym-${s}`, ordinal: s, description: paths.join(' ') });
    }
    const capped = await localizeInvestigationSymptoms(makeMockLookup({ files }), {
      ...baseInput,
      symptoms,
    });
    for (const sOut of capped.symptoms) {
      expect(sOut.candidates.length).toBeLessThanOrEqual(MAX_LOCALIZATIONS_PER_SYMPTOM);
    }
    expect(capped.candidates).toHaveLength(MAX_LOCALIZATIONS_PER_INVESTIGATION);
  });

  it('propagates AbortSignal cancellation rather than returning UNLOCALIZED', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      localizeInvestigationSymptoms(
        makeMockLookup({}),
        { ...baseInput, symptoms: [{ id: 'sym-1', ordinal: 0, description: 'foo' }] },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(LocalizationCancelledError);
  });

  it('marks unfinished and unadmitted groups truncated when maxTotalRetrievedRows is exhausted before maxDbRoundTrips', async () => {
    const makeSymBatch = (name: string, count: number): IndexedSymbolRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        symbolId: symId(`${name}-${i}`),
        filePath: `src/${name}/f${i}.ts`,
        name,
        fullyQualifiedName: null,
        kind: 'FUNCTION',
        isExported: false,
        parentSymbolId: null,
        startLine: 1,
        startColumn: 1,
        endLine: 2,
        endColumn: 2,
      }));

    const syms = [...makeSymBatch('alphaSym', 15), ...makeSymBatch('betaSym', 15)];
    const lookup = makeMockLookup({
      files: syms.map((s) => ({ path: s.filePath, language: 'typescript' })),
      symbols: syms,
    });

    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        ...baseInput,
        symptoms: [{ id: 'sym-1', ordinal: 0, description: 'alphaSym and betaSym' }],
      },
      {
        budgets: {
          quantumRows: 15,
          maxTotalRetrievedRows: 15,
          maxDbRoundTrips: 50,
        },
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.exhaustedBudgets).toContain('GLOBAL_ROW_BUDGET');

    const betaGroup = result.symptoms[0]!.evidenceGroups.find(
      (g) => g.normalizedToken === 'betaSym',
    );
    expect(betaGroup?.admitted).toBe(false);
    expect(betaGroup?.truncated).toBe(true);
    expect(betaGroup?.certainty).toBe('AMBIGUOUS');
  });

  it('propagates ANCESTOR_BUDGET_EXHAUSTED when maxAncestorNodes is exhausted during QUALIFIED_NAME BFS', async () => {
    const rootId = symId('bfs-root');
    const midId = symId('bfs-mid');
    const leafId = symId('bfs-leaf');

    const lookup = makeMockLookup({
      files: [{ path: 'src/deep.ts', language: 'typescript' }],
      symbols: [
        {
          symbolId: leafId,
          filePath: 'src/deep.ts',
          name: 'execute',
          fullyQualifiedName: null,
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: midId,
          startLine: 10,
          startColumn: 1,
          endLine: 15,
          endColumn: 2,
        },
      ],
      ancestors: [
        { symbolId: midId, name: 'Worker', parentSymbolId: rootId },
        { symbolId: rootId, name: 'Core', parentSymbolId: null },
      ],
    });

    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        ...baseInput,
        symptoms: [{ id: 'sym-1', ordinal: 0, description: 'Failed in Core.Worker.execute' }],
      },
      {
        budgets: {
          maxAncestorNodes: 1, // allows depth 1 (Worker), exhausts before depth 2 (Core)
        },
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.exhaustedBudgets).toContain('ANCESTOR_BUDGET_EXHAUSTED');

    const qnGroup = result.symptoms[0]!.evidenceGroups.find(
      (g) => g.evidenceType === 'QUALIFIED_NAME',
    );
    expect(qnGroup?.truncated).toBe(true);
    expect(qnGroup?.exhaustedBudget).toBe('ANCESTOR_BUDGET_EXHAUSTED');
    expect(qnGroup?.matchCount).toBe(0);
  });

  it('marks fileLineTasks truncated when maxDbRoundTrips is exhausted after primary tasks', async () => {
    const lookup = makeMockLookup({
      files: [{ path: 'src/app.ts', language: 'typescript' }],
      symbols: [
        {
          symbolId: symId('app-fn'),
          filePath: 'src/app.ts',
          name: 'runApp',
          fullyQualifiedName: null,
          kind: 'FUNCTION',
          isExported: true,
          parentSymbolId: null,
          startLine: 1,
          startColumn: 1,
          endLine: 20,
          endColumn: 2,
        },
      ],
    });

    // 1 round-trip allows findExactFile('src/app.ts') in primaryTasks, leaving 0 for fileLineTasks
    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        ...baseInput,
        symptoms: [{ id: 'sym-1', ordinal: 0, description: 'Crash at src/app.ts:10' }],
      },
      {
        budgets: {
          maxDbRoundTrips: 1,
        },
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.exhaustedBudgets).toContain('GLOBAL_ROUND_TRIP_BUDGET');

    const hintGroup = result.symptoms[0]!.evidenceGroups.find(
      (g) => g.evidenceType === 'FILE_LINE_HINT',
    );
    expect(hintGroup?.truncated).toBe(true);
    expect(hintGroup?.certainty).toBe('AMBIGUOUS');
  });

  it('enforces maxDbRoundTrips across both primary queries and ancestor BFS without exceeding the limit', async () => {
    const rootId = symId('rt-root');
    const midId = symId('rt-mid');
    const leafId = symId('rt-leaf');
    let totalQueries = 0;

    const lookup = makeMockLookup({
      files: [{ path: 'src/rt.ts', language: 'typescript' }],
      symbols: [
        {
          symbolId: leafId,
          filePath: 'src/rt.ts',
          name: 'runStep',
          fullyQualifiedName: null,
          kind: 'METHOD',
          isExported: false,
          parentSymbolId: midId,
          startLine: 5,
          startColumn: 1,
          endLine: 10,
          endColumn: 2,
        },
      ],
      ancestors: [
        { symbolId: midId, name: 'Runner', parentSymbolId: rootId },
        { symbolId: rootId, name: 'Pipeline', parentSymbolId: null },
      ],
      onQuery: () => {
        totalQueries += 1;
      },
    });

    // 1 query for SYMBOL_NAME('runStep') + 1 query for depth 1 ancestor ('Runner') = 2; depth 2 ('Pipeline') must be blocked
    const result = await localizeInvestigationSymptoms(
      lookup,
      {
        ...baseInput,
        symptoms: [{ id: 'sym-1', ordinal: 0, description: 'Pipeline.Runner.runStep' }],
      },
      {
        budgets: {
          maxDbRoundTrips: 2,
        },
      },
    );

    expect(totalQueries).toBeLessThanOrEqual(2);
    expect(result.truncated).toBe(true);
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.exhaustedBudgets).toContain('GLOBAL_ROUND_TRIP_BUDGET');
  });
});
