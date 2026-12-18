import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  aggregateSemanticStatus,
  AnalyzeSymbolsRequestSchema,
  AnalyzeSymbolsResponseSchema,
  computeCanonicalSymbolId,
  computeEffectiveVersionHash,
  computeSemanticVersionHash,
  DEFAULT_SEMANTIC_ADAPTER_VERSION,
  DEFAULT_SEMANTIC_NORMALIZATION_VERSION,
  DEFAULT_SEMANTIC_RESOURCE_LIMITS,
  ExtractedModuleEdgeSchema,
  ExtractedSymbolSchema,
  INDEXING_CONTRACT_VERSION,
  OutboxIndexingRequestedPayloadSchema,
  RepositoryIndexingJobPayloadSchema,
  SEMANTIC_CONTRACT_VERSION,
  SemanticResourceLimitsSchema,
  SemanticVersionInfoSchema,
  serializeCanonicalSymbolIdentity,
  SymbolIdSchema,
  type CanonicalSymbolIdentityInput,
} from './indexing.js';

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/indexing');

function readFixture(filename: string): unknown {
  return JSON.parse(readFileSync(resolve(fixturesDir, filename), 'utf8')) as unknown;
}

describe('indexing contracts', () => {
  it('exercises every shared golden JSON fixture in fixtures/indexing', () => {
    const expectedFiles = [
      'analyze-symbols-request.invalid.json',
      'analyze-symbols-request.valid.json',
      'analyze-symbols-response-degraded.valid.json',
      'analyze-symbols-response-full-missing-ts-version.invalid.json',
      'analyze-symbols-response-partial-degraded.valid.json',
      'analyze-symbols-response-skipped-with-reason.invalid.json',
      'analyze-symbols-response-skipped.valid.json',
      'analyze-symbols-response-unicode.valid.json',
      'analyze-symbols-response.invalid.json',
      'analyze-symbols-response.valid.json',
      'canonical-symbol-id.vectors.json',
      'extracted-edge-unverified-target.invalid.json',
    ];

    const actualFiles = readdirSync(fixturesDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(actualFiles).toEqual(expectedFiles);
  });

  it('validates shared analyze symbols request fixtures', () => {
    expect(
      AnalyzeSymbolsRequestSchema.safeParse(readFixture('analyze-symbols-request.valid.json'))
        .success,
    ).toBe(true);
    expect(
      AnalyzeSymbolsRequestSchema.safeParse(readFixture('analyze-symbols-request.invalid.json'))
        .success,
    ).toBe(false);
  });

  it('validates shared analyze symbols response fixtures across FULL, DEGRADED, SKIPPED, and Unicode', () => {
    for (const validFile of [
      'analyze-symbols-response.valid.json',
      'analyze-symbols-response-degraded.valid.json',
      'analyze-symbols-response-partial-degraded.valid.json',
      'analyze-symbols-response-skipped.valid.json',
      'analyze-symbols-response-unicode.valid.json',
    ]) {
      expect(AnalyzeSymbolsResponseSchema.safeParse(readFixture(validFile)).success).toBe(true);
    }

    for (const invalidFile of [
      'analyze-symbols-response.invalid.json',
      'analyze-symbols-response-full-missing-ts-version.invalid.json',
      'analyze-symbols-response-skipped-with-reason.invalid.json',
    ]) {
      expect(AnalyzeSymbolsResponseSchema.safeParse(readFixture(invalidFile)).success).toBe(false);
    }
  });

  it('rejects unverified resolvedTargetPath when resolutionStatus is not RESOLVED_INTERNAL', () => {
    const invalidEdge = ExtractedModuleEdgeSchema.safeParse(
      readFixture('extracted-edge-unverified-target.invalid.json'),
    );
    expect(invalidEdge.success).toBe(false);
  });

  it('matches shared canonical symbol-ID golden vectors for serialization and SHA-256', () => {
    const fixture = readFixture('canonical-symbol-id.vectors.json') as {
      vectors: Array<{
        label: string;
        input: CanonicalSymbolIdentityInput;
        expectedSerialized: string;
        expectedSymbolId: string;
      }>;
    };

    for (const vector of fixture.vectors) {
      expect(serializeCanonicalSymbolIdentity(vector.input)).toBe(vector.expectedSerialized);
      expect(computeCanonicalSymbolId(vector.input)).toBe(vector.expectedSymbolId);
    }
  });

  it('computes deterministic, collision-resistant 64-char SHA-256 symbol IDs', () => {
    const base = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: ['CLASS:Service#0'],
      kind: 'METHOD',
      name: 'handle',
      overloadIndex: 0,
    });
    expect(SymbolIdSchema.safeParse(base).success).toBe(true);

    // Path normalization equivalence (insensitive to leading slash or backslashes)
    expect(
      computeCanonicalSymbolId({
        filePath: '/src\\app.ts',
        scopePath: ['CLASS:Service#0'],
        kind: 'METHOD',
        name: 'handle',
        overloadIndex: 0,
      }),
    ).toBe(base);

    // Overload disambiguation
    const overload1 = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: ['CLASS:Service#0'],
      kind: 'METHOD',
      name: 'handle',
      overloadIndex: 1,
    });
    expect(overload1).not.toBe(base);

    // Separate scopes with duplicate local names
    const scopeA = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: ['FUNCTION:alpha#0', 'BLOCK#0'],
      kind: 'CONSTANT',
      name: 'item',
      overloadIndex: 0,
    });
    const scopeB = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: ['FUNCTION:alpha#0', 'BLOCK#1'],
      kind: 'CONSTANT',
      name: 'item',
      overloadIndex: 0,
    });
    expect(scopeA).not.toBe(scopeB);

    // Anonymous declarations
    const anon0 = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: null,
      overloadIndex: 0,
    });
    const anon1 = computeCanonicalSymbolId({
      filePath: 'src/app.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: null,
      overloadIndex: 1,
    });
    expect(anon0).not.toBe(anon1);
  });

  it('enforces valid spans and separate syntaxSource/semanticSource provenance', () => {
    const validSymbol = {
      symbolId: 'a'.repeat(64),
      revisionId: '11111111-1111-4111-8111-111111111111',
      filePath: 'src/app.ts',
      name: 'overloadFn',
      fullyQualifiedName: null,
      kind: 'FUNCTION' as const,
      visibility: null,
      isExported: true,
      isDefaultExport: false,
      parentSymbolId: 'b'.repeat(64),
      overloadIndex: 1,
      signature: null,
      parameters: [],
      returnType: null,
      startLine: 10,
      startColumn: 5,
      endLine: 10,
      endColumn: 25,
      language: 'typescript' as const,
      syntaxSource: 'TREE_SITTER' as const,
      semanticSource: null,
      analyzerVersion: '0.1.0',
    };

    expect(ExtractedSymbolSchema.safeParse(validSymbol).success).toBe(true);
    expect(
      ExtractedSymbolSchema.safeParse({
        ...validSymbol,
        endColumn: 3,
      }).success,
    ).toBe(false);
  });

  it('changes effectiveVersionHash when any component version changes', () => {
    const base = {
      contractVersion: INDEXING_CONTRACT_VERSION,
      analyzerVersion: '0.1.0',
      normalizationVersion: '1.0.0',
      treeSitterVersion: '0.24.0',
      tsGrammarVersion: '0.23.2',
      jsGrammarVersion: '0.23.1',
      typescriptVersion: '5.7.3',
    };
    const h1 = computeEffectiveVersionHash(base);
    const h2 = computeEffectiveVersionHash({ ...base, tsGrammarVersion: '0.23.3' });
    const h3 = computeEffectiveVersionHash({ ...base, typescriptVersion: '5.8.0' });
    expect(h1).not.toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('validates outbox and BullMQ indexing job payloads', () => {
    const outboxPayload = {
      schemaVersion: INDEXING_CONTRACT_VERSION,
      indexId: '22222222-2222-4222-8222-222222222222',
      generationId: '66666666-6666-4666-8666-666666666666',
      inventoryId: '33333333-3333-4333-8333-333333333333',
      revisionId: '11111111-1111-4111-8111-111111111111',
      repositoryId: '44444444-4444-4444-8444-444444444444',
      commitSha: '0123456789abcdef0123456789abcdef01234567',
      analyzerVersion: '0.1.0',
      generation: 1,
    };

    expect(OutboxIndexingRequestedPayloadSchema.safeParse(outboxPayload).success).toBe(true);
    expect(
      RepositoryIndexingJobPayloadSchema.safeParse({
        ...outboxPayload,
        outboxEventId: '55555555-5555-4555-8555-555555555555',
      }).success,
    ).toBe(true);
  });

  describe('aggregateSemanticStatus', () => {
    it('returns SKIPPED when enrichment is disabled or no eligible units exist', () => {
      expect(
        aggregateSemanticStatus([{ key: 'tsconfig.json', status: 'FULL', failureReason: null }], {
          enabled: false,
        }),
      ).toEqual({
        semanticStatus: 'SKIPPED',
        semanticFailureReason: null,
        projectCount: 0,
        failedProjectCount: 0,
      });

      expect(aggregateSemanticStatus([], { enabled: true })).toEqual({
        semanticStatus: 'SKIPPED',
        semanticFailureReason: null,
        projectCount: 0,
        failedProjectCount: 0,
      });
    });

    it('returns FULL when all projects are FULL or FULL + empty SKIPPED', () => {
      expect(
        aggregateSemanticStatus(
          [
            { key: 'apps/api/tsconfig.json', status: 'FULL', failureReason: null },
            { key: 'apps/web/tsconfig.json', status: 'FULL', failureReason: null },
          ],
          { enabled: true },
        ),
      ).toEqual({
        semanticStatus: 'FULL',
        semanticFailureReason: null,
        projectCount: 2,
        failedProjectCount: 0,
      });

      expect(
        aggregateSemanticStatus(
          [
            { key: 'apps/empty/tsconfig.json', status: 'SKIPPED', failureReason: null },
            { key: 'apps/api/tsconfig.json', status: 'FULL', failureReason: null },
          ],
          { enabled: true },
        ),
      ).toEqual({
        semanticStatus: 'FULL',
        semanticFailureReason: null,
        projectCount: 2,
        failedProjectCount: 0,
      });
    });

    it('never overwrites an earlier DEGRADED result with a later FULL result', () => {
      const result = aggregateSemanticStatus(
        [
          { key: 'apps/a/tsconfig.json', status: 'DEGRADED', failureReason: 'COMPILER_TIMEOUT' },
          { key: 'apps/b/tsconfig.json', status: 'FULL', failureReason: null },
        ],
        { enabled: true },
      );

      expect(result).toEqual({
        semanticStatus: 'DEGRADED',
        semanticFailureReason: '[apps/a/tsconfig.json] COMPILER_TIMEOUT',
        projectCount: 2,
        failedProjectCount: 1,
      });
    });

    it('treats truncated semantic output as DEGRADED even if status was FULL or SKIPPED', () => {
      expect(
        aggregateSemanticStatus(
          [
            {
              key: 'apps/huge/tsconfig.json',
              status: 'FULL',
              failureReason: null,
              truncated: true,
            },
          ],
          { enabled: true },
        ),
      ).toEqual({
        semanticStatus: 'DEGRADED',
        semanticFailureReason: '[apps/huge/tsconfig.json] SEMANTIC_OUTPUT_TRUNCATED',
        projectCount: 1,
        failedProjectCount: 1,
      });
    });

    it('is deterministic regardless of project input order', () => {
      const a = { key: 'apps/a/tsconfig.json', status: 'DEGRADED' as const, failureReason: 'OOM' };
      const b = { key: 'apps/b/tsconfig.json', status: 'FULL' as const, failureReason: null };
      const c = {
        key: 'apps/c/tsconfig.json',
        status: 'DEGRADED' as const,
        failureReason: 'TIMEOUT',
      };

      const order1 = aggregateSemanticStatus([a, b, c], { enabled: true });
      const order2 = aggregateSemanticStatus([c, b, a], { enabled: true });
      const order3 = aggregateSemanticStatus([b, c, a], { enabled: true });

      expect(order1).toEqual(order2);
      expect(order2).toEqual(order3);
      expect(order1).toEqual({
        semanticStatus: 'DEGRADED',
        semanticFailureReason: '[apps/a/tsconfig.json] OOM (+1 more degraded project(s))',
        projectCount: 3,
        failedProjectCount: 2,
      });
    });
  });

  it('computes deterministic semanticVersionHash and validates default semantic limits', () => {
    const base = {
      semanticContractVersion: SEMANTIC_CONTRACT_VERSION,
      semanticAdapterVersion: DEFAULT_SEMANTIC_ADAPTER_VERSION,
      semanticNormalizationVersion: DEFAULT_SEMANTIC_NORMALIZATION_VERSION,
      typescriptVersion: '5.8.3',
    };
    const h1 = computeSemanticVersionHash(base);
    const h2 = computeSemanticVersionHash({ ...base, typescriptVersion: '5.9.0' });
    const h3 = computeSemanticVersionHash({ ...base, semanticAdapterVersion: '0.2.0' });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(h2);
    expect(h1).not.toBe(h3);

    expect(SemanticVersionInfoSchema.safeParse({ ...base, semanticVersionHash: h1 }).success).toBe(
      true,
    );
    expect(SemanticResourceLimitsSchema.safeParse(DEFAULT_SEMANTIC_RESOURCE_LIMITS).success).toBe(
      true,
    );
  });
});
