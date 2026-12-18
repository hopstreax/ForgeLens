import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import {
  type AnalyzeSymbolsRequest,
  type AnalyzeSymbolsResponse,
  type AnalyzerVersionInfo,
  OUTBOX_EVENT_INDEXING_REQUESTED,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { describe, expect, it, vi } from 'vitest';
import { GitExecutionError } from '../git/git-exec.js';
import { AnalyzerClientError } from '../indexing/analyzer-client.js';
import {
  BATCH_SPLIT_STRIDE,
  buildBoundedBatches,
  computeBatchDigest,
  computeSplitBatchIndex,
  orderSymbolsParentsFirst,
  splitBatchDeterministically,
} from '../indexing/batch-planner.js';
import { cleanupGenerationChildRows } from '../indexing/cleanup.js';
import { buildIndexingJobId, dispatchOutboxBatch, type OutboxStore } from '../outbox/dispatcher.js';
import { type IndexingAnalyzerPort, processRepositoryIndexing } from './repository-indexing.js';

const logger = createLogger({ service: 'worker-test', level: 'silent', env: 'test' });

const REV_ID = '11111111-1111-4111-8111-111111111111';
const REPO_ID = '22222222-2222-4222-8222-222222222222';
const INV_ID = '33333333-3333-4333-8333-333333333333';
const INDEX_ID = '44444444-4444-4444-8444-444444444444';
const GEN_ID = '66666666-6666-4666-8666-666666666666';
const EVENT_ID = '55555555-5555-4555-8555-555555555555';
const COMMIT_SHA = 'a'.repeat(40);
const VERSION_HASH = 'b'.repeat(64);
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);
const PARENT_SYM_ID = 'c'.repeat(64);
const CHILD_SYM_ID = 'd'.repeat(64);

const VERSION_INFO: AnalyzerVersionInfo = {
  contractVersion: 'v1',
  analyzerVersion: '0.1.0',
  normalizationVersion: '1.0.0',
  treeSitterVersion: '0.26.1',
  tsGrammarVersion: '0.23.2',
  jsGrammarVersion: '0.25.0',
  typescriptVersion: null,
  effectiveVersionHash: VERSION_HASH,
};

function makeJob(overrides: Record<string, unknown> = {}, attempts = 1, attemptsMade = 0): Job {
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
      ...overrides,
    },
    opts: { attempts },
    attemptsMade,
  } as unknown as Job;
}

function makeResponse(
  req: AnalyzeSymbolsRequest,
  overrides: Partial<AnalyzeSymbolsResponse> = {},
): AnalyzeSymbolsResponse {
  return {
    contractVersion: 'v1',
    revisionId: req.revisionId,
    commitSha: req.commitSha,
    indexId: req.indexId,
    generation: req.generation,
    versionInfo: VERSION_INFO,
    semanticStatus: 'SKIPPED',
    semanticFailureReason: null,
    indexedFileCount: req.files.length,
    symbols: [],
    moduleEdges: [],
    diagnostics: [],
    durationMs: 5,
    ...overrides,
  };
}

interface FakeIndexRow {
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
  structuralVersionHash?: string | null;
  semanticVersionHash?: string | null;
  startedAt: Date | null;
  semanticStatus?: string | null;
  semanticFailureReason?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  retentionStatus?: string;
  queuedOutboxEventId?: string | null;
}

interface FakeBatchRow {
  indexId: string;
  generation: number;
  batchIndex: number;
  batchDigest: string;
  status: string;
}

interface FakeOutcomeRow {
  indexId: string;
  generation: number;
  path: string;
  objectSha: string;
  language: string | null;
  status: string;
}

interface FakeDbState {
  indexRow: FakeIndexRow;
  inventoryFiles: Array<{
    path: string;
    objectSha: string;
    language: string | null;
    sizeBytes: number | null;
  }>;
  batches: FakeBatchRow[];
  fileOutcomes: FakeOutcomeRow[];
  symbols: Array<{ indexId: string; generation: number }>;
  moduleEdges: Array<{ indexId: string; generation: number }>;
  diagnostics: Array<{ indexId: string; generation: number }>;
}

