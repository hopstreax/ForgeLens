import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import {
  type AnalyzeSymbolsRequest,
  type AnalyzeSymbolsResponse,
  type AnalyzerVersionInfo,
  computeCanonicalSymbolEdgeId,
  computeCanonicalSymbolId,
  OUTBOX_EVENT_INDEXING_REQUESTED,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { computeBatchDigest, computeSplitBatchIndex } from '../indexing/batch-planner.js';
import { cleanupOldGenerations, sweepStaleIndexGenerations } from '../indexing/cleanup.js';
import { buildIndexingJobId } from '../outbox/dispatcher.js';
import { recoverExpiredIndexes } from '../outbox/recovery.js';
import { getSemanticAdapterVersionInfo } from '../semantic/subprocess-contracts.js';
import { runSemanticSubprocess, SemanticSubprocessError } from '../semantic/subprocess-runner.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';
import { findVisibleCompletedIndex, processRepositoryIndexing } from './repository-indexing.js';
import { processRepositoryInventory } from './repository-inventory.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';
const logger = createLogger({ service: 'worker-int-test', level: 'silent', env: 'test' });
const VERSION_HASH = 'a'.repeat(64);
const COMMIT_SHA = 'b'.repeat(40);
const BLOB_SHA = 'c'.repeat(40);
const PARENT_SYM_ID = 'd'.repeat(64);
const CHILD_SYM_ID = 'e'.repeat(64);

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

let prisma: PrismaClient;
let dbAvailable = false;

beforeAll(async () => {
  prisma = createPrismaClient(DB_URL);
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbAvailable = true;
  } catch {
    dbAvailable = false;
  }
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function seedRepoRevisionInventory(options?: { withEligibleFile?: boolean }) {
  const unique = randomUUID().slice(0, 8);
  const repo = await prisma.repository.create({
    data: {
      canonicalUrl: `https://github.com/forgelens-test/repo-${unique}`,
      provider: 'GITHUB',
      owner: 'forgelens-test',
      name: `repo-${unique}`,
    },
  });
  const rev = await prisma.repositoryRevision.create({
    data: {
      repositoryId: repo.id,
      commitSha: COMMIT_SHA,
      requestedRef: 'main',
      snapshotStatus: 'COMPLETED',
    },
  });
  await prisma.repositorySnapshot.create({
    data: {
      revisionId: rev.id,
      status: 'VERIFIED',
      storageKey: `github/forgelens-test/repo-${unique}/${COMMIT_SHA}`,
      objectFormat: 'sha1',
      verifiedAt: new Date(),
    },
  });
  const inv = await prisma.repositoryInventory.create({
    data: {
      revisionId: rev.id,
      inventoryVersion: '1.0.0',
      idempotencyKey: `${rev.id}:1.0.0`,
      status: 'QUEUED',
      generation: 1,
    },
  });
  if (options?.withEligibleFile) {
    await prisma.repositoryInventoryFile.create({
      data: {
        inventoryId: inv.id,
        generation: 1,
        path: 'src/index.ts',
        objectSha: BLOB_SHA,
        objectType: 'BLOB',
        fileMode: '100644',
        sizeBytes: 32,
        isExecutable: false,
        language: 'typescript',
        category: 'SOURCE',
        included: true,
      },
    });
  }
  return { repo, rev, inv };
}

describe('repository-indexing PostgreSQL integration', () => {
  it('atomically creates RepositoryIndex and OutboxEvent on inventory completion', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory();
    try {
      const job = {
        id: `inventory-${inv.id}-gen-1`,
        data: {
          schemaVersion: 'v1',
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha: COMMIT_SHA,
          inventoryVersion: '1.0.0',
          generation: 1,
          outboxEventId: randomUUID(),
        },
        opts: { attempts: 3 },
        attemptsMade: 0,
      } as unknown as Job;

      const out = await processRepositoryInventory(job, prisma, logger, {
        config: { enableAutoIndexing: true, analyzerVersion: '0.1.0' },
        deps: {
          verifySnapshot: async () => undefined,
          enumerateTree: async () => [
            {
              fileMode: '100644',
              objectType: 'BLOB',
              objectSha: BLOB_SHA,
              sizeBytes: 12,
              isExecutable: false,
              path: 'src/index.ts',
            },
          ],
        },
      });
      expect(out.status).toBe('completed');

      const index = await prisma.repositoryIndex.findUnique({
        where: { idempotencyKey: `${rev.id}:0.1.0` },
      });
      expect(index).not.toBeNull();
      expect(index!.status).toBe('QUEUED');
      expect(index!.inventoryId).toBe(inv.id);

      const events = await prisma.outboxEvent.findMany({
        where: {
          aggregateType: 'RepositoryIndex',
          aggregateId: index!.id,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
        },
      });
      expect(events).toHaveLength(1);
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndex' },
      });
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('supports completion with parent/child symbols, visibility filtering, concurrent claim protection, lease recovery, and old-generation cleanup', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: {
          status: 'COMPLETED',
          eligibleCount: 1,
          discoveredCount: 1,
          completedAt: new Date(),
        },
      });

      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
          eligibleFileCount: 1,
        },
      });

      // Seed stale generation 0 rows with parent -> child symbol hierarchy
      await prisma.repositoryIndex.update({ where: { id: index.id }, data: { generation: 2 } });
      await prisma.repositorySymbol.createMany({
        data: [
          {
            indexId: index.id,
            generation: 1,
            symbolId: PARENT_SYM_ID,
            filePath: 'src/index.ts',
            name: 'OldParent',
            kind: 'CLASS',
            overloadIndex: 0,
            parametersJson: [],
            startLine: 1,
            startColumn: 1,
            endLine: 3,
            endColumn: 1,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
          {
            indexId: index.id,
            generation: 1,
            symbolId: CHILD_SYM_ID,
            filePath: 'src/index.ts',
            name: 'oldChild',
            kind: 'METHOD',
            parentSymbolId: PARENT_SYM_ID,
            overloadIndex: 0,
            parametersJson: [],
            startLine: 2,
            startColumn: 1,
            endLine: 2,
            endColumn: 5,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
        ],
      });

      // While QUEUED, nothing is visible to consumers
      expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

      // Simulate active unexpired lease -> second claim throws ActiveLeaseHeldError
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: {
          status: 'RUNNING',
          claimToken: 'live-worker',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      const makeIdxJob = (gen: number) =>
        ({
          id: buildIndexingJobId(index.id, gen),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: gen,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 3 },
          attemptsMade: 0,
        }) as unknown as Job;

      await expect(
        processRepositoryIndexing(makeIdxJob(2), prisma, logger, {
          deps: {
            analyzerClient: {
              getVersion: vi.fn(async () => VERSION_INFO),
              analyzeSymbols: vi.fn(),
            },
          },
        }),
      ).rejects.toThrow(ActiveLeaseHeldError);

      // Expire the lease and run durable recovery -> bumps generation to 3 and emits outbox event
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      const recovered = await recoverExpiredIndexes(prisma, logger, { batchSize: 10 });
      expect(recovered.some((r) => r.id === index.id && r.generation === 3)).toBe(true);

      // Stale generation 2 job is skipped safely
      const staleOut = await processRepositoryIndexing(makeIdxJob(2), prisma, logger, {
        deps: {
          analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols: vi.fn() },
        },
      });
      expect(staleOut).toEqual({ status: 'skipped', reason: 'stale_generation' });

      // Generation 3 runs, inserts child -> parent symbols ordered safely, completes, and cleans up gen 1
      const analyzeSymbols = vi.fn(
        async (req: AnalyzeSymbolsRequest): Promise<AnalyzeSymbolsResponse> => ({
          contractVersion: 'v1',
          revisionId: req.revisionId,
          commitSha: req.commitSha,
          indexId: req.indexId,
          generation: req.generation,
          versionInfo: VERSION_INFO,
          semanticStatus: 'SKIPPED',
          semanticFailureReason: null,
          indexedFileCount: 1,
          symbols: [
            {
              symbolId: CHILD_SYM_ID,
              revisionId: req.revisionId,
              filePath: 'src/index.ts',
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
              revisionId: req.revisionId,
              filePath: 'src/index.ts',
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
          ],
          moduleEdges: [],
          diagnostics: [],
          durationMs: 4,
        }),
      );

      const done = await processRepositoryIndexing(makeIdxJob(3), prisma, logger, {
        deps: {
          analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols },
          readBlobs: async () => [
            { objectSha: BLOB_SHA, sizeBytes: 12, content: 'class Parent{}' },
          ],
        },
      });
      expect(done.status).toBe('completed');
      expect(done.symbolCount).toBe(2);

      // Visible completed index returns ONLY generation 3 rows
      const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(visible).not.toBeNull();
      expect(visible!.index.generation).toBe(3);
      expect(visible!.symbols).toHaveLength(2);

      // Confirm stale generation 1 rows were deleted cleanly (leaves before parents)
      const staleSymbols = await prisma.repositorySymbol.count({
        where: { indexId: index.id, generation: 1 },
      });
      expect(staleSymbols).toBe(0);

      // Re-running cleanupOldGenerations is idempotent
      const reClean = await cleanupOldGenerations(prisma, logger, {
        indexId: index.id,
        keepGeneration: 3,
      });
      expect(reClean.cleanedGenerations).toEqual([]);
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndex' },
      });
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('durable sweeper cleans FAILED and stale-generation rows under concurrent calls while never deleting active generation rows', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: {
          status: 'COMPLETED',
          eligibleCount: 1,
          discoveredCount: 1,
          completedAt: new Date(),
        },
      });

      const activeIndex = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'RUNNING',
          generation: 2,
          eligibleFileCount: 1,
        },
      });

      // Seed active generation 2 symbol (must NEVER be deleted)
      await prisma.repositorySymbol.create({
        data: {
          indexId: activeIndex.id,
          generation: 2,
          symbolId: PARENT_SYM_ID,
          filePath: 'src/index.ts',
          name: 'ActiveSymbol',
          kind: 'CLASS',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 3,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });

      // Seed stale generation 1 parent->child symbols (MUST be deleted)
      await prisma.repositorySymbol.createMany({
        data: [
          {
            indexId: activeIndex.id,
            generation: 1,
            symbolId: PARENT_SYM_ID,
            filePath: 'src/index.ts',
            name: 'StaleParent',
            kind: 'CLASS',
            overloadIndex: 0,
            parametersJson: [],
            startLine: 1,
            startColumn: 1,
            endLine: 3,
            endColumn: 1,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
          {
            indexId: activeIndex.id,
            generation: 1,
            symbolId: CHILD_SYM_ID,
            filePath: 'src/index.ts',
            name: 'staleChild',
            kind: 'METHOD',
            parentSymbolId: PARENT_SYM_ID,
            overloadIndex: 0,
            parametersJson: [],
            startLine: 2,
            startColumn: 1,
            endLine: 2,
            endColumn: 5,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
        ],
      });

      // Seed a separate FAILED index with child rows (MUST be deleted)
      const failedIndex = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.2.0',
          idempotencyKey: `${rev.id}:0.2.0`,
          status: 'FAILED',
          generation: 1,
          eligibleFileCount: 1,
        },
      });
      await prisma.repositoryIndexFileOutcome.create({
        data: {
          indexId: failedIndex.id,
          generation: 1,
          path: 'src/index.ts',
          objectSha: BLOB_SHA,
          language: 'typescript',
          status: 'INDEXED',
        },
      });

      // Run two concurrent sweepers (simulates multi-worker recovery ticks)
      await Promise.all([
        sweepStaleIndexGenerations(prisma, logger, { maxTargets: 10, batchSize: 10 }),
        sweepStaleIndexGenerations(prisma, logger, { maxTargets: 10, batchSize: 10 }),
      ]);

      // Stale generation 1 rows and FAILED index rows are gone
      expect(
        await prisma.repositorySymbol.count({ where: { indexId: activeIndex.id, generation: 1 } }),
      ).toBe(0);
      expect(
        await prisma.repositoryIndexFileOutcome.count({
          where: { indexId: failedIndex.id, generation: 1 },
        }),
      ).toBe(0);

      // Active generation 2 symbol is strictly preserved
      expect(
        await prisma.repositorySymbol.count({ where: { indexId: activeIndex.id, generation: 2 } }),
      ).toBe(1);

      // Subsequent tick is idempotent
      const secondSweep = await sweepStaleIndexGenerations(prisma, logger, { maxTargets: 10 });
      expect(secondSweep.some((t) => t.indexId === activeIndex.id && t.generation === 2)).toBe(
        false,
      );
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('rejects changed split-plan config on partial generation 1 and replays exact split plan cleanly on retry', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory();
    const SHA_B = 'f'.repeat(40);
    try {
      await prisma.repositoryInventoryFile.createMany({
        data: [
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'src/a.ts',
            objectSha: BLOB_SHA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 10,
            isExecutable: false,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'src/b.ts',
            objectSha: SHA_B,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: 10,
            isExecutable: false,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
        ],
      });
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: {
          status: 'COMPLETED',
          eligibleCount: 2,
          discoveredCount: 2,
          completedAt: new Date(),
        },
      });

      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
          eligibleFileCount: 2,
        },
      });

      const origLimits = {
        parseTimeoutMs: 5000,
        compilerTimeoutMs: 5000,
        maxFileBytes: 1_048_576,
        maxAstNodes: 500_000,
        compilerMaxOldSpaceMb: 256,
      };
      const leftBatchIndex = computeSplitBatchIndex(0, 2);
      const leftDigest = computeBatchDigest({
        contractVersion: 'v1',
        analyzerVersion: '0.1.0',
        effectiveVersionHash: VERSION_HASH,
        enableCompilerEnrichment: false,
        limits: origLimits,
        files: [{ path: 'src/a.ts', objectSha: BLOB_SHA, language: 'typescript' }],
        configFiles: [],
      });

      // Simulate generation 1 crashing after persisting ONLY the left split child (node 2)
      await prisma.repositoryIndexBatch.create({
        data: {
          indexId: index.id,
          generation: 1,
          batchIndex: leftBatchIndex,
          batchDigest: leftDigest,
          fileCount: 1,
          symbolCount: 0,
          edgeCount: 0,
          diagnosticCount: 0,
          status: 'COMPLETED',
        },
      });
      await prisma.repositoryIndexFileOutcome.create({
        data: {
          indexId: index.id,
          generation: 1,
          path: 'src/a.ts',
          objectSha: BLOB_SHA,
          language: 'typescript',
          status: 'INDEXED',
        },
      });

      const job = {
        id: buildIndexingJobId(index.id, 1),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha: COMMIT_SHA,
          analyzerVersion: '0.1.0',
          generation: 1,
          outboxEventId: randomUUID(),
        },
        opts: { attempts: 3 },
        attemptsMade: 0,
      } as unknown as Job;

      const makeResp = (req: AnalyzeSymbolsRequest): AnalyzeSymbolsResponse => ({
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
        durationMs: 2,
      });

      // 1. Retry with CHANGED splitting/limit config -> rejected with BATCH_DIGEST_CONFLICT (FAILED)
      const analyzeChanged = vi.fn(async (req: AnalyzeSymbolsRequest) => makeResp(req));
      await expect(
        processRepositoryIndexing(job, prisma, logger, {
          config: { ...origLimits, parseTimeoutMs: 9999, batchMaxFiles: 50 },
          deps: {
            analyzerClient: {
              getVersion: vi.fn(async () => VERSION_INFO),
              analyzeSymbols: analyzeChanged,
            },
            readBlobs: async () => [
              { objectSha: BLOB_SHA, sizeBytes: 10, content: 'export const a = 1;' },
              { objectSha: SHA_B, sizeBytes: 10, content: 'export const b = 2;' },
            ],
          },
        }),
      ).rejects.toThrow(/Conflicting batch digest/i);
      expect(analyzeChanged).not.toHaveBeenCalled();

      const afterConflict = await prisma.repositoryIndex.findUnique({ where: { id: index.id } });
      expect(afterConflict!.status).toBe('FAILED');
      expect(afterConflict!.errorCode).toBe('BATCH_DIGEST_CONFLICT');
      // Nothing visible while FAILED
      expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

      // 2. Start fresh generation 2 with consistent config & verify exact split replay
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: {
          status: 'QUEUED',
          generation: 2,
          errorCode: null,
          errorMessage: null,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      await prisma.repositoryIndexBatch.create({
        data: {
          indexId: index.id,
          generation: 2,
          batchIndex: leftBatchIndex,
          batchDigest: leftDigest,
          fileCount: 1,
          symbolCount: 0,
          edgeCount: 0,
          diagnosticCount: 0,
          status: 'COMPLETED',
        },
      });
      await prisma.repositoryIndexFileOutcome.create({
        data: {
          indexId: index.id,
          generation: 2,
          path: 'src/a.ts',
          objectSha: BLOB_SHA,
          language: 'typescript',
          status: 'INDEXED',
        },
      });

      const job2 = {
        ...job,
        id: buildIndexingJobId(index.id, 2),
        data: { ...(job.data as Record<string, unknown>), generation: 2 },
      } as unknown as Job;
      const analyzeReplay = vi.fn(async (req: AnalyzeSymbolsRequest) => makeResp(req));
      const done = await processRepositoryIndexing(job2, prisma, logger, {
        config: { ...origLimits, batchMaxFiles: 50 },
        deps: {
          analyzerClient: {
            getVersion: vi.fn(async () => VERSION_INFO),
            analyzeSymbols: analyzeReplay,
          },
          readBlobs: async () => [
            { objectSha: BLOB_SHA, sizeBytes: 10, content: 'export const a = 1;' },
            { objectSha: SHA_B, sizeBytes: 10, content: 'export const b = 2;' },
          ],
        },
      });
      expect(done.status).toBe('completed');
      // Only right leaf (src/b.ts) called analyzer; left leaf (src/a.ts) replayed from ledger
      expect(analyzeReplay).toHaveBeenCalledTimes(1);
      expect(analyzeReplay.mock.calls[0]![0].files.map((f) => f.path)).toEqual(['src/b.ts']);

      const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(visible).not.toBeNull();
      expect(visible!.index.generation).toBe(2);
      expect(visible!.batches.map((b) => b.batchIndex).sort()).toEqual([2, 3]);
      expect(visible!.fileOutcomes).toHaveLength(2);
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('enforces RepositorySemanticProject and RepositorySymbolEdge constraints and composite FKs', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: {
          status: 'COMPLETED',
          eligibleCount: 1,
          discoveredCount: 1,
          completedAt: new Date(),
        },
      });

      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'COMPLETED',
          generation: 1,
        },
      });

      await prisma.repositorySymbol.create({
        data: {
          indexId: index.id,
          generation: 1,
          symbolId: PARENT_SYM_ID,
          filePath: 'src/index.ts',
          name: 'callerFn',
          kind: 'FUNCTION',
          isExported: true,
          isDefaultExport: false,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 5,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });
      await prisma.repositorySymbol.create({
        data: {
          indexId: index.id,
          generation: 1,
          symbolId: CHILD_SYM_ID,
          filePath: 'src/index.ts',
          name: 'calleeFn',
          kind: 'FUNCTION',
          isExported: false,
          isDefaultExport: false,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 7,
          startColumn: 1,
          endLine: 10,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });

      // RepositorySemanticProject constraints: DEGRADED requires non-null failureReason; FULL requires null
      await expect(
        prisma.repositorySemanticProject.create({
          data: {
            indexId: index.id,
            generation: 1,
            projectKey: 'tsconfig.json',
            configPath: 'tsconfig.json',
            semanticVersionHash: VERSION_HASH,
            inputDigest: VERSION_HASH,
            outputDigest: VERSION_HASH,
            status: 'DEGRADED',
            failureReason: null,
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.repositorySemanticProject.create({
          data: {
            indexId: index.id,
            generation: 1,
            projectKey: 'tsconfig.json',
            configPath: 'tsconfig.json',
            semanticVersionHash: VERSION_HASH,
            inputDigest: VERSION_HASH,
            outputDigest: VERSION_HASH,
            status: 'FULL',
            failureReason: 'SHOULD_BE_NULL',
          },
        }),
      ).rejects.toThrow();

      await expect(
        prisma.repositorySemanticProject.create({
          data: {
            indexId: index.id,
            generation: 1,
            projectKey: 'tsconfig.json',
            configPath: 'tsconfig.json',
            semanticVersionHash: VERSION_HASH,
            inputDigest: VERSION_HASH,
            outputDigest: VERSION_HASH,
            status: 'FULL',
            failureReason: null,
            edgeCount: -1,
          },
        }),
      ).rejects.toThrow();

      const validProj = await prisma.repositorySemanticProject.create({
        data: {
          indexId: index.id,
          generation: 1,
          projectKey: 'tsconfig.json',
          configPath: 'tsconfig.json',
          semanticVersionHash: VERSION_HASH,
          inputDigest: VERSION_HASH,
          outputDigest: VERSION_HASH,
          status: 'FULL',
          failureReason: null,
          fileCount: 1,
          edgeCount: 2,
        },
      });
      expect(validProj.status).toBe('FULL');

      // RepositorySymbolEdge constraints: RESOLVED_INTERNAL requires targetFilePath & targetSymbolId
      await expect(
        prisma.repositorySymbolEdge.create({
          data: {
            indexId: index.id,
            generation: 1,
            edgeId: '1'.repeat(64),
            edgeKind: 'CALLS',
            sourceFilePath: 'src/index.ts',
            sourceSymbolId: PARENT_SYM_ID,
            targetFilePath: 'src/index.ts',
            targetSymbolId: null,
            rawName: 'calleeFn',
            resolutionStatus: 'RESOLVED_INTERNAL',
            startLine: 2,
            startColumn: 3,
            endLine: 2,
            endColumn: 11,
            semanticSource: 'TS_COMPILER_API',
          },
        }),
      ).rejects.toThrow();

      // Composite FK rejects non-existent targetSymbolId in this generation
      await expect(
        prisma.repositorySymbolEdge.create({
          data: {
            indexId: index.id,
            generation: 1,
            edgeId: '2'.repeat(64),
            edgeKind: 'CALLS',
            sourceFilePath: 'src/index.ts',
            sourceSymbolId: PARENT_SYM_ID,
            targetFilePath: 'src/index.ts',
            targetSymbolId: 'f'.repeat(64),
            rawName: 'missingFn',
            resolutionStatus: 'RESOLVED_INTERNAL',
            startLine: 2,
            startColumn: 3,
            endLine: 2,
            endColumn: 12,
            semanticSource: 'TS_COMPILER_API',
          },
        }),
      ).rejects.toThrow();

      // RESOLVED_EXTERNAL requires non-empty externalPackage and null target fields
      await expect(
        prisma.repositorySymbolEdge.create({
          data: {
            indexId: index.id,
            generation: 1,
            edgeId: '3'.repeat(64),
            edgeKind: 'IMPORTS_SYMBOL',
            sourceFilePath: 'src/index.ts',
            sourceSymbolId: null,
            externalPackage: null,
            rawName: 'z',
            resolutionStatus: 'RESOLVED_EXTERNAL',
            startLine: 1,
            startColumn: 10,
            endLine: 1,
            endColumn: 11,
            semanticSource: 'TS_COMPILER_API',
          },
        }),
      ).rejects.toThrow();

      // Empty span rejected by chk_symbol_edge_span
      await expect(
        prisma.repositorySymbolEdge.create({
          data: {
            indexId: index.id,
            generation: 1,
            edgeId: '4'.repeat(64),
            edgeKind: 'CALLS',
            sourceFilePath: 'src/index.ts',
            sourceSymbolId: PARENT_SYM_ID,
            rawName: 'unknown',
            resolutionStatus: 'UNRESOLVED',
            startLine: 2,
            startColumn: 5,
            endLine: 2,
            endColumn: 5,
            semanticSource: 'TS_COMPILER_API',
          },
        }),
      ).rejects.toThrow();

      const validInternal = await prisma.repositorySymbolEdge.create({
        data: {
          indexId: index.id,
          generation: 1,
          edgeId: '5'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/index.ts',
          sourceSymbolId: PARENT_SYM_ID,
          targetFilePath: 'src/index.ts',
          targetSymbolId: CHILD_SYM_ID,
          rawName: 'calleeFn',
          resolutionStatus: 'RESOLVED_INTERNAL',
          startLine: 2,
          startColumn: 3,
          endLine: 2,
          endColumn: 11,
          semanticSource: 'TS_COMPILER_API',
        },
      });
      expect(validInternal.targetSymbolId).toBe(CHILD_SYM_ID);

      const validExternal = await prisma.repositorySymbolEdge.create({
        data: {
          indexId: index.id,
          generation: 1,
          edgeId: '6'.repeat(64),
          edgeKind: 'IMPORTS_SYMBOL',
          sourceFilePath: 'src/index.ts',
          sourceSymbolId: null,
          externalPackage: 'zod',
          rawName: 'z',
          resolutionStatus: 'RESOLVED_EXTERNAL',
          startLine: 1,
          startColumn: 10,
          endLine: 1,
          endColumn: 11,
          semanticSource: 'TS_COMPILER_API',
        },
      });
      expect(validExternal.externalPackage).toBe('zod');
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('cleans up stale semantic projects and symbol edges before symbols while preserving active generation', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: {
          status: 'COMPLETED',
          eligibleCount: 1,
          discoveredCount: 1,
          completedAt: new Date(),
        },
      });

      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'COMPLETED',
          generation: 2,
        },
      });

      // Seed stale generation 1 with symbols + semantic project + symbol edge referencing symbols
      await prisma.repositorySymbol.create({
        data: {
          indexId: index.id,
          generation: 1,
          symbolId: PARENT_SYM_ID,
          filePath: 'src/index.ts',
          name: 'staleCaller',
          kind: 'FUNCTION',
          isExported: true,
          isDefaultExport: false,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 3,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });
      await prisma.repositorySemanticProject.create({
        data: {
          indexId: index.id,
          generation: 1,
          projectKey: 'tsconfig.json',
          configPath: 'tsconfig.json',
          semanticVersionHash: VERSION_HASH,
          inputDigest: VERSION_HASH,
          outputDigest: VERSION_HASH,
          status: 'DEGRADED',
          failureReason: 'COMPILER_TIMEOUT',
        },
      });
      await prisma.repositorySymbolEdge.create({
        data: {
          indexId: index.id,
          generation: 1,
          edgeId: '7'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/index.ts',
          sourceSymbolId: PARENT_SYM_ID,
          targetFilePath: 'src/index.ts',
          targetSymbolId: PARENT_SYM_ID,
          rawName: 'staleCaller',
          resolutionStatus: 'RESOLVED_INTERNAL',
          startLine: 2,
          startColumn: 3,
          endLine: 2,
          endColumn: 14,
          semanticSource: 'TS_COMPILER_API',
        },
      });

      // Seed active generation 2 with its own symbol, semantic project, and symbol edge
      await prisma.repositorySymbol.create({
        data: {
          indexId: index.id,
          generation: 2,
          symbolId: PARENT_SYM_ID,
          filePath: 'src/index.ts',
          name: 'activeCaller',
          kind: 'FUNCTION',
          isExported: true,
          isDefaultExport: false,
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 3,
          endColumn: 2,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });
      await prisma.repositorySemanticProject.create({
        data: {
          indexId: index.id,
          generation: 2,
          projectKey: 'tsconfig.json',
          configPath: 'tsconfig.json',
          semanticVersionHash: VERSION_HASH,
          inputDigest: VERSION_HASH,
          outputDigest: VERSION_HASH,
          status: 'FULL',
          failureReason: null,
        },
      });
      await prisma.repositorySymbolEdge.create({
        data: {
          indexId: index.id,
          generation: 2,
          edgeId: '8'.repeat(64),
          edgeKind: 'CALLS',
          sourceFilePath: 'src/index.ts',
          sourceSymbolId: PARENT_SYM_ID,
          targetFilePath: 'src/index.ts',
          targetSymbolId: PARENT_SYM_ID,
          rawName: 'activeCaller',
          resolutionStatus: 'RESOLVED_INTERNAL',
          startLine: 2,
          startColumn: 3,
          endLine: 2,
          endColumn: 15,
          semanticSource: 'TS_COMPILER_API',
        },
      });

      // Sweep stale generations (first run deletes gen 1; second run is idempotent no-op)
      const swept1 = await sweepStaleIndexGenerations(prisma, logger);
      const gen1Swept = swept1.find((s) => s.indexId === index.id && s.generation === 1);
      expect(gen1Swept?.result.symbolEdgesDeleted).toBe(1);
      expect(gen1Swept?.result.semanticProjectsDeleted).toBe(1);
      expect(gen1Swept?.result.symbolsDeleted).toBe(1);

      const gen1Cleanup = await cleanupOldGenerations(prisma, logger, {
        indexId: index.id,
        keepGeneration: 2,
      });
      expect(gen1Cleanup.cleanedGenerations).toEqual([]);

      // Active generation 2 rows must remain completely intact
      const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(visible).not.toBeNull();
      expect(visible!.symbols).toHaveLength(1);
      expect(visible!.semanticProjects).toHaveLength(1);
      expect(visible!.symbolEdges).toHaveLength(1);
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('persists semantic projects and edges atomically via real subprocess, replays safely after crash, and enforces generation fencing', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: false });
    const cfgA = '1'.repeat(40);
    const srcA1 = '2'.repeat(40);
    const srcA2 = '3'.repeat(40);
    const cfgB = '4'.repeat(40);
    const srcB1 = '5'.repeat(40);

    const filesBySha: Record<string, string> = {
      [cfgA]: JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        include: ['src/**/*'],
      }),
      [srcA1]:
        'import { helper } from "./helper.js";\nexport function main() { return helper(); }\n',
      [srcA2]: 'export function helper(): number { return 42; }\n',
      [cfgB]: JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022' },
        include: ['src/**/*'],
      }),
      [srcB1]: 'export function pkgB(): string { return "b"; }\n',
    };

    try {
      await prisma.repositoryInventoryFile.createMany({
        data: [
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/a/tsconfig.json',
            objectSha: cfgA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgA]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/a/src/main.ts',
            objectSha: srcA1,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcA1]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/a/src/helper.ts',
            objectSha: srcA2,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcA2]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/b/tsconfig.json',
            objectSha: cfgB,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgB]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/b/src/index.ts',
            objectSha: srcB1,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcB1]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
        ],
      });

      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: { status: 'COMPLETED', eligibleCount: 5 },
      });
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
        },
      });

      const symMain = computeCanonicalSymbolId({
        filePath: 'packages/a/src/main.ts',
        scopePath: [],
        kind: 'FUNCTION',
        name: 'main',
        overloadIndex: 0,
      });
      const symHelper = computeCanonicalSymbolId({
        filePath: 'packages/a/src/helper.ts',
        scopePath: [],
        kind: 'FUNCTION',
        name: 'helper',
        overloadIndex: 0,
      });
      const symPkgB = computeCanonicalSymbolId({
        filePath: 'packages/b/src/index.ts',
        scopePath: [],
        kind: 'FUNCTION',
        name: 'pkgB',
        overloadIndex: 0,
      });

      const makeAnalyzerClient = () => ({
        getVersion: async () => VERSION_INFO,
        analyzeSymbols: async (req: AnalyzeSymbolsRequest): Promise<AnalyzeSymbolsResponse> => {
          const symbols: AnalyzeSymbolsResponse['symbols'] = [];
          for (const f of req.files) {
            if (f.path === 'packages/a/src/main.ts') {
              symbols.push({
                symbolId: symMain,
                revisionId: rev.id,
                filePath: f.path,
                name: 'main',
                fullyQualifiedName: 'main',
                kind: 'FUNCTION',
                visibility: 'PUBLIC',
                isExported: true,
                isDefaultExport: false,
                parentSymbolId: null,
                overloadIndex: 0,
                signature: 'main()',
                parameters: [],
                returnType: null,
                startLine: 2,
                startColumn: 1,
                endLine: 2,
                endColumn: 42,
                language: 'typescript',
                syntaxSource: 'TREE_SITTER',
                semanticSource: null,
                analyzerVersion: '0.1.0',
              });
            } else if (f.path === 'packages/a/src/helper.ts') {
              symbols.push({
                symbolId: symHelper,
                revisionId: rev.id,
                filePath: f.path,
                name: 'helper',
                fullyQualifiedName: 'helper',
                kind: 'FUNCTION',
                visibility: 'PUBLIC',
                isExported: true,
                isDefaultExport: false,
                parentSymbolId: null,
                overloadIndex: 0,
                signature: 'helper()',
                parameters: [],
                returnType: 'number',
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 45,
                language: 'typescript',
                syntaxSource: 'TREE_SITTER',
                semanticSource: null,
                analyzerVersion: '0.1.0',
              });
            } else if (f.path === 'packages/b/src/index.ts') {
              symbols.push({
                symbolId: symPkgB,
                revisionId: rev.id,
                filePath: f.path,
                name: 'pkgB',
                fullyQualifiedName: 'pkgB',
                kind: 'FUNCTION',
                visibility: 'PUBLIC',
                isExported: true,
                isDefaultExport: false,
                parentSymbolId: null,
                overloadIndex: 0,
                signature: 'pkgB()',
                parameters: [],
                returnType: 'string',
                startLine: 1,
                startColumn: 1,
                endLine: 1,
                endColumn: 45,
                language: 'typescript',
                syntaxSource: 'TREE_SITTER',
                semanticSource: null,
                analyzerVersion: '0.1.0',
              });
            }
          }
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
            symbols,
            moduleEdges: [],
            diagnostics: [],
            durationMs: 3,
          };
        },
      });

      const readBlobs = async ({ objectShas }: { objectShas: readonly string[] }) =>
        objectShas.map((sha) => ({
          objectSha: sha,
          sizeBytes: filesBySha[sha]!.length,
          content: filesBySha[sha]!,
        }));

      // 1. Simulate crash after Project A completes and before Project B finishes
      let semanticInvocations: string[] = [];
      await expect(
        processRepositoryIndexing(
          {
            id: buildIndexingJobId(index.id, 1),
            data: {
              schemaVersion: 'v1',
              indexId: index.id,
              inventoryId: inv.id,
              revisionId: rev.id,
              repositoryId: repo.id,
              commitSha: COMMIT_SHA,
              analyzerVersion: '0.1.0',
              generation: 1,
              outboxEventId: randomUUID(),
            },
            opts: { attempts: 3 },
            attemptsMade: 0,
          } as unknown as Job,
          prisma,
          logger,
          {
            config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
            deps: {
              analyzerClient: makeAnalyzerClient(),
              readBlobs,
              runSemanticSubprocess: async (opts) => {
                semanticInvocations.push(opts.request.projectKey);
                if (opts.request.projectKey === 'packages/b/tsconfig.json') {
                  throw new SemanticSubprocessError(
                    'SEMANTIC_TIMEOUT',
                    'simulated crash/timeout',
                    true,
                  );
                }
                return runSemanticSubprocess(opts);
              },
            },
          },
        ),
      ).rejects.toMatchObject({ code: 'SEMANTIC_TIMEOUT' });

      expect(semanticInvocations).toEqual([
        'packages/a/tsconfig.json',
        'packages/b/tsconfig.json',
        'packages/b/tsconfig.json',
        'packages/b/tsconfig.json',
      ]);

      // Project A is already durably persisted, while index is QUEUED (not visible as COMPLETED)
      const midProjects = await prisma.repositorySemanticProject.findMany({
        where: { indexId: index.id, generation: 1 },
      });
      expect(midProjects).toHaveLength(1);
      expect(midProjects[0]!.projectKey).toBe('packages/a/tsconfig.json');
      expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

      // 2. Retry same generation: Project A must replay from ledger without invoking subprocess
      semanticInvocations = [];
      const completed = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(index.id, 1),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 3 },
          attemptsMade: 1,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
          deps: {
            analyzerClient: makeAnalyzerClient(),
            readBlobs,
            runSemanticSubprocess: async (opts) => {
              semanticInvocations.push(opts.request.projectKey);
              return runSemanticSubprocess(opts);
            },
          },
        },
      );

      expect(completed.status).toBe('completed');
      expect(completed.semanticStatus).toBe('FULL');
      expect(completed.semanticProjectCount).toBe(2);
      expect(completed.semanticFailedProjectCount).toBe(0);
      expect(completed.symbolEdgeCount).toBeGreaterThanOrEqual(2);
      // Only Project B executed on retry; Project A replayed from PostgreSQL ledger
      expect(semanticInvocations).toEqual(['packages/b/tsconfig.json']);

      const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(visible).not.toBeNull();
      expect(visible!.index.structuralVersionHash).toBe(VERSION_INFO.effectiveVersionHash);
      expect(visible!.index.semanticVersionHash).toBe(
        getSemanticAdapterVersionInfo().semanticVersionHash,
      );
      expect(visible!.index.symbolEdgeCount).toBe(visible!.symbolEdges.length);
      expect(visible!.semanticProjects).toHaveLength(2);
      expect(
        visible!.symbolEdges.some(
          (e) =>
            e.edgeKind === 'CALLS' &&
            e.sourceSymbolId === symMain &&
            e.targetSymbolId === symHelper &&
            e.resolutionStatus === 'RESOLVED_INTERNAL',
        ),
      ).toBe(true);
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  }, 30_000);

  it('rolls back semantic edges atomically on ledger persistence failure and fences stale generation workers', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });

    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: { status: 'COMPLETED', eligibleCount: 1 },
      });
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
        },
      });

      const symId = computeCanonicalSymbolId({
        filePath: 'src/index.ts',
        scopePath: [],
        kind: 'FUNCTION',
        name: 'fn',
        overloadIndex: 0,
      });
      const edgeId = computeCanonicalSymbolEdgeId({
        sourceFilePath: 'src/index.ts',
        sourceSymbolId: symId,
        edgeKind: 'CALLS',
        resolutionStatus: 'RESOLVED_INTERNAL',
        targetFilePath: 'src/index.ts',
        targetSymbolId: symId,
        externalPackage: null,
        rawName: 'fn',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 10,
      });

      // Simulate generation advancing (lease stolen) mid-semantic-subprocess
      const outcome = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(index.id, 1),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
          deps: {
            analyzerClient: {
              getVersion: async () => VERSION_INFO,
              analyzeSymbols: async (req) => ({
                contractVersion: 'v1',
                revisionId: req.revisionId,
                commitSha: req.commitSha,
                indexId: req.indexId,
                generation: req.generation,
                versionInfo: VERSION_INFO,
                semanticStatus: 'SKIPPED',
                semanticFailureReason: null,
                indexedFileCount: 1,
                symbols: [
                  {
                    symbolId: symId,
                    revisionId: rev.id,
                    filePath: 'src/index.ts',
                    name: 'fn',
                    fullyQualifiedName: 'fn',
                    kind: 'FUNCTION',
                    visibility: 'PUBLIC',
                    isExported: true,
                    isDefaultExport: false,
                    parentSymbolId: null,
                    overloadIndex: 0,
                    signature: 'fn()',
                    parameters: [],
                    returnType: null,
                    startLine: 1,
                    startColumn: 1,
                    endLine: 1,
                    endColumn: 30,
                    language: 'typescript',
                    syntaxSource: 'TREE_SITTER',
                    semanticSource: null,
                    analyzerVersion: '0.1.0',
                  },
                ],
                moduleEdges: [],
                diagnostics: [],
                durationMs: 2,
              }),
            },
            readBlobs: async () => [
              { objectSha: BLOB_SHA, sizeBytes: 30, content: 'export function fn() { fn(); }\n' },
            ],
            runSemanticSubprocess: async (opts) => {
              // Steal ownership to generation 2 while subprocess is "running"
              await prisma.repositoryIndex.update({
                where: { id: index.id },
                data: { generation: 2, status: 'QUEUED', claimToken: null, leaseExpiresAt: null },
              });
              return {
                projectKey: opts.request.projectKey,
                versionInfo: getSemanticAdapterVersionInfo(),
                status: 'FULL',
                failureReason: null,
                programFileCount: 1,
                moduleResolutions: [],
                symbolEdges: [
                  {
                    edgeId,
                    edgeKind: 'CALLS',
                    sourceFilePath: 'src/index.ts',
                    sourceSymbolId: symId,
                    targetFilePath: 'src/index.ts',
                    targetSymbolId: symId,
                    externalPackage: null,
                    rawName: 'fn',
                    resolutionStatus: 'RESOLVED_INTERNAL',
                    resolutionReason: 'DIRECT_DECLARATION',
                    startLine: 1,
                    startColumn: 1,
                    endLine: 1,
                    endColumn: 10,
                    semanticSource: 'TS_COMPILER_API',
                  },
                ],
                diagnostics: [],
                durationMs: 4,
              };
            },
          },
        },
      );

      expect(outcome).toEqual({ status: 'skipped', reason: 'lease_lost' });
      const gen1Edges = await prisma.repositorySymbolEdge.count({
        where: { indexId: index.id, generation: 1 },
      });
      const gen1Projects = await prisma.repositorySemanticProject.count({
        where: { indexId: index.id, generation: 1 },
      });
      expect(gen1Edges).toBe(0);
      expect(gen1Projects).toBe(0);

      const latest = await prisma.repositoryIndex.findUniqueOrThrow({ where: { id: index.id } });
      expect(latest.generation).toBe(2);
      expect(latest.status).toBe('QUEUED');
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('rolls back semantic edges atomically when diagnostic persistence fails mid-transaction', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });

    try {
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: { status: 'COMPLETED', eligibleCount: 1 },
      });
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
        },
      });

      const symId = computeCanonicalSymbolId({
        filePath: 'src/index.ts',
        scopePath: [],
        kind: 'FUNCTION',
        name: 'fn',
        overloadIndex: 0,
      });
      const edgeId = computeCanonicalSymbolEdgeId({
        sourceFilePath: 'src/index.ts',
        sourceSymbolId: symId,
        edgeKind: 'CALLS',
        resolutionStatus: 'RESOLVED_INTERNAL',
        targetFilePath: 'src/index.ts',
        targetSymbolId: symId,
        externalPackage: null,
        rawName: 'fn',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 10,
      });

      let edgeInsertedInTx = false;
      const wrappedPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return async (cb: (tx: unknown) => Promise<unknown>) =>
              target.$transaction(async (tx) => {
                const txProxy = new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'repositorySymbolEdge') {
                      return new Proxy(txTarget.repositorySymbolEdge, {
                        get(eTarget, eProp, eReceiver) {
                          if (eProp === 'createMany') {
                            return async (...args: Parameters<typeof eTarget.createMany>) => {
                              const res = await eTarget.createMany(...args);
                              edgeInsertedInTx = true;
                              return res;
                            };
                          }
                          return Reflect.get(eTarget, eProp, eReceiver);
                        },
                      });
                    }
                    if (txProp === 'repositoryIndexDiagnostic') {
                      return new Proxy(txTarget.repositoryIndexDiagnostic, {
                        get(dTarget, dProp, dReceiver) {
                          if (dProp === 'createMany') {
                            return async () => {
                              throw new Error('Injected mid-transaction diagnostic failure');
                            };
                          }
                          return Reflect.get(dTarget, dProp, dReceiver);
                        },
                      });
                    }
                    return Reflect.get(txTarget, txProp, txReceiver);
                  },
                });
                return cb(txProxy);
              });
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      await expect(
        processRepositoryIndexing(
          {
            id: buildIndexingJobId(index.id, 1),
            data: {
              schemaVersion: 'v1',
              indexId: index.id,
              inventoryId: inv.id,
              revisionId: rev.id,
              repositoryId: repo.id,
              commitSha: COMMIT_SHA,
              analyzerVersion: '0.1.0',
              generation: 1,
              outboxEventId: randomUUID(),
            },
            opts: { attempts: 1 },
            attemptsMade: 0,
          } as unknown as Job,
          wrappedPrisma,
          logger,
          {
            config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
            deps: {
              analyzerClient: {
                getVersion: async () => VERSION_INFO,
                analyzeSymbols: async (req) => ({
                  contractVersion: 'v1',
                  revisionId: req.revisionId,
                  commitSha: req.commitSha,
                  indexId: req.indexId,
                  generation: req.generation,
                  versionInfo: VERSION_INFO,
                  semanticStatus: 'SKIPPED',
                  semanticFailureReason: null,
                  indexedFileCount: 1,
                  symbols: [
                    {
                      symbolId: symId,
                      revisionId: rev.id,
                      filePath: 'src/index.ts',
                      name: 'fn',
                      fullyQualifiedName: 'fn',
                      kind: 'FUNCTION',
                      visibility: 'PUBLIC',
                      isExported: true,
                      isDefaultExport: false,
                      parentSymbolId: null,
                      overloadIndex: 0,
                      signature: 'fn()',
                      parameters: [],
                      returnType: null,
                      startLine: 1,
                      startColumn: 1,
                      endLine: 1,
                      endColumn: 30,
                      language: 'typescript',
                      syntaxSource: 'TREE_SITTER',
                      semanticSource: null,
                      analyzerVersion: '0.1.0',
                    },
                  ],
                  moduleEdges: [],
                  diagnostics: [],
                  durationMs: 2,
                }),
              },
              readBlobs: async () => [
                { objectSha: BLOB_SHA, sizeBytes: 30, content: 'export function fn() { fn(); }\n' },
              ],
              runSemanticSubprocess: async (opts) => ({
                projectKey: opts.request.projectKey,
                versionInfo: getSemanticAdapterVersionInfo(),
                status: 'FULL',
                failureReason: null,
                programFileCount: 1,
                moduleResolutions: [],
                symbolEdges: [
                  {
                    edgeId,
                    edgeKind: 'CALLS',
                    sourceFilePath: 'src/index.ts',
                    sourceSymbolId: symId,
                    targetFilePath: 'src/index.ts',
                    targetSymbolId: symId,
                    externalPackage: null,
                    rawName: 'fn',
                    resolutionStatus: 'RESOLVED_INTERNAL',
                    resolutionReason: 'DIRECT_DECLARATION',
                    startLine: 1,
                    startColumn: 1,
                    endLine: 1,
                    endColumn: 10,
                    semanticSource: 'TS_COMPILER_API',
                  },
                ],
                diagnostics: [
                  {
                    filePath: 'src/index.ts',
                    severity: 'INFO',
                    code: 'TEST_DIAG',
                    message: 'trigger diagnostic createMany',
                    startLine: 1,
                    startColumn: 1,
                  },
                ],
                durationMs: 4,
              }),
            },
          },
        ),
      ).rejects.toThrow(/Injected mid-transaction diagnostic failure/);

      // Edge insert genuinely ran inside the transaction before the failure, and was rolled back
      expect(edgeInsertedInTx).toBe(true);
      expect(
        await prisma.repositorySymbolEdge.count({ where: { indexId: index.id, generation: 1 } }),
      ).toBe(0);
      expect(
        await prisma.repositorySemanticProject.count({
          where: { indexId: index.id, generation: 1 },
        }),
      ).toBe(0);
      expect(
        await prisma.repositoryIndexDiagnostic.count({
          where: { indexId: index.id, generation: 1, source: 'TS_COMPILER_API' },
        }),
      ).toBe(0);

      const latest = await prisma.repositoryIndex.findUniqueOrThrow({ where: { id: index.id } });
      expect(latest.status).toBe('FAILED');
      expect(latest.claimToken).toBeNull();
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('persists planner DEGRADED and empty SKIPPED projects alongside FULL projects and aggregates deterministically', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: false });
    const cfgCyclic = '1'.repeat(40);
    const cfgEmpty = '2'.repeat(40);
    const cfgFull = '3'.repeat(40);
    const srcFull = '4'.repeat(40);

    const filesBySha: Record<string, string> = {
      [cfgCyclic]: JSON.stringify({ extends: './tsconfig.json', include: ['src/**/*'] }),
      [cfgEmpty]: JSON.stringify({ include: ['nonexistent/**/*'] }),
      [cfgFull]: JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*'] }),
      [srcFull]: 'export function ok(): number { return 1; }\n',
    };

    try {
      await prisma.repositoryInventoryFile.createMany({
        data: [
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/cyclic/tsconfig.json',
            objectSha: cfgCyclic,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgCyclic]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/empty/tsconfig.json',
            objectSha: cfgEmpty,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgEmpty]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/full/tsconfig.json',
            objectSha: cfgFull,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgFull]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/full/src/index.ts',
            objectSha: srcFull,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcFull]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
        ],
      });
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: { status: 'COMPLETED', eligibleCount: 4 },
      });
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
        },
      });

      const out = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(index.id, 1),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
          deps: {
            analyzerClient: {
              getVersion: async () => VERSION_INFO,
              analyzeSymbols: async (req) => ({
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
                durationMs: 2,
              }),
            },
            readBlobs: async ({ objectShas }) =>
              objectShas.map((sha) => ({
                objectSha: sha,
                sizeBytes: filesBySha[sha]!.length,
                content: filesBySha[sha]!,
              })),
            runSemanticSubprocess,
          },
        },
      );

      expect(out.status).toBe('completed');
      expect(out.semanticStatus).toBe('DEGRADED');
      expect(out.semanticProjectCount).toBe(3);
      expect(out.semanticFailedProjectCount).toBe(1);

      const projects = await prisma.repositorySemanticProject.findMany({
        where: { indexId: index.id, generation: 1 },
        orderBy: { projectKey: 'asc' },
      });
      expect(projects.map((p) => [p.projectKey, p.status])).toEqual([
        ['packages/cyclic/tsconfig.json', 'DEGRADED'],
        ['packages/empty/tsconfig.json', 'SKIPPED'],
        ['packages/full/tsconfig.json', 'FULL'],
      ]);
      expect(projects[0]!.failureReason).toBeTruthy();
      expect(projects[1]!.failureReason).toBeNull();
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  });

  it('handles graceful shutdown during semantic execution as QUEUED and isolates/cleans cross-generation semantic rows', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: false });
    const cfgA = '1'.repeat(40);
    const srcA = '2'.repeat(40);
    const cfgB = '3'.repeat(40);
    const srcB = '4'.repeat(40);

    const filesBySha: Record<string, string> = {
      [cfgA]: JSON.stringify({ include: ['src/**/*'] }),
      [srcA]: 'export function a(): number { return 1; }\n',
      [cfgB]: JSON.stringify({ include: ['src/**/*'] }),
      [srcB]: 'export function b(): number { return 2; }\n',
    };

    try {
      await prisma.repositoryInventoryFile.createMany({
        data: [
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/a/tsconfig.json',
            objectSha: cfgA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgA]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/a/src/index.ts',
            objectSha: srcA,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcA]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/b/tsconfig.json',
            objectSha: cfgB,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[cfgB]!.length,
            language: null,
            category: 'CONFIG',
            included: true,
          },
          {
            inventoryId: inv.id,
            generation: 1,
            path: 'packages/b/src/index.ts',
            objectSha: srcB,
            objectType: 'BLOB',
            fileMode: '100644',
            sizeBytes: filesBySha[srcB]!.length,
            language: 'typescript',
            category: 'SOURCE',
            included: true,
          },
        ],
      });
      await prisma.repositoryInventory.update({
        where: { id: inv.id },
        data: { status: 'COMPLETED', eligibleCount: 4 },
      });
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          inventoryId: inv.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          status: 'QUEUED',
          generation: 1,
        },
      });

      const readBlobs = async ({ objectShas }: { objectShas: readonly string[] }) =>
        objectShas.map((sha) => ({
          objectSha: sha,
          sizeBytes: filesBySha[sha]!.length,
          content: filesBySha[sha]!,
        }));
      const analyzerClient = {
        getVersion: async () => VERSION_INFO,
        analyzeSymbols: async (req: AnalyzeSymbolsRequest): Promise<AnalyzeSymbolsResponse> => ({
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
          durationMs: 2,
        }),
      };

      // 1. Graceful shutdown during Project B semantic execution
      const shutdownController = new AbortController();
      await expect(
        processRepositoryIndexing(
          {
            id: buildIndexingJobId(index.id, 1),
            data: {
              schemaVersion: 'v1',
              indexId: index.id,
              inventoryId: inv.id,
              revisionId: rev.id,
              repositoryId: repo.id,
              commitSha: COMMIT_SHA,
              analyzerVersion: '0.1.0',
              generation: 1,
              outboxEventId: randomUUID(),
            },
            opts: { attempts: 3 },
            attemptsMade: 0,
          } as unknown as Job,
          prisma,
          logger,
          {
            shutdownSignal: shutdownController.signal,
            config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
            deps: {
              analyzerClient,
              readBlobs,
              runSemanticSubprocess: async (opts) => {
                if (opts.request.projectKey === 'packages/b/tsconfig.json') {
                  shutdownController.abort();
                }
                return runSemanticSubprocess(opts);
              },
            },
          },
        ),
      ).rejects.toMatchObject({ code: 'INDEX_WORKER_SHUTDOWN' });

      const afterShutdown = await prisma.repositoryIndex.findUniqueOrThrow({
        where: { id: index.id },
      });
      expect(afterShutdown.status).toBe('QUEUED');
      expect(afterShutdown.generation).toBe(1);
      expect(
        await prisma.repositorySemanticProject.count({
          where: { indexId: index.id, generation: 1 },
        }),
      ).toBe(1);

      // 2. Resume generation 1: Project A replays without duplicate rows, Project B completes
      const gen1Invocations: string[] = [];
      const gen1Res = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(index.id, 1),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 3 },
          attemptsMade: 1,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
          deps: {
            analyzerClient,
            readBlobs,
            runSemanticSubprocess: async (opts) => {
              gen1Invocations.push(opts.request.projectKey);
              return runSemanticSubprocess(opts);
            },
          },
        },
      );
      expect(gen1Res.status).toBe('completed');
      expect(gen1Invocations).toEqual(['packages/b/tsconfig.json']);

      // 3. Advance to generation 2 and re-run: must NOT reuse generation 1 semantic ledger rows
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: { generation: 2, status: 'QUEUED', claimToken: null, leaseExpiresAt: null },
      });
      const gen2Invocations: string[] = [];
      const gen2Res = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(index.id, 2),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 2,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: { snapshotStorageDir: './tmp', enableCompilerEnrichment: true },
          deps: {
            analyzerClient,
            readBlobs,
            runSemanticSubprocess: async (opts) => {
              gen2Invocations.push(opts.request.projectKey);
              return runSemanticSubprocess(opts);
            },
          },
        },
      );
      expect(gen2Res.status).toBe('completed');
      expect(gen2Invocations).toEqual(['packages/a/tsconfig.json', 'packages/b/tsconfig.json']);

      // Generation 1 semantic rows were cleaned up by cleanupOldGenerations while generation 2 remains intact
      expect(
        await prisma.repositorySemanticProject.count({
          where: { indexId: index.id, generation: 1 },
        }),
      ).toBe(0);
      expect(
        await prisma.repositorySemanticProject.count({
          where: { indexId: index.id, generation: 2 },
        }),
      ).toBe(2);
    } finally {
      await prisma.repository.delete({ where: { id: repo.id } });
    }
  }, 30_000);
});
