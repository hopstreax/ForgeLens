import type { Job } from 'bullmq';
import {
  type AnalyzeSymbolsRequest,
  type AnalyzeSymbolsResponse,
  type AnalyzerVersionInfo,
  computeCanonicalSymbolEdgeId,
  computeCanonicalSymbolId,
  computeCombinedEffectiveVersionHash,
  computeSemanticVersionHash,
  DEFAULT_SEMANTIC_RESOURCE_LIMITS,
  INDEXING_CONTRACT_VERSION,
  SEMANTIC_CONTRACT_VERSION,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { GitExecutionError } from '../git/git-exec.js';
import { buildIndexingJobId } from '../outbox/dispatcher.js';
import { processRepositoryIndexing } from '../processors/repository-indexing.js';
import {
  computeSemanticProjectOutputDigest,
  runSemanticEnrichmentPhase,
} from './semantic-orchestrator.js';
import { computeSemanticProjectInputDigest } from './snapshot-loader.js';
import { getSemanticAdapterVersionInfo } from './subprocess-contracts.js';
import { SemanticSubprocessError } from './subprocess-runner.js';

const logger = createLogger({ service: 'semantic-orch-test', level: 'silent', env: 'test' });
const INDEX_ID = '11111111-1111-4111-8111-111111111111';
const GEN_ID = '66666666-6666-4666-8666-666666666666';
const INV_ID = '22222222-2222-4222-8222-222222222222';
const REV_ID = '33333333-3333-4333-8333-333333333333';
const REPO_ID = '44444444-4444-4444-8444-444444444444';
const EVENT_ID = '55555555-5555-4555-8555-555555555555';
const COMMIT_SHA = 'a'.repeat(40);
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_CFG = '3'.repeat(40);
const STRUCTURAL_HASH = 'b'.repeat(64);

const STRUCTURAL_VERSION_INFO: AnalyzerVersionInfo = {
  contractVersion: 'v1',
  analyzerVersion: '0.1.0',
  normalizationVersion: '1.0.0',
  treeSitterVersion: '0.26.1',
  tsGrammarVersion: '0.23.2',
  jsGrammarVersion: '0.25.0',
  typescriptVersion: null,
  effectiveVersionHash: STRUCTURAL_HASH,
};

function makeJob(attempts = 1, attemptsMade = 0): Job {
  return {
    id: buildIndexingJobId(GEN_ID, EVENT_ID),
    data: {
      schemaVersion: 'v1',
      indexId: INDEX_ID,
      generationId: GEN_ID,
      inventoryId: INV_ID,
      revisionId: REV_ID,
      repositoryId: REPO_ID,
      commitSha: COMMIT_SHA,
      analyzerVersion: '0.1.0',
      generation: 1,
      outboxEventId: EVENT_ID,
    },
    opts: { attempts },
    attemptsMade,
  } as unknown as Job;
}

interface FakeState {
  indexRow: {
    id: string;
    revisionId: string;
    inventoryId: string;
    analyzerVersion: string;
    status: string;
    generation: number;
    attemptCount: number;
    claimToken: string | null;
    leaseExpiresAt: Date | null;
    effectiveVersionHash: string | null;
    structuralVersionHash: string | null;
    semanticVersionHash: string | null;
    semanticStatus: string | null;
    semanticFailureReason: string | null;
    symbolEdgeCount: number;
    semanticProjectCount: number;
    semanticFailedProjectCount: number;
    startedAt: Date | null;
    errorCode: string | null;
    errorMessage: string | null;
  };
  inventoryFiles: Array<{
    path: string;
    objectSha: string;
    language: string | null;
    category: string;
    included: boolean;
    sizeBytes: number | null;
  }>;
  batches: Array<{ indexId: string; generation: number; batchIndex: number; batchDigest: string }>;
  fileOutcomes: Array<{ indexId: string; generation: number; path: string; status: string }>;
  symbols: Array<{
    indexId: string;
    generation: number;
    symbolId: string;
    filePath: string;
    kind: 'FUNCTION';
    name: string;
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
  }>;
  moduleEdges: Array<{ indexId: string; generation: number }>;
  symbolEdges: Array<{ indexId: string; generation: number; edgeId: string }>;
  semanticProjects: Array<{
    indexId: string;
    generation: number;
    projectKey: string;
    configPath: string | null;
    semanticVersionHash: string;
    inputDigest: string;
    outputDigest: string;
    status: 'FULL' | 'DEGRADED' | 'SKIPPED';
    failureReason: string | null;
    fileCount: number;
    edgeCount: number;
    diagnosticCount: number;
    durationMs: number;
  }>;
  diagnostics: Array<{
    indexId: string;
    generation: number;
    filePath: string;
    code: string;
    source: string;
  }>;
}

function makeFakePrisma(state: FakeState): PrismaClient {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    repositoryIndex: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (where['id'] && where['id'] !== state.indexRow.id) return { count: 0 };
          Object.assign(state.indexRow, data);
          return { count: 1 };
        },
      ),
    },
    repositoryIndexGeneration: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (where['id'] && where['id'] !== GEN_ID && where['id'] !== state.indexRow.id)
            return { count: 0 };
          if (where['indexId'] && where['indexId'] !== state.indexRow.id) return { count: 0 };
          if (
            where['generation'] !== undefined &&
            where['generation'] !== state.indexRow.generation
          )
            return { count: 0 };
          if (where['status'] !== undefined && where['status'] !== state.indexRow.status)
            return { count: 0 };
          if (
            where['claimToken'] !== undefined &&
            where['claimToken'] !== state.indexRow.claimToken
          )
            return { count: 0 };
          Object.assign(state.indexRow, data);
          if (
            data['attemptCount'] &&
            typeof data['attemptCount'] === 'object' &&
            'increment' in data['attemptCount']
          ) {
            state.indexRow.attemptCount += 1;
          }
          return { count: 1 };
        },
      ),
    },
    outboxEvent: {
      create: vi.fn(async ({ data }: { data: unknown }) => data),
    },
    repositoryIndexBatch: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            indexId_generation_batchIndex: {
              indexId: string;
              generation: number;
              batchIndex: number;
            };
          };
        }) => {
          const k = where.indexId_generation_batchIndex;
          return (
            state.batches.find(
              (b) =>
                b.indexId === k.indexId &&
                b.generation === k.generation &&
                b.batchIndex === k.batchIndex,
            ) ?? null
          );
        },
      ),
      findMany: vi.fn(async () => [...state.batches]),
      create: vi.fn(async ({ data }: { data: FakeState['batches'][number] }) => {
        state.batches.push(data);
        return data;
      }),
      count: vi.fn(async () => state.batches.length),
    },
    repositoryIndexFileOutcome: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { indexId_generation_path: { indexId: string; generation: number; path: string } };
        }) => {
          const k = where.indexId_generation_path;
          return (
            state.fileOutcomes.find(
              (o) => o.indexId === k.indexId && o.generation === k.generation && o.path === k.path,
            ) ?? null
          );
        },
      ),
      create: vi.fn(async ({ data }: { data: FakeState['fileOutcomes'][number] }) => {
        state.fileOutcomes.push(data);
        return data;
      }),
      createMany: vi.fn(async ({ data }: { data: FakeState['fileOutcomes'] }) => {
        state.fileOutcomes.push(...data);
        return { count: data.length };
      }),
      findMany: vi.fn(async () => [...state.fileOutcomes]),
    },
    repositorySymbol: {
      findMany: vi.fn(async () => [...state.symbols]),
      createMany: vi.fn(async ({ data }: { data: FakeState['symbols'] }) => {
        state.symbols.push(...data);
        return { count: data.length };
      }),
      count: vi.fn(async () => state.symbols.length),
    },
    repositoryModuleEdge: {
      createMany: vi.fn(async ({ data }: { data: FakeState['moduleEdges'] }) => {
        state.moduleEdges.push(...data);
        return { count: data.length };
      }),
      count: vi.fn(async () => state.moduleEdges.length),
    },
    repositorySymbolEdge: {
      createMany: vi.fn(async ({ data }: { data: FakeState['symbolEdges'] }) => {
        state.symbolEdges.push(...data);
        return { count: data.length };
      }),
      count: vi.fn(async () => state.symbolEdges.length),
    },
    repositorySemanticProject: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            indexId_generation_projectKey: {
              indexId: string;
              generation: number;
              projectKey: string;
            };
          };
        }) => {
          const k = where.indexId_generation_projectKey;
          return (
            state.semanticProjects.find(
              (p) =>
                p.indexId === k.indexId &&
                p.generation === k.generation &&
                p.projectKey === k.projectKey,
            ) ?? null
          );
        },
      ),
      create: vi.fn(async ({ data }: { data: FakeState['semanticProjects'][number] }) => {
        state.semanticProjects.push(data);
        return data;
      }),
      findMany: vi.fn(async ({ where }: { where: { indexId: string; generation: number } }) =>
        state.semanticProjects.filter(
          (p) => p.indexId === where.indexId && p.generation === where.generation,
        ),
      ),
    },
    repositoryIndexDiagnostic: {
      create: vi.fn(async ({ data }: { data: FakeState['diagnostics'][number] }) => {
        state.diagnostics.push(data);
        return data;
      }),
      createMany: vi.fn(async ({ data }: { data: FakeState['diagnostics'] }) => {
        state.diagnostics.push(...data);
        return { count: data.length };
      }),
      count: vi.fn(async () => state.diagnostics.length),
    },
  };

  return {
    repositoryIndex: {
      findUnique: vi.fn(async () => ({
        id: state.indexRow.id,
        revisionId: state.indexRow.revisionId,
        analyzerVersion: state.indexRow.analyzerVersion,
        generationCounter: state.indexRow.generation,
        currentGenerationIndexId: state.indexRow.status === 'COMPLETED' ? state.indexRow.id : null,
        currentGeneration: state.indexRow.status === 'COMPLETED' ? state.indexRow.generation : null,
      })),
      updateMany: tx.repositoryIndex.updateMany,
    },
    repositoryIndexGeneration: {
      findUnique: vi.fn(async () => ({
        ...state.indexRow,
        id: GEN_ID,
        indexId: state.indexRow.id,
        retentionStatus: 'RETAINED',
        queuedOutboxEventId: EVENT_ID,
      })),
      updateMany: tx.repositoryIndexGeneration.updateMany,
    },
    repositoryInventory: {
      findUnique: vi.fn(async () => ({ id: INV_ID, status: 'COMPLETED', generation: 1 })),
    },
    repositoryInventoryFile: {
      findMany: vi.fn(async () => [...state.inventoryFiles]),
    },
    repositoryRevision: {
      findUnique: vi.fn(async () => ({
        id: REV_ID,
        repositoryId: REPO_ID,
        commitSha: COMMIT_SHA,
        snapshot: { status: 'VERIFIED', storageKey: 'github/test/repo' },
      })),
    },
    repositoryIndexBatch: tx.repositoryIndexBatch,
    repositorySymbol: tx.repositorySymbol,
    repositorySemanticProject: tx.repositorySemanticProject,
    $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ now: new Date() }]),
  } as unknown as PrismaClient;
}