function makeFakePrisma(state: FakeDbState): PrismaClient {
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
          if (where['id'] === state.indexRow.id) {
            Object.assign(state.indexRow, data);
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
    },
    repositoryIndexGeneration: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id?: string;
            indexId?: string;
            status?: string;
            generation?: number;
            retentionStatus?: string;
            queuedOutboxEventId?: string | null;
            claimToken?: string | null;
          };
          data: Partial<FakeIndexRow> & { attemptCount?: { increment: number } | number };
        }) => {
          const genId = state.indexRow.id === INDEX_ID ? GEN_ID : state.indexRow.id;
          const retention = state.indexRow.retentionStatus ?? 'RETAINED';
          const queuedEvt =
            state.indexRow.queuedOutboxEventId !== undefined
              ? state.indexRow.queuedOutboxEventId
              : EVENT_ID;
          if (
            (where.id === undefined || where.id === genId || where.id === state.indexRow.id) &&
            (where.indexId === undefined || where.indexId === state.indexRow.id) &&
            (where.status === undefined || where.status === state.indexRow.status) &&
            (where.generation === undefined || where.generation === state.indexRow.generation) &&
            (where.retentionStatus === undefined || where.retentionStatus === retention) &&
            (where.queuedOutboxEventId === undefined || where.queuedOutboxEventId === queuedEvt) &&
            (where.claimToken === undefined || where.claimToken === state.indexRow.claimToken)
          ) {
            const { attemptCount, ...rest } = data;
            Object.assign(state.indexRow, rest);
            if (attemptCount && typeof attemptCount === 'object' && 'increment' in attemptCount) {
              state.indexRow.attemptCount += (attemptCount as { increment: number }).increment;
            } else if (typeof attemptCount === 'number') {
              state.indexRow.attemptCount = attemptCount;
            }
            return { count: 1 };
          }
          return { count: 0 };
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
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            indexId: string;
            generation: number;
            batchIndex?: { gte: number; lte: number };
          };
        }) =>
          state.batches.filter(
            (b) =>
              b.indexId === where.indexId &&
              b.generation === where.generation &&
              (!where.batchIndex ||
                (b.batchIndex >= where.batchIndex.gte && b.batchIndex <= where.batchIndex.lte)),
          ),
      ),
      create: vi.fn(async ({ data }: { data: FakeBatchRow }) => {
        state.batches.push(data);
        return data;
      }),
      count: vi.fn(
        async ({ where }: { where: { indexId: string; generation: number } }) =>
          state.batches.filter(
            (b) => b.indexId === where.indexId && b.generation === where.generation,
          ).length,
      ),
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
      create: vi.fn(async ({ data }: { data: FakeOutcomeRow }) => {
        state.fileOutcomes.push(data);
        return data;
      }),
      createMany: vi.fn(async ({ data }: { data: FakeOutcomeRow[] }) => {
        state.fileOutcomes.push(...data);
        return { count: data.length };
      }),
      findMany: vi.fn(async ({ where }: { where: { indexId: string; generation: number } }) =>
        state.fileOutcomes.filter(
          (o) => o.indexId === where.indexId && o.generation === where.generation,
        ),
      ),
    },
    repositorySymbol: {
      findMany: vi.fn(async ({ where }: { where: { indexId: string; generation: number } }) =>
        state.symbols.filter(
          (s) => s.indexId === where.indexId && s.generation === where.generation,
        ),
      ),
      createMany: vi.fn(
        async ({ data }: { data: Array<{ indexId: string; generation: number }> }) => {
          state.symbols.push(...data);
          return { count: data.length };
        },
      ),
      count: vi.fn(
        async ({ where }: { where: { indexId: string; generation: number } }) =>
          state.symbols.filter(
            (s) => s.indexId === where.indexId && s.generation === where.generation,
          ).length,
      ),
    },
    repositorySymbolEdge: {
      createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })),
      count: vi.fn(async () => 0),
    },
    repositorySemanticProject: (() => {
      const rows: Array<{
        indexId: string;
        generation: number;
        projectKey: string;
        status: string;
        failureReason: string | null;
        edgeCount: number;
      }> = [];
      return {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: (typeof rows)[number] }) => {
          rows.push(data);
          return data;
        }),
        findMany: vi.fn(async ({ where }: { where: { indexId: string; generation: number } }) =>
          rows.filter((r) => r.indexId === where.indexId && r.generation === where.generation),
        ),
      };
    })(),
    repositoryModuleEdge: {
      createMany: vi.fn(
        async ({ data }: { data: Array<{ indexId: string; generation: number }> }) => {
          state.moduleEdges.push(...data);
          return { count: data.length };
        },
      ),
      count: vi.fn(
        async ({ where }: { where: { indexId: string; generation: number } }) =>
          state.moduleEdges.filter(
            (e) => e.indexId === where.indexId && e.generation === where.generation,
          ).length,
      ),
    },
    repositoryIndexDiagnostic: {
      create: vi.fn(async ({ data }: { data: { indexId: string; generation: number } }) => {
        state.diagnostics.push(data);
        return data;
      }),
      createMany: vi.fn(
        async ({ data }: { data: Array<{ indexId: string; generation: number }> }) => {
          state.diagnostics.push(...data);
          return { count: data.length };
        },
      ),
      count: vi.fn(
        async ({ where }: { where: { indexId: string; generation: number } }) =>
          state.diagnostics.filter(
            (d) => d.indexId === where.indexId && d.generation === where.generation,
          ).length,
      ),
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
        retentionStatus: state.indexRow.retentionStatus ?? 'RETAINED',
        queuedOutboxEventId:
          state.indexRow.queuedOutboxEventId !== undefined
            ? state.indexRow.queuedOutboxEventId
            : EVENT_ID,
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
    $queryRaw: vi.fn(async () => []),
  } as unknown as PrismaClient;
}

