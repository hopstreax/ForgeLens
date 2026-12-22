import { describe, expect, it } from 'vitest';
import { EvidenceBudgetTracker } from './evidence-budgets.js';
import { buildInvestigationEvidence } from './evidence-builder.js';
import {
  type DiagnosticCursor,
  EvidenceCancelledError,
  type EvidenceDiagnosticRecord,
  type EvidenceFileOutcomeRecord,
  type EvidenceLookupPort,
  type EvidenceModuleEdgeRecord,
  type EvidenceOwnershipInput,
  type EvidenceSymbolEdgeRecord,
  type EvidenceSymbolRecord,
  EvidenceIntegrityError,
  type KeysetPage,
  type ModuleEdgeCursor,
  type PinnedEvidenceScope,
  type SymbolEdgeCursor,
} from './prisma-evidence-lookup.js';

const SYMP2 = 'aaaaaaaa-1111-4111-8111-111111111111';

const IDS = {
  inv: '11111111-1111-4111-8111-111111111111',
  repo: '22222222-2222-4222-8222-222222222222',
  rev: '33333333-3333-4333-8333-333333333333',
  index: '44444444-4444-4444-8444-444444444444',
  genId: '55555555-5555-4555-8555-555555555555',
  invtId: '66666666-6666-4666-8666-666666666666',
  symp1: '77777777-7777-4777-8777-777777777777',
  loc1: '88888888-8888-4888-8888-888888888888',
  loc2: '99999999-9999-4999-8999-999999999999',
};