describe('Stage 2.2E semantic worker integration & orchestration', () => {
  it('computes distinct combined effectiveVersionHash when structural, semantic, TS version, or enrichment flag changes', () => {
    const sem1 = computeSemanticVersionHash({
      semanticContractVersion: SEMANTIC_CONTRACT_VERSION,
      semanticAdapterVersion: '0.1.0',
      semanticNormalizationVersion: '1.0.0',
      typescriptVersion: '5.9.3',
    });
    const sem2 = computeSemanticVersionHash({
      semanticContractVersion: SEMANTIC_CONTRACT_VERSION,
      semanticAdapterVersion: '0.1.0',
      semanticNormalizationVersion: '1.0.0',
      typescriptVersion: '6.0.0',
    });

    const base = computeCombinedEffectiveVersionHash({
      contractVersion: INDEXING_CONTRACT_VERSION,
      structuralVersionHash: STRUCTURAL_HASH,
      semanticVersionHash: sem1,
      enableCompilerEnrichment: true,
    });
    const disabled = computeCombinedEffectiveVersionHash({
      contractVersion: INDEXING_CONTRACT_VERSION,
      structuralVersionHash: STRUCTURAL_HASH,
      semanticVersionHash: sem1,
      enableCompilerEnrichment: false,
    });
    const changedTs = computeCombinedEffectiveVersionHash({
      contractVersion: INDEXING_CONTRACT_VERSION,
      structuralVersionHash: STRUCTURAL_HASH,
      semanticVersionHash: sem2,
      enableCompilerEnrichment: true,
    });
    const changedStruct = computeCombinedEffectiveVersionHash({
      contractVersion: INDEXING_CONTRACT_VERSION,
      structuralVersionHash: 'c'.repeat(64),
      semanticVersionHash: sem1,
      enableCompilerEnrichment: true,
    });

    expect(new Set([base, disabled, changedTs, changedStruct]).size).toBe(4);
  });

  it('runs structural indexing before semantic analysis and persists version hashes, edges, and ledger', async () => {
    const callOrder: string[] = [];
    const semInfo = getSemanticAdapterVersionInfo();
    const symA = computeCanonicalSymbolId({
      filePath: 'src/a.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: 'foo',
      overloadIndex: 0,
    });
    const symB = computeCanonicalSymbolId({
      filePath: 'src/b.ts',
      scopePath: [],
      kind: 'FUNCTION',
      name: 'bar',
      overloadIndex: 0,
    });
    const edgeId = computeCanonicalSymbolEdgeId({
      sourceFilePath: 'src/a.ts',
      sourceSymbolId: symA,
      edgeKind: 'CALLS',
      resolutionStatus: 'RESOLVED_INTERNAL',
      targetFilePath: 'src/b.ts',
      targetSymbolId: symB,
      externalPackage: null,
      rawName: 'bar',
      startLine: 2,
      startColumn: 10,
      endLine: 2,
      endColumn: 15,
    });

    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'tsconfig.json',
          objectSha: SHA_CFG,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 32,
        },
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 40,
        },
        {
          path: 'src/b.ts',
          objectSha: SHA_2,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 40,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    const outcome = await processRepositoryIndexing(makeJob(), makeFakePrisma(state), logger, {
      config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
      deps: {
        getSemanticVersion: () => semInfo,
        analyzerClient: {
          getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
          analyzeSymbols: vi.fn(
            async (req: AnalyzeSymbolsRequest): Promise<AnalyzeSymbolsResponse> => {
              callOrder.push('structural');
              return {
                contractVersion: 'v1',
                revisionId: req.revisionId,
                commitSha: req.commitSha,
                indexId: req.indexId,
                generation: req.generation,
                versionInfo: STRUCTURAL_VERSION_INFO,
                semanticStatus: 'SKIPPED',
                semanticFailureReason: null,
                indexedFileCount: req.files.length,
                symbols: [
                  {
                    symbolId: symA,
                    revisionId: REV_ID,
                    filePath: 'src/a.ts',
                    name: 'foo',
                    fullyQualifiedName: 'foo',
                    kind: 'FUNCTION',
                    visibility: 'PUBLIC',
                    isExported: true,
                    isDefaultExport: false,
                    parentSymbolId: null,
                    overloadIndex: 0,
                    signature: 'foo()',
                    parameters: [],
                    returnType: 'void',
                    startLine: 1,
                    startColumn: 1,
                    endLine: 3,
                    endColumn: 2,
                    language: 'typescript',
                    syntaxSource: 'TREE_SITTER',
                    semanticSource: null,
                    analyzerVersion: '0.1.0',
                  },
                  {
                    symbolId: symB,
                    revisionId: REV_ID,
                    filePath: 'src/b.ts',
                    name: 'bar',
                    fullyQualifiedName: 'bar',
                    kind: 'FUNCTION',
                    visibility: 'PUBLIC',
                    isExported: true,
                    isDefaultExport: false,
                    parentSymbolId: null,
                    overloadIndex: 0,
                    signature: 'bar()',
                    parameters: [],
                    returnType: 'void',
                    startLine: 1,
                    startColumn: 1,
                    endLine: 1,
                    endColumn: 20,
                    language: 'typescript',
                    syntaxSource: 'TREE_SITTER',
                    semanticSource: null,
                    analyzerVersion: '0.1.0',
                  },
                ],
                moduleEdges: [],
                diagnostics: [],
                durationMs: 5,
              };
            },
          ),
        },
        runSemanticSubprocess: vi.fn(async (opts) => {
          callOrder.push(`semantic:${opts.request.projectKey}`);
          expect(opts.request.structuralSymbols).toHaveLength(2);
          return {
            projectKey: opts.request.projectKey,
            versionInfo: semInfo,
            status: 'FULL' as const,
            failureReason: null,
            programFileCount: 2,
            moduleResolutions: [],
            symbolEdges: [
              {
                edgeId,
                edgeKind: 'CALLS' as const,
                sourceFilePath: 'src/a.ts',
                sourceSymbolId: symA,
                targetFilePath: 'src/b.ts',
                targetSymbolId: symB,
                externalPackage: null,
                rawName: 'bar',
                resolutionStatus: 'RESOLVED_INTERNAL' as const,
                resolutionReason: 'DIRECT_DECLARATION' as const,
                startLine: 2,
                startColumn: 10,
                endLine: 2,
                endColumn: 15,
                semanticSource: 'TS_COMPILER_API' as const,
              },
            ],
            diagnostics: [],
            durationMs: 12,
          };
        }),
        readBlobs: async ({ objectShas }) =>
          objectShas.map((sha) => {
            if (sha === SHA_CFG) {
              return { objectSha: sha, sizeBytes: 32, content: '{"include":["src/**/*"]}' };
            }
            return { objectSha: sha, sizeBytes: 40, content: 'export function x() {}\n' };
          }),
      },
    });

    expect(callOrder).toEqual(['structural', 'semantic:tsconfig.json']);
    expect(outcome.status).toBe('completed');
    expect(outcome.semanticStatus).toBe('FULL');
    expect(outcome.symbolEdgeCount).toBe(1);
    expect(outcome.semanticProjectCount).toBe(1);
    expect(outcome.semanticFailedProjectCount).toBe(0);
    expect(state.indexRow.status).toBe('COMPLETED');
    expect(state.indexRow.structuralVersionHash).toBe(STRUCTURAL_HASH);
    expect(state.indexRow.semanticVersionHash).toBe(semInfo.semanticVersionHash);
    expect(state.indexRow.effectiveVersionHash).toBe(
      computeCombinedEffectiveVersionHash({
        contractVersion: INDEXING_CONTRACT_VERSION,
        structuralVersionHash: STRUCTURAL_HASH,
        semanticVersionHash: semInfo.semanticVersionHash,
        enableCompilerEnrichment: true,
      }),
    );
    expect(state.semanticProjects).toHaveLength(1);
    expect(state.semanticProjects[0]!.status).toBe('FULL');
    expect(state.symbolEdges).toHaveLength(1);
  });

  it('replays identical completed semantic project without spawning subprocess and rejects changed digest conflicts', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const limits = { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS };
    const inputDigest = computeSemanticProjectInputDigest({
      semanticVersionHash: semInfo.semanticVersionHash,
      limits,
      sourceFiles: [{ path: 'src/a.ts', objectSha: SHA_1, language: 'typescript' }],
      configFiles: [{ path: 'tsconfig.json', objectSha: SHA_CFG }],
    });
    const outputDigest = computeSemanticProjectOutputDigest({
      status: 'FULL',
      failureReason: null,
      symbolEdges: [],
      diagnostics: [],
    });

    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'RUNNING',
        generation: 1,
        attemptCount: 1,
        claimToken: 'claim-1',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: new Date(),
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'tsconfig.json',
          objectSha: SHA_CFG,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 32,
        },
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [
        {
          indexId: INDEX_ID,
          generation: 1,
          projectKey: 'tsconfig.json',
          configPath: 'tsconfig.json',
          semanticVersionHash: semInfo.semanticVersionHash,
          inputDigest,
          outputDigest,
          status: 'FULL',
          failureReason: null,
          fileCount: 1,
          edgeCount: 0,
          diagnosticCount: 0,
          durationMs: 10,
        },
      ],
      diagnostics: [],
    };

    const runSubprocess = vi.fn();
    const res = await runSemanticEnrichmentPhase({
      prisma: makeFakePrisma(state),
      logger,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 1,
      claimToken: 'claim-1',
      bareRepoPath: './tmp',
      semanticVersionHash: semInfo.semanticVersionHash,
      limits,
      inventoryFiles: state.inventoryFiles,
      signal: new AbortController().signal,
      checkControlState: () => {},
      readBlobs: async ({ objectShas }) =>
        objectShas.map((sha) => ({
          objectSha: sha,
          sizeBytes: 20,
          content: sha === SHA_CFG ? '{"include":["src/**/*"]}' : 'export const x = 1;\n',
        })),
      runSubprocess,
    });

    expect(runSubprocess).not.toHaveBeenCalled();
    expect(res.projectUnits).toEqual([
      { key: 'tsconfig.json', status: 'FULL', failureReason: null },
    ]);

    // Now change source objectSha under the same generation -> must throw SEMANTIC_PROJECT_CONFLICT
    state.inventoryFiles[1]!.objectSha = SHA_2;
    await expect(
      runSemanticEnrichmentPhase({
        prisma: makeFakePrisma(state),
        logger,
        indexId: INDEX_ID,
        generationId: GEN_ID,
        generation: 1,
        claimToken: 'claim-1',
        bareRepoPath: './tmp',
        semanticVersionHash: semInfo.semanticVersionHash,
        limits,
        inventoryFiles: state.inventoryFiles,
        signal: new AbortController().signal,
        checkControlState: () => {},
        readBlobs: async ({ objectShas }) =>
          objectShas.map((sha) => ({
            objectSha: sha,
            sizeBytes: 20,
            content: sha === SHA_CFG ? '{"include":["src/**/*"]}' : 'export const x = 2;\n',
          })),
        runSubprocess,
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_PROJECT_CONFLICT' });
  });

  it('retries retryable SEMANTIC_TIMEOUT when attempts remain and degrades terminally on final attempt', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const makeState = (): FakeState => ({
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    });

    const timeoutSubprocess = vi.fn(async () => {
      throw new SemanticSubprocessError('SEMANTIC_TIMEOUT', 'timed out', true);
    });

    // Attempt 1 of 3 -> transitions RUNNING -> QUEUED and schedules outbox retry
    const state1 = makeState();
    const attempt1Outcome = await processRepositoryIndexing(
      makeJob(1, 0),
      makeFakePrisma(state1),
      logger,
      {
        config: {
          snapshotStorageDir: './tmp',
          enableCompilerEnrichment: true,
          maxLocalRetries: 0,
          maxExecutionAttempts: 3,
        },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => ({
              contractVersion: 'v1' as const,
              revisionId: req.revisionId,
              commitSha: req.commitSha,
              indexId: req.indexId,
              generation: req.generation,
              versionInfo: STRUCTURAL_VERSION_INFO,
              semanticStatus: 'SKIPPED' as const,
              semanticFailureReason: null,
              indexedFileCount: req.files.length,
              symbols: [],
              moduleEdges: [],
              diagnostics: [],
              durationMs: 2,
            })),
          },
          runSemanticSubprocess: timeoutSubprocess,
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 20, content: 'export const a=1;\n' },
          ],
        },
      },
    );
    expect(attempt1Outcome).toMatchObject({ status: 'requeued', reason: 'SEMANTIC_TIMEOUT' });
    expect(state1.indexRow.status).toBe('QUEUED');

    // Final attempt (3 of 3) -> degrades semantic project while preserving structural COMPLETED
    const stateFinal = makeState();
    stateFinal.indexRow.attemptCount = 2;
    const finalOutcome = await processRepositoryIndexing(
      makeJob(1, 0),
      makeFakePrisma(stateFinal),
      logger,
      {
        config: {
          snapshotStorageDir: './tmp',
          enableCompilerEnrichment: true,
          maxLocalRetries: 0,
          maxExecutionAttempts: 3,
        },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => ({
              contractVersion: 'v1' as const,
              revisionId: req.revisionId,
              commitSha: req.commitSha,
              indexId: req.indexId,
              generation: req.generation,
              versionInfo: STRUCTURAL_VERSION_INFO,
              semanticStatus: 'SKIPPED' as const,
              semanticFailureReason: null,
              indexedFileCount: req.files.length,
              symbols: [],
              moduleEdges: [],
              diagnostics: [],
              durationMs: 2,
            })),
          },
          runSemanticSubprocess: timeoutSubprocess,
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 20, content: 'export const a=1;\n' },
          ],
        },
      },
    );

    expect(finalOutcome.status).toBe('completed');
    expect(finalOutcome.semanticStatus).toBe('DEGRADED');
    expect(finalOutcome.semanticFailedProjectCount).toBe(1);
    expect(stateFinal.indexRow.status).toBe('COMPLETED');
    expect(stateFinal.semanticProjects[0]!.status).toBe('DEGRADED');
    expect(stateFinal.semanticProjects[0]!.failureReason).toContain('SEMANTIC_TIMEOUT');
  });

  it('skips semantic execution when compiler enrichment is disabled or repository has no JS/TS files', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const runSubprocess = vi.fn();

    const stateDisabled: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    const disabledOutcome = await processRepositoryIndexing(
      makeJob(),
      makeFakePrisma(stateDisabled),
      logger,
      {
        config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: false },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(),
          },
          runSemanticSubprocess: runSubprocess,
        },
      },
    );

    expect(runSubprocess).not.toHaveBeenCalled();
    expect(disabledOutcome.semanticStatus).toBe('SKIPPED');
    expect(stateDisabled.indexRow.semanticStatus).toBe('SKIPPED');

    // Enabled enrichment on empty repository -> SKIPPED
    const stateEmpty = {
      ...stateDisabled,
      indexRow: {
        ...stateDisabled.indexRow,
        status: 'QUEUED',
        claimToken: null,
        effectiveVersionHash: null,
      },
    };
    const emptyOutcome = await processRepositoryIndexing(
      makeJob(),
      makeFakePrisma(stateEmpty),
      logger,
      {
        config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(),
          },
          runSemanticSubprocess: runSubprocess,
        },
      },
    );
    expect(runSubprocess).not.toHaveBeenCalled();
    expect(emptyOutcome.semanticStatus).toBe('SKIPPED');
  });

  it('rejects SEMANTIC_VERSION_MISMATCH as non-retryable UnrecoverableError', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    await expect(
      processRepositoryIndexing(makeJob(), makeFakePrisma(state), logger, {
        config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => ({
              contractVersion: 'v1' as const,
              revisionId: req.revisionId,
              commitSha: req.commitSha,
              indexId: req.indexId,
              generation: req.generation,
              versionInfo: STRUCTURAL_VERSION_INFO,
              semanticStatus: 'SKIPPED' as const,
              semanticFailureReason: null,
              indexedFileCount: req.files.length,
              symbols: [],
              moduleEdges: [],
              diagnostics: [],
              durationMs: 2,
            })),
          },
          runSemanticSubprocess: async () => {
            throw new SemanticSubprocessError('SEMANTIC_VERSION_MISMATCH', 'TS changed', false);
          },
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 20, content: 'export const a=1;\n' },
          ],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);

    expect(state.indexRow.status).toBe('FAILED');
    expect(state.indexRow.errorCode).toBe('SEMANTIC_VERSION_MISMATCH');
  });

  it('degrades affected configs on oversized, invalid UTF-8, or unreadable package/workspace blobs without silent fallback or duplicate diagnostics', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const limits = { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, maxFileBytes: 1024 };
    const shaTsA = '4'.repeat(40);
    const shaTsB = '5'.repeat(40);
    const shaPkg = '6'.repeat(40);
    const shaWs = '7'.repeat(40);

    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'RUNNING',
        generation: 1,
        attemptCount: 1,
        claimToken: 'claim-1',
        leaseExpiresAt: new Date(Date.now() + 60_000),
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: new Date(),
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        // Oversized tsconfig for packages/a
        {
          path: 'packages/a/tsconfig.json',
          objectSha: shaTsA,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 2048,
        },
        {
          path: 'packages/a/src/index.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
        // Invalid UTF-8 package.json in packages/b, while packages/b/tsconfig.json is valid
        {
          path: 'packages/b/package.json',
          objectSha: shaPkg,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 30,
        },
        {
          path: 'packages/b/tsconfig.json',
          objectSha: shaTsB,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 30,
        },
        {
          path: 'packages/b/src/index.ts',
          objectSha: SHA_2,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
        // Unreadable pnpm-workspace.yaml
        {
          path: 'pnpm-workspace.yaml',
          objectSha: shaWs,
          language: null,
          category: 'CONFIG',
          included: true,
          sizeBytes: 30,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    const subprocessProjects: string[] = [];
    const res = await runSemanticEnrichmentPhase({
      prisma: makeFakePrisma(state),
      logger,
      indexId: INDEX_ID,
      generationId: GEN_ID,
      generation: 1,
      claimToken: 'claim-1',
      bareRepoPath: './tmp',
      semanticVersionHash: semInfo.semanticVersionHash,
      limits,
      inventoryFiles: state.inventoryFiles,
      signal: new AbortController().signal,
      checkControlState: () => {},
      readBlobs: async ({ objectShas }) => {
        if (objectShas.length > 1) {
          throw new GitExecutionError('GIT_BLOB_INVALID_UTF8', 'invalid utf8 in batch', false);
        }
        const sha = objectShas[0]!;
        if (sha === shaPkg) {
          throw new GitExecutionError(
            'GIT_BLOB_INVALID_UTF8',
            'invalid utf8 in package.json',
            false,
          );
        }
        if (sha === shaWs) {
          throw new GitExecutionError('GIT_BLOB_MISSING', 'missing workspace yaml', false);
        }
        if (sha === shaTsB) {
          return [{ objectSha: sha, sizeBytes: 30, content: '{"include":["src/**/*"]}' }];
        }
        return [{ objectSha: sha, sizeBytes: 20, content: 'export const ok = 1;\n' }];
      },
      runSubprocess: async (opts) => {
        subprocessProjects.push(opts.request.projectKey);
        return {
          projectKey: opts.request.projectKey,
          versionInfo: semInfo,
          status: 'FULL',
          failureReason: null,
          programFileCount: 1,
          moduleResolutions: [],
          symbolEdges: [],
          diagnostics: [],
          durationMs: 5,
        };
      },
    });

    // packages/a/src/index.ts must NOT silently fall back to __fallback__
    expect(subprocessProjects).toEqual(['packages/b/tsconfig.json']);
    expect(res.projectUnits).toEqual([
      {
        key: 'packages/a/tsconfig.json',
        status: 'DEGRADED',
        failureReason: expect.stringContaining('SEMANTIC_CONFIG_TOO_LARGE'),
      },
      {
        key: 'packages/b/package.json',
        status: 'DEGRADED',
        failureReason: expect.stringContaining('GIT_BLOB_INVALID_UTF8'),
      },
      {
        key: 'packages/b/tsconfig.json',
        status: 'FULL',
        failureReason: null,
      },
      {
        key: 'pnpm-workspace.yaml',
        status: 'DEGRADED',
        failureReason: expect.stringContaining('GIT_BLOB_MISSING'),
      },
    ]);

    // Each config diagnostic is attributed once to its own file, not duplicated across projects
    expect(state.diagnostics.filter((d) => d.filePath === 'packages/a/tsconfig.json')).toHaveLength(
      1,
    );
    expect(state.diagnostics.filter((d) => d.filePath === 'packages/b/package.json')).toHaveLength(
      1,
    );
    expect(state.diagnostics.filter((d) => d.filePath === 'pnpm-workspace.yaml')).toHaveLength(1);
  });

  it('treats SEMANTIC_INVALID_EDGE_SYMBOL as non-retryable integrity failure and fails the index', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const unknownSym = 'f'.repeat(64);
    const edgeId = computeCanonicalSymbolEdgeId({
      sourceFilePath: 'src/a.ts',
      sourceSymbolId: unknownSym,
      edgeKind: 'CALLS',
      resolutionStatus: 'RESOLVED_INTERNAL',
      targetFilePath: 'src/a.ts',
      targetSymbolId: unknownSym,
      externalPackage: null,
      rawName: 'fn',
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 5,
    });

    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    await expect(
      processRepositoryIndexing(makeJob(3, 0), makeFakePrisma(state), logger, {
        config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => ({
              contractVersion: 'v1' as const,
              revisionId: req.revisionId,
              commitSha: req.commitSha,
              indexId: req.indexId,
              generation: req.generation,
              versionInfo: STRUCTURAL_VERSION_INFO,
              semanticStatus: 'SKIPPED' as const,
              semanticFailureReason: null,
              indexedFileCount: req.files.length,
              symbols: [],
              moduleEdges: [],
              diagnostics: [],
              durationMs: 2,
            })),
          },
          runSemanticSubprocess: async (opts) => ({
            projectKey: opts.request.projectKey,
            versionInfo: semInfo,
            status: 'FULL',
            failureReason: null,
            programFileCount: 1,
            moduleResolutions: [],
            symbolEdges: [
              {
                edgeId,
                edgeKind: 'CALLS',
                sourceFilePath: 'src/a.ts',
                sourceSymbolId: unknownSym,
                targetFilePath: 'src/a.ts',
                targetSymbolId: unknownSym,
                externalPackage: null,
                rawName: 'fn',
                resolutionStatus: 'RESOLVED_INTERNAL',
                resolutionReason: 'DIRECT_DECLARATION',
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 5,
                semanticSource: 'TS_COMPILER_API',
              },
            ],
            diagnostics: [],
            durationMs: 3,
          }),
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 20, content: 'export const a=1;\n' },
          ],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);

    expect(state.indexRow.status).toBe('FAILED');
    expect(state.indexRow.errorCode).toBe('SEMANTIC_INVALID_EDGE_SYMBOL');
  });

  it('rejects finalization with INDEX_COMPLETION_INCOMPLETE when persisted semantic project ledger rows are missing', async () => {
    const semInfo = getSemanticAdapterVersionInfo();
    const state: FakeState = {
      indexRow: {
        id: INDEX_ID,
        revisionId: REV_ID,
        inventoryId: INV_ID,
        analyzerVersion: '0.1.0',
        status: 'QUEUED',
        generation: 1,
        attemptCount: 0,
        claimToken: null,
        leaseExpiresAt: null,
        effectiveVersionHash: null,
        structuralVersionHash: null,
        semanticVersionHash: null,
        semanticStatus: null,
        semanticFailureReason: null,
        symbolEdgeCount: 0,
        semanticProjectCount: 0,
        semanticFailedProjectCount: 0,
        startedAt: null,
        errorCode: null,
        errorMessage: null,
      },
      inventoryFiles: [
        {
          path: 'src/a.ts',
          objectSha: SHA_1,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      symbolEdges: [],
      semanticProjects: [],
      diagnostics: [],
    };

    const cleanPrisma = makeFakePrisma(state);
    const txOrig = cleanPrisma.$transaction.bind(cleanPrisma);
    let txCall = 0;
    cleanPrisma.$transaction = vi.fn(async (cb) =>
      txOrig(async (txClient) => {
        txCall += 1;
        if (txCall === 3) {
          // Finalization tx: simulate missing ledger row
          (
            txClient.repositorySemanticProject as unknown as {
              findMany: ReturnType<typeof vi.fn>;
            }
          ).findMany = vi.fn(async () => []);
        }
        return cb(txClient);
      }),
    ) as unknown as PrismaClient['$transaction'];

    await expect(
      processRepositoryIndexing(makeJob(3, 0), cleanPrisma, logger, {
        config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
        deps: {
          getSemanticVersion: () => semInfo,
          analyzerClient: {
            getVersion: vi.fn(async () => STRUCTURAL_VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => ({
              contractVersion: 'v1' as const,
              revisionId: req.revisionId,
              commitSha: req.commitSha,
              indexId: req.indexId,
              generation: req.generation,
              versionInfo: STRUCTURAL_VERSION_INFO,
              semanticStatus: 'SKIPPED' as const,
              semanticFailureReason: null,
              indexedFileCount: req.files.length,
              symbols: [],
              moduleEdges: [],
              diagnostics: [],
              durationMs: 2,
            })),
          },
          runSemanticSubprocess: async (opts) => ({
            projectKey: opts.request.projectKey,
            versionInfo: semInfo,
            status: 'FULL',
            failureReason: null,
            programFileCount: 1,
            moduleResolutions: [],
            symbolEdges: [],
            diagnostics: [],
            durationMs: 3,
          }),
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 20, content: 'export const a=1;\n' },
          ],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);

    expect(state.indexRow.status).toBe('FAILED');
    expect(state.indexRow.errorCode).toBe('INDEX_COMPLETION_INCOMPLETE');
  });
});