describe('batch-planner helpers', () => {
  it('computes deterministic batch digests independent of file order and job metadata', () => {
    const limits = {
      parseTimeoutMs: 5000,
      compilerTimeoutMs: 5000,
      maxFileBytes: 1024,
      maxAstNodes: 1000,
      compilerMaxOldSpaceMb: 256,
    };
    const d1 = computeBatchDigest({
      contractVersion: 'v1',
      analyzerVersion: '0.1.0',
      effectiveVersionHash: VERSION_HASH,
      enableCompilerEnrichment: false,
      limits,
      files: [
        { path: 'b.ts', objectSha: SHA_2, language: 'typescript' },
        { path: 'a.ts', objectSha: SHA_1, language: 'typescript' },
      ],
      configFiles: [],
    });
    const d2 = computeBatchDigest({
      contractVersion: 'v1',
      analyzerVersion: '0.1.0',
      effectiveVersionHash: VERSION_HASH,
      enableCompilerEnrichment: false,
      limits,
      files: [
        { path: 'a.ts', objectSha: SHA_1, language: 'typescript' },
        { path: 'b.ts', objectSha: SHA_2, language: 'typescript' },
      ],
      configFiles: [],
    });
    const d3 = computeBatchDigest({
      contractVersion: 'v1',
      analyzerVersion: '0.1.0',
      effectiveVersionHash: VERSION_HASH,
      enableCompilerEnrichment: true,
      limits,
      files: [
        { path: 'a.ts', objectSha: SHA_1, language: 'typescript' },
        { path: 'b.ts', objectSha: SHA_2, language: 'typescript' },
      ],
      configFiles: [],
    });

    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
  });

  it('builds bounded batches, splits deterministically, and orders parent symbols first', () => {
    const files = [
      {
        path: 'c.ts',
        objectSha: SHA_3,
        language: 'typescript' as const,
        content: 'c',
        byteLength: 60,
      },
      {
        path: 'a.ts',
        objectSha: SHA_1,
        language: 'typescript' as const,
        content: 'a',
        byteLength: 50,
      },
      {
        path: 'b.ts',
        objectSha: SHA_2,
        language: 'typescript' as const,
        content: 'b',
        byteLength: 50,
      },
    ];
    const batches = buildBoundedBatches(files, { maxFiles: 2, maxBytes: 100 });
    expect(batches.map((b) => b.map((f) => f.path))).toEqual([['a.ts', 'b.ts'], ['c.ts']]);

    const [left, right] = splitBatchDeterministically(['a.ts', 'b.ts', 'c.ts']);
    expect(left).toEqual(['a.ts', 'b.ts']);
    expect(right).toEqual(['c.ts']);

    const ordered = orderSymbolsParentsFirst([
      {
        symbolId: CHILD_SYM_ID,
        revisionId: REV_ID,
        filePath: 'a.ts',
        name: 'child',
        fullyQualifiedName: 'Parent.child',
        kind: 'METHOD',
        visibility: null,
        isExported: false,
        isDefaultExport: false,
        parentSymbolId: PARENT_SYM_ID,
        overloadIndex: 0,
        signature: null,
        parameters: [],
        returnType: null,
        startLine: 2,
        startColumn: 1,
        endLine: 2,
        endColumn: 5,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
        analyzerVersion: '0.1.0',
      },
      {
        symbolId: PARENT_SYM_ID,
        revisionId: REV_ID,
        filePath: 'a.ts',
        name: 'Parent',
        fullyQualifiedName: 'Parent',
        kind: 'CLASS',
        visibility: null,
        isExported: true,
        isDefaultExport: false,
        parentSymbolId: null,
        overloadIndex: 0,
        signature: null,
        parameters: [],
        returnType: null,
        startLine: 1,
        startColumn: 1,
        endLine: 3,
        endColumn: 1,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
        semanticSource: null,
        analyzerVersion: '0.1.0',
      },
    ]);
    expect(ordered.map((s) => s.symbolId)).toEqual([PARENT_SYM_ID, CHILD_SYM_ID]);
  });
});