function makeStubLookup(data: {
  includedFiles: string[];
  symbols: EvidenceSymbolRecord[];
  symbolEdges?: EvidenceSymbolEdgeRecord[];
  moduleEdges?: EvidenceModuleEdgeRecord[];
  diagnostics?: EvidenceDiagnosticRecord[];
  fileOutcomes?: EvidenceFileOutcomeRecord[];
  onSymbolEdgeQuery?: (input: {
    direction: 'OUTGOING' | 'INCOMING';
    symbolId: string;
    allowedEdgeKinds: readonly string[];
  }) => void;
}): EvidenceLookupPort {
  const includedSet = new Set(data.includedFiles);
  const symbolMap = new Map(data.symbols.map((s) => [s.symbolId, s]));
  const symbolEdges = data.symbolEdges ?? [];
  const moduleEdges = data.moduleEdges ?? [];
  const diagnostics = data.diagnostics ?? [];
  const fileOutcomes = data.fileOutcomes ?? [];

  return {
    async verifyOwnershipAndScope(_input: EvidenceOwnershipInput, tracker?: EvidenceBudgetTracker) {
      tracker?.recordOwnershipQuery();
      tracker?.recordOwnershipQuery();
      tracker?.recordOwnershipQuery();
      return {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        inventoryId: IDS.invtId,
        inventoryGeneration: 1,
        analyzerVersion: '1.0.0',
        effectiveVersionHash: 'a'.repeat(64),
      } satisfies PinnedEvidenceScope;
    },
    async findIncludedFilesByPaths(_scope, paths) {
      return paths.filter((p) => includedSet.has(p)).sort();
    },
    async findSymbolsByIds(_scope, ids) {
      return ids
        .map((id) => symbolMap.get(id))
        .filter((s): s is EvidenceSymbolRecord => s !== undefined);
    },
    async findSymbolEdgesPage(
      _scope,
      input,
    ): Promise<KeysetPage<EvidenceSymbolEdgeRecord, SymbolEdgeCursor>> {
      data.onSymbolEdgeQuery?.({
        direction: input.direction,
        symbolId: input.symbolId,
        allowedEdgeKinds: input.allowedEdgeKinds,
      });
      const kindSet = new Set(input.allowedEdgeKinds);
      const filtered = symbolEdges
        .filter(
          (e) =>
            kindSet.has(e.edgeKind) &&
            (input.direction === 'OUTGOING'
              ? e.sourceSymbolId === input.symbolId
              : e.targetSymbolId === input.symbolId),
        )
        .sort((a, b) => {
          if (a.sourceFilePath !== b.sourceFilePath)
            return a.sourceFilePath < b.sourceFilePath ? -1 : 1;
          if (a.startLine !== b.startLine) return a.startLine - b.startLine;
          if (a.startColumn !== b.startColumn) return a.startColumn - b.startColumn;
          return a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0;
        })
        .filter((e) => {
          if (!input.cursor) return true;
          const c = input.cursor;
          if (e.sourceFilePath !== c.sourceFilePath) return e.sourceFilePath > c.sourceFilePath;
          if (e.startLine !== c.startLine) return e.startLine > c.startLine;
          if (e.startColumn !== c.startColumn) return e.startColumn > c.startColumn;
          return e.edgeId > c.edgeId;
        });

      const hasMore = filtered.length > input.limit;
      const items = hasMore ? filtered.slice(0, input.limit) : filtered;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? {
              sourceFilePath: last.sourceFilePath,
              startLine: last.startLine,
              startColumn: last.startColumn,
              edgeId: last.edgeId,
            }
          : input.cursor,
      };
    },
    async findModuleEdgesPage(
      _scope,
      input,
    ): Promise<KeysetPage<EvidenceModuleEdgeRecord, ModuleEdgeCursor>> {
      const filtered = moduleEdges
        .filter((e) =>
          input.direction === 'OUTGOING'
            ? e.sourcePath === input.filePath
            : e.resolvedTargetPath === input.filePath,
        )
        .sort((a, b) => {
          if (a.sourcePath !== b.sourcePath) return a.sourcePath < b.sourcePath ? -1 : 1;
          if (a.startLine !== b.startLine) return a.startLine - b.startLine;
          if (a.startColumn !== b.startColumn) return a.startColumn - b.startColumn;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .filter((e) => {
          if (!input.cursor) return true;
          const c = input.cursor;
          if (e.sourcePath !== c.sourcePath) return e.sourcePath > c.sourcePath;
          if (e.startLine !== c.startLine) return e.startLine > c.startLine;
          if (e.startColumn !== c.startColumn) return e.startColumn > c.startColumn;
          return e.id > c.id;
        });
      const hasMore = filtered.length > input.limit;
      const items = hasMore ? filtered.slice(0, input.limit) : filtered;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? {
              sourcePath: last.sourcePath,
              startLine: last.startLine,
              startColumn: last.startColumn,
              id: last.id,
            }
          : input.cursor,
      };
    },
    async findDiagnosticsPage(
      _scope,
      input,
    ): Promise<KeysetPage<EvidenceDiagnosticRecord, DiagnosticCursor>> {
      const filtered = diagnostics.filter((d) => d.filePath === input.filePath);
      const hasMore = filtered.length > input.limit;
      const items = hasMore ? filtered.slice(0, input.limit) : filtered;
      return { items, hasMore, nextCursor: input.cursor };
    },
    async findFileOutcomesByPaths(_scope, paths) {
      const set = new Set(paths);
      return fileOutcomes.filter((o) => set.has(o.path));
    },
  };
}

describe('EvidenceBudgetTracker', () => {
  it('permits queries 1..100, rejects 101 before execution, charges failed attempts, and tracks ownership separately', async () => {
    const tracker = new EvidenceBudgetTracker();
    tracker.recordOwnershipQuery();
    tracker.recordOwnershipQuery();
    tracker.recordOwnershipQuery();

    let executed = 0;
    for (let i = 0; i < 99; i++) {
      const res = await tracker.runBudgetedQuery(async () => {
        executed += 1;
        return i;
      });
      expect(res.ok).toBe(true);
    }

    // Query 100 fails after attempt -> still counts as query 100
    await expect(
      tracker.runBudgetedQuery(async () => {
        executed += 1;
        throw new Error('db failure');
      }),
    ).rejects.toThrow('db failure');

    // Query 101 rejected before fn() executes
    const q101 = await tracker.runBudgetedQuery(async () => {
      executed += 1;
      return 'should-not-run';
    });
    expect(q101).toEqual({ ok: false, exhaustedBudget: 'MAX_EVIDENCE_DB_ROUND_TRIPS' });
    expect(executed).toBe(100);

    const stats = tracker.getStats();
    expect(stats.ownershipRoundTrips).toBe(3);
    expect(stats.dbRoundTrips).toBe(100);
    expect(stats.exhaustedBudgets).toEqual(['MAX_EVIDENCE_DB_ROUND_TRIPS']);
  });
});

describe('buildInvestigationEvidence', () => {
  it('returns EMPTY with deterministic build digest when localizations are empty', async () => {
    const lookup = makeStubLookup({ includedFiles: [], symbols: [] });
    const res = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'empty' }],
        localizations: [],
      },
      lookup,
    );
    expect(res.evidenceStatus).toBe('EMPTY');
    expect(res.evidenceTruncated).toBe(false);
    expect(res.evidenceBuildDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('enforces exact Hop 0 all-7 incoming/outgoing vs Hop 1 restricted incoming (CALLS/EXTENDS/IMPLEMENTS only)', async () => {
    const s0 = '1'.repeat(64);
    const s1 = '2'.repeat(64);
    const s2 = '3'.repeat(64);
    const s3 = '4'.repeat(64);
    const recordedQueries: Array<{
      direction: string;
      symbolId: string;
      allowedEdgeKinds: readonly string[];
    }> = [];

    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts', 'src/b.ts'],
      symbols: [
        {
          symbolId: s0,
          filePath: 'src/a.ts',
          name: 'seedFn',
          fullyQualifiedName: 'seedFn',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: s1,
          filePath: 'src/b.ts',
          name: 'refCaller',
          fullyQualifiedName: 'refCaller',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: s2,
          filePath: 'src/b.ts',
          name: 'hop2Target',
          fullyQualifiedName: 'hop2Target',
          kind: 'FUNCTION',
          startLine: 7,
          startColumn: 1,
          endLine: 10,
          endColumn: 1,
        },
        {
          symbolId: s3,
          filePath: 'src/b.ts',
          name: 'hop3Target',
          fullyQualifiedName: 'hop3Target',
          kind: 'FUNCTION',
          startLine: 12,
          startColumn: 1,
          endLine: 15,
          endColumn: 1,
        },
      ],
      symbolEdges: [
        // Incoming REFERENCES into Hop 0 exact seed s0 -> must be retrieved & advance s1 to Hop 1
        {
          edgeId: 'a'.repeat(64),
          edgeKind: 'REFERENCES',
          sourceFilePath: 'src/b.ts',
          sourceSymbolId: s1,
          targetFilePath: 'src/a.ts',
          targetSymbolId: s0,
          externalPackage: null,
          rawName: 'seedFn',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
        // Outgoing CALLS from Hop 1 symbol s1 -> s2 (Hop 2 leaf, no Hop 3)
        {
          edgeId: 'b'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/b.ts',
          sourceSymbolId: s1,
          targetFilePath: 'src/b.ts',
          targetSymbolId: s2,
          externalPackage: null,
          rawName: 'hop2Target',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 3,
          startColumn: 1,
        },
        // Outgoing CALLS from s2 -> s3 (Hop 3, must NOT be traversed)
        {
          edgeId: 'c'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/b.ts',
          sourceSymbolId: s2,
          targetFilePath: 'src/b.ts',
          targetSymbolId: s3,
          externalPackage: null,
          rawName: 'hop3Target',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 8,
          startColumn: 1,
        },
      ],
      onSymbolEdgeQuery: (q) => recordedQueries.push(q),
    });

    const res = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'crash' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: 'e'.repeat(64),
            symbolId: s0,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
    );

    const hop0In = recordedQueries.find((q) => q.symbolId === s0 && q.direction === 'INCOMING');
    expect(hop0In?.allowedEdgeKinds).toHaveLength(7);
    const hop1In = recordedQueries.find((q) => q.symbolId === s1 && q.direction === 'INCOMING');
    expect(hop1In?.allowedEdgeKinds).toEqual(['CALLS', 'EXTENDS', 'IMPLEMENTS']);

    expect(res.items.some((i) => i.symbolId === s1)).toBe(true);
    expect(res.items.some((i) => i.symbolId === s2)).toBe(true);
    expect(res.items.some((i) => i.symbolId === s3)).toBe(false);
    expect(res.evidenceStatus).toBe('COMPLETE');
  });

  it('caps ambiguous seeds at 10 outgoing edges and does not traverse Hop 2', async () => {
    const sAmb = '1'.repeat(64);
    const targets: EvidenceSymbolRecord[] = Array.from({ length: 12 }, (_, idx) => ({
      symbolId: String(idx + 2).padStart(64, '0'),
      filePath: 'src/b.ts',
      name: `t${idx}`,
      fullyQualifiedName: `t${idx}`,
      kind: 'FUNCTION',
      startLine: idx + 1,
      startColumn: 1,
      endLine: idx + 1,
      endColumn: 5,
    }));
    const edges: EvidenceSymbolEdgeRecord[] = targets.map((t, idx) => ({
      edgeId: String(idx + 100).padStart(64, 'a'),
      edgeKind: 'CALLS',
      sourceFilePath: 'src/a.ts',
      sourceSymbolId: sAmb,
      targetFilePath: 'src/b.ts',
      targetSymbolId: t.symbolId,
      externalPackage: null,
      rawName: t.name,
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: null,
      startLine: idx + 1,
      startColumn: 1,
    }));

    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts', 'src/b.ts'],
      symbols: [
        {
          symbolId: sAmb,
          filePath: 'src/a.ts',
          name: 'amb',
          fullyQualifiedName: 'amb',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 20,
          endColumn: 1,
        },
        ...targets,
      ],
      symbolEdges: edges,
    });

    const res = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'amb' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: 'f'.repeat(64),
            symbolId: sAmb,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 500,
            certainty: 'AMBIGUOUS',
          },
        ],
      },
      lookup,
    );

    expect(res.evidenceStatus).toBe('PARTIAL');
    expect(res.evidenceTruncated).toBe(true);
    expect(res.evidenceExhaustedBudgets).toContain('MAX_AMBIGUOUS_SEED_EDGES');
    expect(res.edges.filter((e) => e.relationType === 'CALLS')).toHaveLength(10);
  });

  it('fairly schedules across multiple seeds and preserves VERIFIED_PRESENT even with PARTIAL_ANALYSIS file outcomes', async () => {
    const s1 = '1'.repeat(64);
    const s2 = '2'.repeat(64);
    const hubTargets: EvidenceSymbolRecord[] = Array.from({ length: 12 }, (_, idx) => ({
      symbolId: `a${String(idx).padStart(63, '0')}`,
      filePath: 'src/a.ts',
      name: `hub${idx}`,
      fullyQualifiedName: `hub${idx}`,
      kind: 'FUNCTION',
      startLine: idx + 10,
      startColumn: 1,
      endLine: idx + 10,
      endColumn: 5,
    }));
    const s2Target: EvidenceSymbolRecord = {
      symbolId: 'b'.repeat(64),
      filePath: 'src/b.ts',
      name: 's2Peer',
      fullyQualifiedName: 's2Peer',
      kind: 'FUNCTION',
      startLine: 10,
      startColumn: 1,
      endLine: 10,
      endColumn: 5,
    };

    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts', 'src/b.ts'],
      symbols: [
        {
          symbolId: s1,
          filePath: 'src/a.ts',
          name: 's1',
          fullyQualifiedName: 's1',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: s2,
          filePath: 'src/b.ts',
          name: 's2',
          fullyQualifiedName: 's2',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        ...hubTargets,
        s2Target,
      ],
      symbolEdges: [
        ...hubTargets.map((t, idx) => ({
          edgeId: `c${String(idx).padStart(63, '0')}`,
          edgeKind: 'CALLS' as const,
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: s1,
          targetFilePath: 'src/a.ts',
          targetSymbolId: t.symbolId,
          externalPackage: null,
          rawName: t.name,
          resolutionStatus: 'RESOLVED_INTERNAL' as const,
          resolutionReason: null,
          startLine: idx + 1,
          startColumn: 1,
        })),
        {
          edgeId: 'd'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/b.ts',
          sourceSymbolId: s2,
          targetFilePath: 'src/b.ts',
          targetSymbolId: s2Target.symbolId,
          externalPackage: null,
          rawName: 's2Peer',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
      ],
      fileOutcomes: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          path: 'src/a.ts',
          language: 'typescript',
          status: 'ABORTED',
          symbolCount: 1,
          edgeCount: 0,
          diagnosticCount: 0,
          errorCode: 'PARSE_TIMEOUT',
        },
      ],
    });

    const res = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'multi' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: s1,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
          {
            localizationId: IDS.loc2,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '2'.repeat(64),
            symbolId: s2,
            filePath: 'src/b.ts',
            startLine: 1,
            startColumn: 1,
            score: 900,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
      { budgets: { quantumPageSize: 3, maxEvidenceEdges: 8 } },
    );

    // s2's peer was admitted in round-robin despite s1 having 12 edges
    expect(res.items.some((i) => i.symbolId === s2Target.symbolId)).toBe(true);

    const resWithOutcomes = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'multi' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: s1,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
      { budgets: { maxEvidenceEdges: 20 } },
    );

    // s1 symbol remains VERIFIED_PRESENT despite src/a.ts having ABORTED file outcome
    const s1Item = resWithOutcomes.items.find((i) => i.symbolId === s1);
    expect(s1Item?.factStatus).toBe('VERIFIED_PRESENT');
    const outcomeItem = resWithOutcomes.items.find((i) => i.itemKind === 'FILE_OUTCOME');
    expect(outcomeItem?.factStatus).toBe('PARTIAL_ANALYSIS');
  });

  it('throws EvidenceIntegrityError when a RESOLVED_INTERNAL edge targets a missing symbol', async () => {
    const s0 = '1'.repeat(64);
    const missingSym = '9'.repeat(64);
    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts'],
      symbols: [
        {
          symbolId: s0,
          filePath: 'src/a.ts',
          name: 'seed',
          fullyQualifiedName: 'seed',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
      ],
      symbolEdges: [
        {
          edgeId: 'e'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: s0,
          targetFilePath: 'src/a.ts',
          targetSymbolId: missingSym,
          externalPackage: null,
          rawName: 'missing',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
      ],
    });

    await expect(
      buildInvestigationEvidence(
        {
          investigationId: IDS.inv,
          repositoryId: IDS.repo,
          revisionId: IDS.rev,
          indexId: IDS.index,
          generationId: IDS.genId,
          generation: 1,
          symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'missing' }],
          localizations: [
            {
              localizationId: IDS.loc1,
              symptomId: IDS.symp1,
              symptomOrdinal: 0,
              localizationKey: '1'.repeat(64),
              symbolId: s0,
              filePath: 'src/a.ts',
              startLine: 1,
              startColumn: 1,
              score: 1000,
              certainty: 'EXACT',
            },
          ],
        },
        lookup,
      ),
    ).rejects.toThrow(EvidenceIntegrityError);
  });

  it('propagates shared provenance across multiple symptoms for shared symbol seeds, file-only seeds, and discovered frontiers', async () => {
    const sSeed = '1'.repeat(64);
    const sSharedHop1 = '2'.repeat(64);
    const sHop2 = '3'.repeat(64);
    const sOtherSeed = '4'.repeat(64);

    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      symbols: [
        {
          symbolId: sSeed,
          filePath: 'src/a.ts',
          name: 'sharedSeed',
          fullyQualifiedName: 'sharedSeed',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: sOtherSeed,
          filePath: 'src/c.ts',
          name: 'otherSeed',
          fullyQualifiedName: 'otherSeed',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: sSharedHop1,
          filePath: 'src/b.ts',
          name: 'sharedHop1',
          fullyQualifiedName: 'sharedHop1',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 1,
        },
        {
          symbolId: sHop2,
          filePath: 'src/b.ts',
          name: 'hop2Leaf',
          fullyQualifiedName: 'hop2Leaf',
          kind: 'FUNCTION',
          startLine: 7,
          startColumn: 1,
          endLine: 10,
          endColumn: 1,
        },
      ],
      symbolEdges: [
        {
          edgeId: 'a'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: sSeed,
          targetFilePath: 'src/b.ts',
          targetSymbolId: sSharedHop1,
          externalPackage: null,
          rawName: 'sharedHop1',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
        {
          edgeId: 'b'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/c.ts',
          sourceSymbolId: sOtherSeed,
          targetFilePath: 'src/b.ts',
          targetSymbolId: sSharedHop1,
          externalPackage: null,
          rawName: 'sharedHop1',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
        {
          edgeId: 'c'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/b.ts',
          sourceSymbolId: sSharedHop1,
          targetFilePath: 'src/b.ts',
          targetSymbolId: sHop2,
          externalPackage: null,
          rawName: 'hop2Leaf',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 3,
          startColumn: 1,
        },
      ],
      moduleEdges: [
        {
          id: '10101010-1010-4010-8010-101010101010',
          edgeKind: 'STATIC_IMPORT',
          sourcePath: 'src/c.ts',
          rawSpecifier: './b',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolvedTargetPath: 'src/b.ts',
          startLine: 1,
          startColumn: 1,
        },
      ],
      diagnostics: [
        {
          id: '20202020-2020-4020-8020-202020202020',
          filePath: 'src/c.ts',
          severity: 'ERROR',
          code: 'E1',
          message: 'err',
          startLine: 1,
          startColumn: 1,
          source: 'TS_COMPILER_API',
        },
      ],
      fileOutcomes: [
        {
          id: '30303030-3030-4030-8030-303030303030',
          path: 'src/a.ts',
          language: 'typescript',
          status: 'INDEXED',
          symbolCount: 1,
          edgeCount: 1,
          diagnosticCount: 0,
          errorCode: null,
        },
      ],
    });

    // 1. Shared symbol seed (sSeed) across symp1 & SYMP2, plus shared Hop 1 frontier (sSharedHop1)
    const resSym = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [
          { id: IDS.symp1, ordinal: 0, description: 's1' },
          { id: SYMP2, ordinal: 1, description: 's2' },
        ],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: sSeed,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
          {
            localizationId: IDS.loc2,
            symptomId: SYMP2,
            symptomOrdinal: 1,
            localizationKey: '2'.repeat(64),
            symbolId: sSeed,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 900,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
    );

    const hop1Item = resSym.items.find((i) => i.symbolId === sSharedHop1)!;
    const hop2Item = resSym.items.find((i) => i.symbolId === sHop2)!;
    const outcomeItem = resSym.items.find((i) => i.itemKind === 'FILE_OUTCOME')!;
    expect(resSym.items.filter((i) => i.symbolId === sSeed)).toHaveLength(1);
    expect(
      resSym.provenance
        .filter((p) => p.evidenceItemKey === hop1Item.evidenceKey)
        .map((p) => p.symptomId)
        .sort(),
    ).toEqual([IDS.symp1, SYMP2].sort());
    expect(
      resSym.provenance
        .filter((p) => p.evidenceItemKey === hop2Item.evidenceKey)
        .map((p) => p.symptomId)
        .sort(),
    ).toEqual([IDS.symp1, SYMP2].sort());
    expect(
      resSym.provenance
        .filter((p) => p.evidenceItemKey === outcomeItem.evidenceKey)
        .map((p) => p.symptomId)
        .sort(),
    ).toEqual([IDS.symp1, SYMP2].sort());

    // 2. Shared file-only seed across two symptoms
    const resFile = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [
          { id: IDS.symp1, ordinal: 0, description: 's1' },
          { id: SYMP2, ordinal: 1, description: 's2' },
        ],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '3'.repeat(64),
            symbolId: null,
            filePath: 'src/c.ts',
            startLine: null,
            startColumn: null,
            score: 800,
            certainty: 'FILE_ONLY',
          },
          {
            localizationId: IDS.loc2,
            symptomId: SYMP2,
            symptomOrdinal: 1,
            localizationKey: '4'.repeat(64),
            symbolId: null,
            filePath: 'src/c.ts',
            startLine: null,
            startColumn: null,
            score: 750,
            certainty: 'FILE_ONLY',
          },
        ],
      },
      lookup,
    );
    const diagItem = resFile.items.find((i) => i.itemKind === 'DIAGNOSTIC')!;
    const modPeer = resFile.items.find((i) => i.itemKind === 'FILE' && i.filePath === 'src/b.ts')!;
    expect(
      resFile.provenance
        .filter((p) => p.evidenceItemKey === diagItem.evidenceKey)
        .map((p) => p.symptomId)
        .sort(),
    ).toEqual([IDS.symp1, SYMP2].sort());
    expect(
      resFile.provenance
        .filter((p) => p.evidenceItemKey === modPeer.evidenceKey)
        .map((p) => p.symptomId)
        .sort(),
    ).toEqual([IDS.symp1, SYMP2].sort());
  });

  it('handles duplicate canonical edges from opposite directions, duplicate-heavy keyset continuation, minimum-hop discovery, and global item cap', async () => {
    const sA = '1'.repeat(64);
    const sB = '2'.repeat(64);
    const sC = '3'.repeat(64);
    const sD = '4'.repeat(64);

    // A -> B (edge1), B -> C (edge2), A -> C (edge3), plus duplicate-heavy page on A -> [B, D]
    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts'],
      symbols: [
        {
          symbolId: sA,
          filePath: 'src/a.ts',
          name: 'A',
          fullyQualifiedName: 'A',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 2,
          endColumn: 1,
        },
        {
          symbolId: sB,
          filePath: 'src/a.ts',
          name: 'B',
          fullyQualifiedName: 'B',
          kind: 'FUNCTION',
          startLine: 3,
          startColumn: 1,
          endLine: 4,
          endColumn: 1,
        },
        {
          symbolId: sC,
          filePath: 'src/a.ts',
          name: 'C',
          fullyQualifiedName: 'C',
          kind: 'FUNCTION',
          startLine: 5,
          startColumn: 1,
          endLine: 6,
          endColumn: 1,
        },
        {
          symbolId: sD,
          filePath: 'src/a.ts',
          name: 'D',
          fullyQualifiedName: 'D',
          kind: 'FUNCTION',
          startLine: 7,
          startColumn: 1,
          endLine: 8,
          endColumn: 1,
        },
      ],
      symbolEdges: [
        // A -> B (discovered OUTGOING from A and INCOMING into B)
        {
          edgeId: 'a'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: sA,
          targetFilePath: 'src/a.ts',
          targetSymbolId: sB,
          externalPackage: null,
          rawName: 'B',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 1,
          startColumn: 1,
        },
        // A -> C (C at Hop 1)
        {
          edgeId: 'b'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: sA,
          targetFilePath: 'src/a.ts',
          targetSymbolId: sC,
          externalPackage: null,
          rawName: 'C',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
        // A -> D (requires page 2 when quantumPageSize=2)
        {
          edgeId: 'c'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: sA,
          targetFilePath: 'src/a.ts',
          targetSymbolId: sD,
          externalPackage: null,
          rawName: 'D',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 3,
          startColumn: 1,
        },
        // B -> C (C also reachable at Hop 2 from B, must retain min hopDistance=1)
        {
          edgeId: 'd'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: sB,
          targetFilePath: 'src/a.ts',
          targetSymbolId: sC,
          externalPackage: null,
          rawName: 'C',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 4,
          startColumn: 1,
        },
      ],
    });

    const res = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'dup' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: sA,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
          {
            localizationId: IDS.loc2,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '2'.repeat(64),
            symbolId: sB,
            filePath: 'src/a.ts',
            startLine: 3,
            startColumn: 1,
            score: 900,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
      { budgets: { quantumPageSize: 2 } },
    );

    // Opposite-direction discovery of A->B yields 1 canonical edge, and D on page 2 is reached
    expect(res.edges.filter((e) => e.symbolEdgeId === 'a'.repeat(64))).toHaveLength(1);
    expect(res.items.some((i) => i.symbolId === sD)).toBe(true);
    // C reached at Hop 1 from A and Hop 2 from B retains hopDistance = 1
    expect(res.items.find((i) => i.symbolId === sC)?.hopDistance).toBe(1);

    // Global item capacity exhaustion mid-page stops cleanly without exceeding maxEvidenceItems
    const cappedRes = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'cap' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: sA,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
      { budgets: { maxEvidenceItems: 3, quantumPageSize: 3 } },
    );
    expect(cappedRes.items.length).toBeLessThanOrEqual(3);
    expect(cappedRes.evidenceExhaustedBudgets).toContain('MAX_EVIDENCE_ITEMS');
  });

  it('cancels cleanly when AbortSignal fires before or during retrieval', async () => {
    const controller = new AbortController();
    const s0 = '1'.repeat(64);
    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts'],
      symbols: [
        {
          symbolId: s0,
          filePath: 'src/a.ts',
          name: 'A',
          fullyQualifiedName: 'A',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 2,
          endColumn: 1,
        },
      ],
      onSymbolEdgeQuery: () => {
        controller.abort();
      },
    });

    await expect(
      buildInvestigationEvidence(
        {
          investigationId: IDS.inv,
          repositoryId: IDS.repo,
          revisionId: IDS.rev,
          indexId: IDS.index,
          generationId: IDS.genId,
          generation: 1,
          symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'cancel' }],
          localizations: [
            {
              localizationId: IDS.loc1,
              symptomId: IDS.symp1,
              symptomOrdinal: 0,
              localizationKey: '1'.repeat(64),
              symbolId: s0,
              filePath: 'src/a.ts',
              startLine: 1,
              startColumn: 1,
              score: 1000,
              certainty: 'EXACT',
            },
          ],
        },
        lookup,
        { signal: controller.signal },
      ),
    ).rejects.toThrow(EvidenceCancelledError);
  });

  it('enforces MAX_EVIDENCE_PROVENANCE deterministically without counting duplicate provenance updates', async () => {
    const s0 = '1'.repeat(64);
    const s1 = '2'.repeat(64);
    const s2 = '3'.repeat(64);
    const lookup = makeStubLookup({
      includedFiles: ['src/a.ts'],
      symbols: [
        {
          symbolId: s0,
          filePath: 'src/a.ts',
          name: 'seedSym',
          fullyQualifiedName: 'seedSym',
          kind: 'FUNCTION',
          startLine: 1,
          startColumn: 1,
          endLine: 3,
          endColumn: 1,
        },
        {
          symbolId: s1,
          filePath: 'src/a.ts',
          name: 'neighborOne',
          fullyQualifiedName: 'neighborOne',
          kind: 'FUNCTION',
          startLine: 5,
          startColumn: 1,
          endLine: 7,
          endColumn: 1,
        },
        {
          symbolId: s2,
          filePath: 'src/a.ts',
          name: 'neighborTwo',
          fullyQualifiedName: 'neighborTwo',
          kind: 'FUNCTION',
          startLine: 9,
          startColumn: 1,
          endLine: 11,
          endColumn: 1,
        },
      ],
      symbolEdges: [
        {
          edgeId: 'a'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: s0,
          targetFilePath: 'src/a.ts',
          targetSymbolId: s1,
          externalPackage: null,
          rawName: 'neighborOne',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 2,
          startColumn: 1,
        },
        {
          edgeId: 'b'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: s0,
          targetFilePath: 'src/a.ts',
          targetSymbolId: s2,
          externalPackage: null,
          rawName: 'neighborTwo',
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: null,
          startLine: 3,
          startColumn: 1,
        },
      ],
    });

    // Seed emits 1 LOCALIZATION_SEED provenance row (s0).
    // Capping at 2 allows s0 + neighborOne (2 total), rejecting neighborTwo's provenance.
    const capped = await buildInvestigationEvidence(
      {
        investigationId: IDS.inv,
        repositoryId: IDS.repo,
        revisionId: IDS.rev,
        indexId: IDS.index,
        generationId: IDS.genId,
        generation: 1,
        symptoms: [{ id: IDS.symp1, ordinal: 0, description: 'prov cap' }],
        localizations: [
          {
            localizationId: IDS.loc1,
            symptomId: IDS.symp1,
            symptomOrdinal: 0,
            localizationKey: '1'.repeat(64),
            symbolId: s0,
            filePath: 'src/a.ts',
            startLine: 1,
            startColumn: 1,
            score: 1000,
            certainty: 'EXACT',
          },
        ],
      },
      lookup,
      { budgets: { maxEvidenceProvenance: 2 } },
    );

    expect(capped.evidenceStatus).toBe('PARTIAL');
    expect(capped.evidenceTruncated).toBe(true);
    expect(capped.evidenceExhaustedBudgets).toEqual(['MAX_EVIDENCE_PROVENANCE']);
    expect(capped.provenance).toHaveLength(2);
    expect(capped.stats.retainedProvenance).toBe(2);
    expect(capped.provenance.filter((p) => p.role === 'LOCALIZATION_SEED')).toHaveLength(1);
  });
});