describe('outbox indexing dispatch', () => {
  it('uses stable job ID index-<id>-gen-<gen> and skips stale generations without enqueuing', async () => {
    const add = vi.fn(async () => ({ id: 'ok' }) as unknown as Job);
    const markPublished = vi.fn(async () => true);

    const store: OutboxStore = {
      claimPending: vi.fn(async () => [
        {
          id: EVENT_ID,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
          aggregateType: 'RepositoryIndexGeneration',
          aggregateId: GEN_ID,
          payload: {
            schemaVersion: 'v1',
            indexId: INDEX_ID,
            generationId: GEN_ID,
            inventoryId: INV_ID,
            revisionId: REV_ID,
            repositoryId: REPO_ID,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 2,
          },
          attemptCount: 0,
          claimToken: 'tok-1',
        },
      ]),
      markPublished,
      markRetryOrFailed: vi.fn(async () => true),
      isIndexingGenerationCurrent: vi.fn(async () => true),
    };

    const res = await dispatchOutboxBatch(store, { ingestion: { add }, indexing: { add } }, logger);
    expect(res.published).toBe(1);
    expect(add).toHaveBeenCalledWith(
      OUTBOX_EVENT_INDEXING_REQUESTED,
      expect.objectContaining({ indexId: INDEX_ID, generationId: GEN_ID, generation: 2 }),
      expect.objectContaining({
        jobId: `index-${GEN_ID}-evt-${EVENT_ID}`,
        attempts: 1,
      }),
    );

    // Stale generation is fenced without calling queue.add
    add.mockClear();
    (store.isIndexingGenerationCurrent as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
    const staleRes = await dispatchOutboxBatch(
      store,
      { ingestion: { add }, indexing: { add } },
      logger,
    );
    expect(staleRes.staleFenced).toBe(1);
    expect(add).not.toHaveBeenCalled();
  });
});

describe('processRepositoryIndexing reliability', () => {
  function baseState(files: FakeDbState['inventoryFiles']): FakeDbState {
    return {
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
        startedAt: null,
      },
      inventoryFiles: files,
      batches: [],
      fileOutcomes: [],
      symbols: [],
      moduleEdges: [],
      diagnostics: [],
    };
  }

  it('handles exact batch replay and rejects conflicting batch digests', async () => {
    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 10 },
    ]);
    const limits = {
      parseTimeoutMs: 5000,
      compilerTimeoutMs: 5000,
      maxFileBytes: 1_048_576,
      maxAstNodes: 500_000,
      compilerMaxOldSpaceMb: 256,
    };
    const expectedDigest = computeBatchDigest({
      contractVersion: 'v1',
      analyzerVersion: '0.1.0',
      effectiveVersionHash: VERSION_HASH,
      enableCompilerEnrichment: false,
      limits,
      files: [{ path: 'a.ts', objectSha: SHA_1, language: 'typescript' }],
      configFiles: [],
    });

    // Simulate crash after persistence before BullMQ ack: batchIndex=1 (root 0, node 1) & outcome already exist
    state.batches.push({
      indexId: INDEX_ID,
      generation: 1,
      batchIndex: computeSplitBatchIndex(0, 1),
      batchDigest: expectedDigest,
      status: 'COMPLETED',
    });
    state.fileOutcomes.push({
      indexId: INDEX_ID,
      generation: 1,
      path: 'a.ts',
      objectSha: SHA_1,
      language: 'typescript',
      status: 'INDEXED',
    });

    const analyzeSymbols = vi.fn(async (req: AnalyzeSymbolsRequest) => makeResponse(req));
    const analyzerClient: IndexingAnalyzerPort = {
      getVersion: vi.fn(async () => VERSION_INFO),
      analyzeSymbols,
    };
    const prisma = makeFakePrisma(state);
    const outcome = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp' },
      deps: {
        analyzerClient,
        readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 10, content: 'export {};' }],
      },
    });
    expect(outcome.status).toBe('completed');
    expect(analyzeSymbols).not.toHaveBeenCalled();

    // Conflicting digest triggers terminal failure
    const conflictState = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 10 },
    ]);
    conflictState.batches.push({
      indexId: INDEX_ID,
      generation: 1,
      batchIndex: computeSplitBatchIndex(0, 1),
      batchDigest: '0'.repeat(64),
      status: 'COMPLETED',
    });
    const conflictPrisma = makeFakePrisma(conflictState);
    await expect(
      processRepositoryIndexing(makeJob(), conflictPrisma, logger, {
        config: { snapshotStorageDir: './tmp' },
        deps: {
          analyzerClient,
          readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 10, content: 'export {};' }],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);
    expect(conflictState.indexRow.status).toBe('FAILED');
    expect(conflictState.indexRow.errorCode).toBe('BATCH_DIGEST_CONFLICT');
  });

  it('splits multi-file batch on SPLIT_BATCH and marks single oversized response ABORTED', async () => {
    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
      { path: 'b.ts', objectSha: SHA_2, language: 'typescript', sizeBytes: 5 },
    ]);

    const analyzeSymbols = vi.fn(async (req: AnalyzeSymbolsRequest) => {
      if (req.files.length === 2) {
        throw new AnalyzerClientError('ANALYZER_RESPONSE_TOO_LARGE', 'too large', {
          retryable: false,
          retryDisposition: 'SPLIT_BATCH',
        });
      }
      if (req.files[0]!.path === 'b.ts') {
        throw new AnalyzerClientError('ANALYZER_RESPONSE_TOO_LARGE', 'single too large', {
          retryable: false,
          retryDisposition: 'SPLIT_BATCH',
        });
      }
      return makeResponse(req);
    });

    const prisma = makeFakePrisma(state);
    const result = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp', batchMaxFiles: 50 },
      deps: {
        analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols },
        readBlobs: async () => [
          { objectSha: SHA_1, sizeBytes: 5, content: 'const' },
          { objectSha: SHA_2, sizeBytes: 5, content: 'const' },
        ],
      },
    });

    expect(result.status).toBe('completed');
    expect(result.indexedFileCount).toBe(1);
    expect(result.abortedFileCount).toBe(1);
    expect(state.fileOutcomes.find((o) => o.path === 'a.ts')?.status).toBe('INDEXED');
    expect(state.fileOutcomes.find((o) => o.path === 'b.ts')?.status).toBe('ABORTED');
  });

  it('classifies empty file as INDEXED, invalid UTF-8 as SKIPPED_ENCODING, and missing blob as FAILED_BLOB', async () => {
    const state = baseState([
      { path: 'empty.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 0 },
      { path: 'bad-utf8.ts', objectSha: SHA_2, language: 'typescript', sizeBytes: 4 },
      { path: 'missing.ts', objectSha: SHA_3, language: 'typescript', sizeBytes: 4 },
    ]);

    const prisma = makeFakePrisma(state);
    const res = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp' },
      deps: {
        analyzerClient: {
          getVersion: vi.fn(async () => VERSION_INFO),
          analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
        },
        readBlobs: async ({ objectShas }) => {
          if (objectShas.length > 1) {
            throw new GitExecutionError('GIT_BLOB_INVALID_UTF8', 'invalid utf8', false);
          }
          const sha = objectShas[0]!;
          if (sha === SHA_1) return [{ objectSha: SHA_1, sizeBytes: 0, content: '' }];
          if (sha === SHA_2) {
            throw new GitExecutionError('GIT_BLOB_INVALID_UTF8', 'invalid utf8', false);
          }
          throw new GitExecutionError('GIT_BLOB_MISSING', 'missing blob', false);
        },
      },
    });

    expect(res.status).toBe('completed');
    expect(res.indexedFileCount).toBe(1);
    expect(res.skippedFileCount).toBe(2);
    expect(state.fileOutcomes.find((o) => o.path === 'empty.ts')?.status).toBe('INDEXED');
    expect(state.fileOutcomes.find((o) => o.path === 'bad-utf8.ts')?.status).toBe(
      'SKIPPED_ENCODING',
    );
    expect(state.fileOutcomes.find((o) => o.path === 'missing.ts')?.status).toBe('FAILED_BLOB');
  });

  it('retries transient analyzer errors locally, transitions RUNNING->QUEUED on exhaustion, and handles cancellation as CANCELLED', async () => {
    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    let calls = 0;
    const prisma = makeFakePrisma(state);

    // Local retry succeeds on attempt 2
    const okRes = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp', maxLocalRetries: 2, retryBackoffBaseMs: 0 },
      deps: {
        analyzerClient: {
          getVersion: vi.fn(async () => VERSION_INFO),
          analyzeSymbols: vi.fn(async (req) => {
            calls += 1;
            if (calls === 1) {
              throw new AnalyzerClientError('ANALYZER_TRANSPORT_ERROR', 'conn reset', {
                retryable: true,
                retryDisposition: 'RETRY_SAME_REQUEST',
              });
            }
            return makeResponse(req);
          }),
        },
        readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
        sleep: async () => undefined,
      },
    });
    expect(okRes.status).toBe('completed');
    expect(calls).toBe(2);

    // Retryable error exceeding local retries on attempt 1/3 transitions RUNNING -> QUEUED with new outbox event
    const retryState = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    const retryOutcome = await processRepositoryIndexing(
      makeJob(),
      makeFakePrisma(retryState),
      logger,
      {
        config: { snapshotStorageDir: './tmp', maxLocalRetries: 0, maxExecutionAttempts: 3 },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: vi.fn(async () => {
              throw new AnalyzerClientError('ANALYZER_BUSY', 'busy', {
                retryable: true,
                retryDisposition: 'RETRY_SAME_REQUEST',
              });
            }),
          },
          readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
        },
      },
    );
    expect(retryOutcome.status).toBe('requeued');
    expect(retryState.indexRow.status).toBe('QUEUED');
    expect(retryState.indexRow.generation).toBe(1);
    expect(retryState.indexRow.queuedOutboxEventId).toBeTruthy();
    expect(retryState.indexRow.queuedOutboxEventId).not.toBe(EVENT_ID);

    // Explicit cancellation transitions to CANCELLED and throws UnrecoverableError
    const cancelState = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    await expect(
      processRepositoryIndexing(makeJob({}, 3, 0), makeFakePrisma(cancelState), logger, {
        config: { snapshotStorageDir: './tmp' },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: vi.fn(async () => {
              throw new AnalyzerClientError('ANALYZER_CANCELLED', 'cancelled', {
                retryable: false,
                retryDisposition: 'NON_RETRYABLE',
              });
            }),
          },
          readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);
    expect(cancelState.indexRow.status).toBe('CANCELLED');
  });

  it('rejects analyzer version mismatch across batches and pins expectedEffectiveVersionHash', async () => {
    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
      { path: 'b.ts', objectSha: SHA_2, language: 'typescript', sizeBytes: 5 },
    ]);

    let batchCalls = 0;
    await expect(
      processRepositoryIndexing(makeJob(), makeFakePrisma(state), logger, {
        config: { snapshotStorageDir: './tmp', batchMaxFiles: 1 },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: vi.fn(async (req, opts) => {
              expect(opts.expectedEffectiveVersionHash).toBe(VERSION_HASH);
              batchCalls += 1;
              if (batchCalls === 2) {
                throw new AnalyzerClientError('ANALYZER_VERSION_MISMATCH', 'hash changed', {
                  retryable: false,
                  retryDisposition: 'NON_RETRYABLE',
                });
              }
              return makeResponse(req);
            }),
          },
          readBlobs: async () => [
            { objectSha: SHA_1, sizeBytes: 5, content: 'a=1;\n' },
            { objectSha: SHA_2, sizeBytes: 5, content: 'b=2;\n' },
          ],
        },
      }),
    ).rejects.toThrow(UnrecoverableError);
    expect(state.indexRow.status).toBe('FAILED');
    expect(state.indexRow.errorCode).toBe('ANALYZER_VERSION_MISMATCH');
  });

  it('maps binary split-tree nodes to collision-free batchIndex slots and replays split plans idempotently', async () => {
    expect(computeSplitBatchIndex(0, 1)).toBe(1);
    expect(computeSplitBatchIndex(0, 2)).toBe(2);
    expect(computeSplitBatchIndex(0, 3)).toBe(3);
    expect(computeSplitBatchIndex(1, 1)).toBe(BATCH_SPLIT_STRIDE + 1);
    expect(computeSplitBatchIndex(1, 2)).toBe(BATCH_SPLIT_STRIDE + 2);
    expect(() => computeSplitBatchIndex(0, BATCH_SPLIT_STRIDE)).toThrow(/exceeds maximum stride/i);

    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
      { path: 'b.ts', objectSha: SHA_2, language: 'typescript', sizeBytes: 5 },
    ]);
    const prisma = makeFakePrisma(state);
    const analyzeSymbols = vi.fn(async (req: AnalyzeSymbolsRequest) => {
      if (req.files.length === 2) {
        throw new AnalyzerClientError('ANALYZER_RESPONSE_TOO_LARGE', 'too large', {
          retryable: false,
          retryDisposition: 'SPLIT_BATCH',
        });
      }
      return makeResponse(req);
    });

    const first = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp', batchMaxFiles: 50 },
      deps: {
        analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols },
        readBlobs: async () => [
          { objectSha: SHA_1, sizeBytes: 5, content: 'const' },
          { objectSha: SHA_2, sizeBytes: 5, content: 'const' },
        ],
      },
    });
    expect(first.status).toBe('completed');
    // Left child = node 2, Right child = node 3 (root node 1 was never reused)
    expect(state.batches.map((b) => b.batchIndex)).toEqual([2, 3]);

    // Replay with the same persisted split plan skips analyzer calls for both leaf nodes
    state.indexRow.status = 'QUEUED';
    state.indexRow.claimToken = null;
    state.indexRow.queuedOutboxEventId = EVENT_ID;
    analyzeSymbols.mockClear();
    const second = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp', batchMaxFiles: 50 },
      deps: {
        analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols },
        readBlobs: async () => [
          { objectSha: SHA_1, sizeBytes: 5, content: 'const' },
          { objectSha: SHA_2, sizeBytes: 5, content: 'const' },
        ],
      },
    });
    expect(second.status).toBe('completed');
    // Pre-execution descendant check follows persisted nodes 2 and 3 directly: ZERO analyzer calls!
    expect(analyzeSymbols).toHaveBeenCalledTimes(0);
    expect(state.batches.map((b) => b.batchIndex)).toEqual([2, 3]);
  });

  it('distinguishes graceful shutdown (QUEUED, retryable) from explicit cancellation (CANCELLED) and handles crash before persistence', async () => {
    const shutdownState = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    const shutdownController = new AbortController();
    shutdownController.abort();

    const shutdownOutcome = await processRepositoryIndexing(
      makeJob(),
      makeFakePrisma(shutdownState),
      logger,
      {
        shutdownSignal: shutdownController.signal,
        config: { snapshotStorageDir: './tmp' },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
          },
          readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
        },
      },
    );
    expect(shutdownOutcome).toMatchObject({ status: 'requeued', reason: 'shutdown' });
    expect(shutdownState.indexRow.status).toBe('QUEUED');
    expect(shutdownState.indexRow.generation).toBe(1);
    expect(shutdownState.indexRow.claimToken).toBeNull();

    // Crash after analyzer response but before persistence -> retries cleanly & completes
    const crashState = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    const crashPrisma = makeFakePrisma(crashState);
    const origTx = crashPrisma.$transaction;
    let txCalls = 0;
    (crashPrisma as unknown as { $transaction: typeof origTx }).$transaction = vi.fn(async (cb) => {
      txCalls += 1;
      if (txCalls === 1) {
        throw new GitExecutionError(
          'GIT_EXEC_FAILED',
          'simulated transient crash before persistence',
          true,
        );
      }
      return origTx(cb);
    });

    const crashedOut = await processRepositoryIndexing(makeJob(), crashPrisma, logger, {
      config: { snapshotStorageDir: './tmp', maxExecutionAttempts: 3 },
      deps: {
        analyzerClient: {
          getVersion: vi.fn(async () => VERSION_INFO),
          analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
        },
        readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
      },
    });
    expect(crashedOut.status).toBe('requeued');
    expect(crashState.batches).toHaveLength(0);

    // Retry re-runs cleanly using the newly authorized outbox event
    const recovered = await processRepositoryIndexing(
      makeJob({ outboxEventId: crashState.indexRow.queuedOutboxEventId }),
      crashPrisma,
      logger,
      {
        config: { snapshotStorageDir: './tmp', maxExecutionAttempts: 3 },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
          },
          readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
        },
      },
    );
    expect(recovered.status).toBe('completed');
    expect(crashState.batches).toHaveLength(1);
  });

  it('safely ignores an in-flight heartbeat returning false after COMPLETED commits', async () => {
    const state = baseState([
      { path: 'a.ts', objectSha: SHA_1, language: 'typescript', sizeBytes: 5 },
    ]);
    const prisma = makeFakePrisma(state);
    // Simulate renewal returning 0 rows (e.g. after COMPLETED committed)
    (prisma as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw = vi.fn(
      async () => 0,
    );

    const out = await processRepositoryIndexing(makeJob(), prisma, logger, {
      leaseRenewIntervalMs: 5,
      config: { snapshotStorageDir: './tmp' },
      deps: {
        analyzerClient: {
          getVersion: vi.fn(async () => VERSION_INFO),
          analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
        },
        readBlobs: async () => [{ objectSha: SHA_1, sizeBytes: 5, content: 'x=1;\n' }],
      },
    });
    expect(out.status).toBe('completed');
    expect(state.indexRow.status).toBe('COMPLETED');
  });

  it('preserves DEGRADED semantic status when project 1 is DEGRADED and project 2 is FULL', async () => {
    const state = baseState([
      {
        path: 'packages/a/a.ts',
        objectSha: SHA_1,
        language: 'typescript',
        sizeBytes: 5,
        included: true,
        category: 'SOURCE',
      } as unknown as FakeDbState['inventoryFiles'][number],
      {
        path: 'packages/b/b.ts',
        objectSha: SHA_2,
        language: 'typescript',
        sizeBytes: 5,
        included: true,
        category: 'SOURCE',
      } as unknown as FakeDbState['inventoryFiles'][number],
    ]);
    state.inventoryFiles.push(
      {
        path: 'packages/a/tsconfig.json',
        objectSha: '4'.repeat(40),
        language: null,
        sizeBytes: 12,
        included: true,
        category: 'CONFIG',
      } as unknown as FakeDbState['inventoryFiles'][number],
      {
        path: 'packages/b/tsconfig.json',
        objectSha: '5'.repeat(40),
        language: null,
        sizeBytes: 12,
        included: true,
        category: 'CONFIG',
      } as unknown as FakeDbState['inventoryFiles'][number],
    );
    const prisma = makeFakePrisma(state);

    const out = await processRepositoryIndexing(makeJob(), prisma, logger, {
      config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
      deps: {
        analyzerClient: {
          getVersion: vi.fn(async () => VERSION_INFO),
          analyzeSymbols: vi.fn(async (req) => makeResponse(req)),
        },
        runSemanticSubprocess: vi.fn(async (opts) => ({
          projectKey: opts.request.projectKey,
          versionInfo: {
            semanticContractVersion: 'v2' as const,
            semanticAdapterVersion: '0.1.0',
            semanticNormalizationVersion: '1.0.0',
            typescriptVersion: '5.9.3',
            semanticVersionHash: opts.request.expectedSemanticVersionHash,
          },
          status:
            opts.request.projectKey === 'packages/a/tsconfig.json'
              ? ('DEGRADED' as const)
              : ('FULL' as const),
          failureReason:
            opts.request.projectKey === 'packages/a/tsconfig.json'
              ? 'PROJECT_A_COMPILER_TIMEOUT'
              : null,
          programFileCount: 1,
          moduleResolutions: [],
          symbolEdges: [],
          diagnostics: [],
          durationMs: 5,
        })),
        readBlobs: async ({ objectShas }) =>
          objectShas.map((sha) => ({
            objectSha: sha,
            sizeBytes: 12,
            content:
              sha === '4'.repeat(40) || sha === '5'.repeat(40)
                ? '{"include":["**/*"]}'
                : 'export const x = 1;\n',
          })),
      },
    });

    expect(out.status).toBe('completed');
    expect(state.indexRow.semanticStatus).toBe('DEGRADED');
    expect(state.indexRow.semanticFailureReason).toContain('PROJECT_A_COMPILER_TIMEOUT');
  });

  it('executes cleanupGenerationChildRows in strict FK-safe deletion order', async () => {
    const deletedTables: string[] = [];
    const fakePrisma = {
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        const match = /DELETE FROM\s+([a-z_]+)/i.exec(sql);
        if (match?.[1]) {
          deletedTables.push(match[1]);
        }
        return 0;
      }),
    } as unknown as PrismaClient;

    await cleanupGenerationChildRows(fakePrisma, {
      indexId: INDEX_ID,
      generation: 1,
      batchSize: 100,
    });

    expect(deletedTables).toEqual([
      'repository_index_diagnostics',
      'repository_symbol_edges',
      'repository_semantic_projects',
      'repository_module_edges',
      'repository_index_file_outcomes',
      'repository_symbols',
      'repository_index_batches',
    ]);
  });
});
