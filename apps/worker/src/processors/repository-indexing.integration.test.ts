import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Job } from 'bullmq';
import {
  type AnalyzeSymbolsRequest,
  type AnalyzeSymbolsResponse,
  type AnalyzerVersionInfo,
  computeCanonicalSymbolEdgeId,
  computeCanonicalSymbolId,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { computeBatchDigest, computeSplitBatchIndex } from '../indexing/batch-planner.js';
import {
  cleanupGenerationChildRows,
  cleanupOldGenerations,
  markGenerationForPurge,
  sweepStaleIndexGenerations,
} from '../indexing/cleanup.js';
import {
  buildIndexingJobId,
  createPrismaOutboxStore,
  dispatchOutboxBatch,
} from '../outbox/dispatcher.js';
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

async function deleteTestRepository(prisma: PrismaClient, repoId: string): Promise<void> {
  await prisma.investigation.deleteMany({ where: { repositoryId: repoId } });
  const indexes = await prisma.repositoryIndex.findMany({
    where: { revision: { repositoryId: repoId } },
    select: { id: true },
  });
  const indexIds = indexes.map((i) => i.id);
  if (indexIds.length > 0) {
    await prisma.repositoryIndexDiagnostic.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySemanticProject.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryModuleEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexFileOutcome.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexBatch.deleteMany({ where: { indexId: { in: indexIds } } });
  }
  await prisma.repository.delete({ where: { id: repoId } });
}

function splitPgStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === '$' && sql[i + 1] === '$') {
      inDollarQuote = !inDollarQuote;
      current += '$$';
      i += 2;
      continue;
    }
    if (!inDollarQuote && sql[i] === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    if (!inDollarQuote && sql[i] === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = '';
      i += 1;
      continue;
    }
    current += sql[i];
    i += 1;
  }
  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}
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
      const gen1 = await prisma.repositoryIndexGeneration.findUnique({
        where: { indexId_generation: { indexId: index!.id, generation: 1 } },
      });
      expect(gen1).not.toBeNull();
      expect(gen1!.status).toBe('QUEUED');
      expect(gen1!.inventoryId).toBe(inv.id);

      const events = await prisma.outboxEvent.findMany({
        where: {
          aggregateType: 'RepositoryIndexGeneration',
          aggregateId: gen1!.id,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
        },
      });
      expect(events).toHaveLength(1);
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndexGeneration' },
      });
      await deleteTestRepository(prisma, repo.id);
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
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 2,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'FAILED',
          eligibleFileCount: 1,
        },
      });
      const evt2Id = randomUUID();
      const gen2 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt2Id,
          eligibleFileCount: 1,
        },
      });

      // Seed stale generation 1 rows with parent -> child symbol hierarchy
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
      await prisma.repositoryIndexGeneration.update({
        where: { id: gen2.id },
        data: {
          status: 'RUNNING',
          claimToken: 'live-worker',
          leaseExpiresAt: new Date(Date.now() + 60_000),
          queuedOutboxEventId: null,
        },
      });
      const makeIdxJob = (generationId: string, gen: number, outboxEventId: string) =>
        ({
          id: buildIndexingJobId(generationId, outboxEventId),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: gen,
            outboxEventId,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        }) as unknown as Job;

      await expect(
        processRepositoryIndexing(makeIdxJob(gen2.id, 2, evt2Id), prisma, logger, {
          deps: {
            analyzerClient: {
              getVersion: vi.fn(async () => VERSION_INFO),
              analyzeSymbols: vi.fn(),
            },
          },
        }),
      ).rejects.toThrow(ActiveLeaseHeldError);

      // Expire the lease and run durable recovery -> marks gen 2 FAILED and allocates gen 3
      await prisma.repositoryIndexGeneration.update({
        where: { id: gen2.id },
        data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
      });
      const recovered = await recoverExpiredIndexes(prisma, logger, { batchSize: 10 });
      const rec3 = recovered.find((r) => r.id === index.id && r.generation === 3);
      expect(rec3).toBeDefined();

      // Stale generation 2 job is skipped safely (gen 2 is now FAILED)
      const staleOut = await processRepositoryIndexing(
        makeIdxJob(gen2.id, 2, evt2Id),
        prisma,
        logger,
        {
          deps: {
            analyzerClient: {
              getVersion: vi.fn(async () => VERSION_INFO),
              analyzeSymbols: vi.fn(),
            },
          },
        },
      );
      expect(staleOut).toEqual({ status: 'skipped', reason: 'failed' });

      const gen3 = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: rec3!.generationId },
      });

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

      const done = await processRepositoryIndexing(
        makeIdxJob(gen3.id, 3, gen3.queuedOutboxEventId!),
        prisma,
        logger,
        {
          deps: {
            analyzerClient: { getVersion: vi.fn(async () => VERSION_INFO), analyzeSymbols },
            readBlobs: async () => [
              { objectSha: BLOB_SHA, sizeBytes: 12, content: 'class Parent{}' },
            ],
          },
        },
      );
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
        where: { aggregateType: 'RepositoryIndexGeneration' },
      });
      await deleteTestRepository(prisma, repo.id);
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
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 2,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: activeIndex.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'FAILED',
          eligibleFileCount: 1,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: activeIndex.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'RUNNING',
          claimToken: 'active-worker',
          leaseExpiresAt: new Date(Date.now() + 60_000),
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
          analyzerVersion: '0.2.0',
          idempotencyKey: `${rev.id}:0.2.0`,
          generationCounter: 1,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: failedIndex.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'FAILED',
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
      await deleteTestRepository(prisma, repo.id);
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

      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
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
        id: buildIndexingJobId(gen1.id, evt1Id),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          generationId: gen1.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha: COMMIT_SHA,
          analyzerVersion: '0.1.0',
          generation: 1,
          outboxEventId: evt1Id,
        },
        opts: { attempts: 1 },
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

      const afterConflict = await prisma.repositoryIndexGeneration.findUnique({
        where: { id: gen1.id },
      });
      expect(afterConflict!.status).toBe('FAILED');
      expect(afterConflict!.errorCode).toBe('BATCH_DIGEST_CONFLICT');
      // Nothing visible while FAILED
      expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

      // 2. Start fresh generation 2 with consistent config & verify exact split replay
      const evt2Id = randomUUID();
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: { generationCounter: 2 },
      });
      const gen2 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt2Id,
          supersededFromGeneration: 1,
          eligibleFileCount: 2,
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
        id: buildIndexingJobId(gen2.id, evt2Id),
        data: {
          ...(job.data as Record<string, unknown>),
          generationId: gen2.id,
          generation: 2,
          outboxEventId: evt2Id,
        },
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
      await deleteTestRepository(prisma, repo.id);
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
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'COMPLETED',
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
      await deleteTestRepository(prisma, repo.id);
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
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 2,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'FAILED',
          retentionStatus: 'PURGING',
          purgeStartedAt: new Date(),
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'COMPLETED',
        },
      });
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: {
          currentGenerationIndexId: index.id,
          currentGeneration: 2,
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
      await deleteTestRepository(prisma, repo.id);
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
      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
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

      // 1. Simulate crash/timeout after Project A completes and before Project B finishes
      let semanticInvocations: string[] = [];
      const midOutcome = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen1.id, evt1Id),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: evt1Id,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        {
          config: {
            snapshotStorageDir: './tmp',
            enableCompilerEnrichment: true,
            maxExecutionAttempts: 3,
          },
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
      );
      expect(midOutcome).toMatchObject({ status: 'requeued', reason: 'SEMANTIC_TIMEOUT' });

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

      const midGen1 = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: gen1.id },
      });
      expect(midGen1.queuedOutboxEventId).toBeTruthy();

      // 2. Retry same generation: Project A must replay from ledger without invoking subprocess
      semanticInvocations = [];
      const completed = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen1.id, midGen1.queuedOutboxEventId!),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: midGen1.queuedOutboxEventId!,
          },
          opts: { attempts: 1 },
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
      await deleteTestRepository(prisma, repo.id);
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
      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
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
          id: buildIndexingJobId(gen1.id, evt1Id),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: evt1Id,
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
              // Steal ownership by failing gen 1 and allocating gen 2 while subprocess is "running"
              await prisma.repositoryIndexGeneration.update({
                where: { id: gen1.id },
                data: {
                  status: 'FAILED',
                  claimToken: null,
                  leaseExpiresAt: null,
                  errorCode: 'WORKER_LEASE_EXPIRED',
                },
              });
              await prisma.repositoryIndex.update({
                where: { id: index.id },
                data: { generationCounter: 2 },
              });
              await prisma.repositoryIndexGeneration.create({
                data: {
                  indexId: index.id,
                  generation: 2,
                  inventoryId: inv.id,
                  revisionId: rev.id,
                  status: 'QUEUED',
                  queuedOutboxEventId: randomUUID(),
                  supersededFromGeneration: 1,
                },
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

      const latestGen2 = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { indexId_generation: { indexId: index.id, generation: 2 } },
      });
      expect(latestGen2.generation).toBe(2);
      expect(latestGen2.status).toBe('QUEUED');
    } finally {
      await deleteTestRepository(prisma, repo.id);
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
      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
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
            id: buildIndexingJobId(gen1.id, evt1Id),
            data: {
              schemaVersion: 'v1',
              indexId: index.id,
              generationId: gen1.id,
              inventoryId: inv.id,
              revisionId: rev.id,
              repositoryId: repo.id,
              commitSha: COMMIT_SHA,
              analyzerVersion: '0.1.0',
              generation: 1,
              outboxEventId: evt1Id,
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

      const latest = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: gen1.id },
      });
      expect(latest.status).toBe('FAILED');
      expect(latest.claimToken).toBeNull();
    } finally {
      await deleteTestRepository(prisma, repo.id);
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
      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
        },
      });

      const out = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen1.id, evt1Id),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: evt1Id,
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
      await deleteTestRepository(prisma, repo.id);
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
      const evt1Id = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1Id,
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
      const shutdownOutcome = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen1.id, evt1Id),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: evt1Id,
          },
          opts: { attempts: 1 },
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
      );
      expect(shutdownOutcome).toMatchObject({ status: 'requeued', reason: 'shutdown' });

      const afterShutdown = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: gen1.id },
      });
      expect(afterShutdown.status).toBe('QUEUED');
      expect(afterShutdown.generation).toBe(1);
      expect(afterShutdown.queuedOutboxEventId).toBeTruthy();
      expect(
        await prisma.repositorySemanticProject.count({
          where: { indexId: index.id, generation: 1 },
        }),
      ).toBe(1);

      // 2. Resume generation 1: Project A replays without duplicate rows, Project B completes
      const gen1Invocations: string[] = [];
      const gen1Res = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen1.id, afterShutdown.queuedOutboxEventId!),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen1.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: afterShutdown.queuedOutboxEventId!,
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
              gen1Invocations.push(opts.request.projectKey);
              return runSemanticSubprocess(opts);
            },
          },
        },
      );
      expect(gen1Res.status).toBe('completed');
      expect(gen1Invocations).toEqual(['packages/b/tsconfig.json']);

      // 3. Advance to generation 2 and re-run: must NOT reuse generation 1 semantic ledger rows
      const evt2Id = randomUUID();
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: { generationCounter: 2 },
      });
      const gen2 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt2Id,
          supersededFromGeneration: 1,
        },
      });
      const gen2Invocations: string[] = [];
      const gen2Res = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen2.id, evt2Id),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen2.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 2,
            outboxEventId: evt2Id,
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
      await deleteTestRepository(prisma, repo.id);
    }
  }, 30_000);

  it('enforces Stage 3.1A-0 terminal immutability triggers, retention transitions, and delete guards', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 1,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'COMPLETED',
          symbolCount: 5,
          effectiveVersionHash: VERSION_HASH,
          completedAt: new Date(),
        },
      });

      // 1. Terminal metadata is immutable at the database level
      await expect(
        prisma.$executeRaw`
          UPDATE repository_index_generations
          SET symbol_count = 999
          WHERE id = ${gen1.id}
        `,
      ).rejects.toThrow(/immutable/i);

      await expect(
        prisma.$executeRaw`
          UPDATE repository_index_generations
          SET status = 'QUEUED', queued_outbox_event_id = ${randomUUID()}
          WHERE id = ${gen1.id}
        `,
      ).rejects.toThrow(/immutable|transition/i);

      // 2. Direct DELETE of a RETAINED generation is blocked while parent RepositoryIndex exists
      await expect(
        prisma.repositoryIndexGeneration.delete({ where: { id: gen1.id } }),
      ).rejects.toThrow(/RETAINED|PURGING/i);

      // 3. RETAINED -> PURGING is allowed once with purge_started_at, PURGING -> RETAINED is forbidden
      const purgeStartedAt = new Date();
      await prisma.$executeRaw`
        UPDATE repository_index_generations
        SET retention_status = 'PURGING'::"GenerationRetentionStatus",
            purge_started_at = ${purgeStartedAt}
        WHERE id = ${gen1.id}
      `;

      await expect(
        prisma.$executeRaw`
          UPDATE repository_index_generations
          SET retention_status = 'RETAINED'::"GenerationRetentionStatus"
          WHERE id = ${gen1.id}
        `,
      ).rejects.toThrow(/PURGING|RETAINED|transition/i);

      // 4. Child rows with ON DELETE RESTRICT still protect a PURGING generation until cleaned
      await prisma.repositoryIndexBatch.create({
        data: {
          indexId: index.id,
          generation: 1,
          batchIndex: 0,
          batchDigest: VERSION_HASH,
          fileCount: 1,
          symbolCount: 0,
          edgeCount: 0,
          diagnosticCount: 0,
          status: 'COMPLETED',
        },
      });
      await expect(
        prisma.repositoryIndexGeneration.delete({ where: { id: gen1.id } }),
      ).rejects.toThrow();

      await cleanupGenerationChildRows(prisma, {
        indexId: index.id,
        generation: 1,
        deleteGenerationRecord: true,
      });
      expect(
        await prisma.repositoryIndexGeneration.findUnique({ where: { id: gen1.id } }),
      ).toBeNull();
    } finally {
      await deleteTestRepository(prisma, repo.id);
    }
  });

  it('enforces queuedOutboxEventId fencing, uq_active_index_generation, pointer replacement, and inventory RESTRICT', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      const evt1 = randomUUID();
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 2,
        },
      });
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'COMPLETED',
          completedAt: new Date(),
        },
      });
      const gen2 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt1,
        },
      });

      // 1. uq_active_index_generation rejects a second concurrent QUEUED/RUNNING generation
      await expect(
        prisma.repositoryIndexGeneration.create({
          data: {
            indexId: index.id,
            generation: 3,
            inventoryId: inv.id,
            revisionId: rev.id,
            status: 'RUNNING',
            claimToken: 'dup-active',
          },
        }),
      ).rejects.toThrow();

      // 2. Stale outbox event cannot claim gen2 or pass dispatcher fencing
      const staleEventId = randomUUID();
      const outboxStore = createPrismaOutboxStore(prisma);
      expect(
        await outboxStore.isIndexingGenerationCurrent!({
          indexId: index.id,
          generationId: gen2.id,
          generation: 2,
          outboxEventId: staleEventId,
        }),
      ).toBe(false);
      expect(
        await outboxStore.isIndexingGenerationCurrent!({
          indexId: index.id,
          generationId: gen2.id,
          generation: 2,
          outboxEventId: evt1,
        }),
      ).toBe(true);

      const staleSkip = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(gen2.id, staleEventId),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: gen2.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha: COMMIT_SHA,
            analyzerVersion: '0.1.0',
            generation: 2,
            outboxEventId: staleEventId,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        {
          deps: {
            analyzerClient: {
              getVersion: vi.fn(async () => VERSION_INFO),
              analyzeSymbols: vi.fn(),
            },
          },
        },
      );
      expect(staleSkip).toEqual({ status: 'skipped', reason: 'stale_outbox_event' });

      // Complete gen2 (QUEUED -> RUNNING -> COMPLETED) and set pointer to 2
      await prisma.repositoryIndexGeneration.update({
        where: { id: gen2.id },
        data: { status: 'RUNNING', claimToken: 'test-claim', queuedOutboxEventId: null },
      });
      await prisma.repositoryIndexGeneration.update({
        where: { id: gen2.id },
        data: { status: 'COMPLETED', claimToken: null, completedAt: new Date() },
      });
      await prisma.repositoryIndex.update({
        where: { id: index.id },
        data: { currentGenerationIndexId: index.id, currentGeneration: 2 },
      });

      // 3. Downstream reference blocks purge cleanly
      const blocked = await markGenerationForPurge(prisma, {
        indexId: index.id,
        generation: 2,
        hasDownstreamReferences: async () => true,
      });
      expect(blocked).toBe('blocked_by_reference');
      expect(
        (await prisma.repositoryIndexGeneration.findUniqueOrThrow({ where: { id: gen2.id } }))
          .retentionStatus,
      ).toBe('RETAINED');

      // 4. Purging gen2 atomically repoints currentGeneration to gen1; purging gen1 sets NULL
      expect(await markGenerationForPurge(prisma, { indexId: index.id, generation: 2 })).toBe(
        'marked',
      );
      const afterPurge2 = await prisma.repositoryIndex.findUniqueOrThrow({
        where: { id: index.id },
      });
      expect(afterPurge2.currentGeneration).toBe(1);
      expect(afterPurge2.currentGenerationIndexId).toBe(index.id);

      expect(await markGenerationForPurge(prisma, { indexId: index.id, generation: 1 })).toBe(
        'marked',
      );
      const afterPurge1 = await prisma.repositoryIndex.findUniqueOrThrow({
        where: { id: index.id },
      });
      expect(afterPurge1.currentGeneration).toBeNull();
      expect(afterPurge1.currentGenerationIndexId).toBeNull();

      // 5. Cross-generation child FK is rejected (gen2 edge referencing gen1 symbol)
      await prisma.repositorySymbol.create({
        data: {
          indexId: index.id,
          generation: 1,
          symbolId: PARENT_SYM_ID,
          filePath: 'src/index.ts',
          name: 'fn1',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 10,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });
      await expect(
        prisma.repositorySymbolEdge.create({
          data: {
            indexId: index.id,
            generation: 2,
            edgeId: '8'.repeat(64),
            edgeKind: 'CALLS',
            sourceFilePath: 'src/index.ts',
            sourceSymbolId: PARENT_SYM_ID,
            targetFilePath: 'src/index.ts',
            targetSymbolId: PARENT_SYM_ID,
            rawName: 'fn1',
            resolutionStatus: 'RESOLVED_INTERNAL',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 10,
            semanticSource: 'TS_COMPILER_API',
          },
        }),
      ).rejects.toThrow();

      // 6. RepositoryInventory cannot be deleted while retained/purging generation references it
      await expect(prisma.repositoryInventory.delete({ where: { id: inv.id } })).rejects.toThrow();

      // Dispatch outbox uses attempts: 1 and generationId-based jobId
      const add = vi.fn(async () => ({ id: 'ok' }) as unknown as Job);
      const evt2 = randomUUID();
      const idx2 = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.2.0',
          idempotencyKey: `${rev.id}:0.2.0`,
          generationCounter: 1,
        },
      });
      const idx2Gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: idx2.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: evt2,
        },
      });
      await prisma.outboxEvent.create({
        data: {
          id: evt2,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
          aggregateType: 'RepositoryIndexGeneration',
          aggregateId: idx2Gen1.id,
          payload: {
            schemaVersion: 'v1',
            indexId: idx2.id,
            generationId: idx2Gen1.id,
            repositoryId: repo.id,
            revisionId: rev.id,
            commitSha: COMMIT_SHA,
            inventoryId: inv.id,
            generation: 1,
            analyzerVersion: '0.2.0',
          },
        },
      });
      const dispatched = await dispatchOutboxBatch(
        outboxStore,
        { ingestion: { add }, indexing: { add } },
        logger,
        { batchSize: 10 },
      );
      expect(dispatched.published).toBeGreaterThanOrEqual(1);
      expect(add).toHaveBeenCalledWith(
        OUTBOX_EVENT_INDEXING_REQUESTED,
        expect.objectContaining({ generationId: idx2Gen1.id }),
        expect.objectContaining({
          jobId: buildIndexingJobId(idx2Gen1.id, evt2),
          attempts: 1,
        }),
      );
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndexGeneration' },
      });
      await deleteTestRepository(prisma, repo.id);
    }
  });

  it('verifies Stage 3.1A-0 migration SQL fails closed on stale child rows and backfills valid historical data in a disposable schema', async () => {
    if (!dbAvailable) return;
    const schemaName = `test_mig_31a0_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const migrationPath = path.resolve(
      process.cwd(),
      '../../packages/database/prisma/migrations/20261218221000_immutable_repository_index_generations/migration.sql',
    );
    const migrationSql = await fs.readFile(migrationPath, 'utf8');

    try {
      await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);

      // Seed pre-migration tables inside disposable schema
      const setupSql = `
        CREATE TYPE "IndexingStatus" AS ENUM ('PENDING', 'QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');
        CREATE TYPE "IndexSemanticStatus" AS ENUM ('FULL', 'DEGRADED', 'SKIPPED');
        CREATE TABLE "repository_revisions" (
          "id" TEXT NOT NULL PRIMARY KEY
        );
        CREATE TABLE "repository_inventories" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "revision_id" TEXT NOT NULL REFERENCES "repository_revisions"("id") ON DELETE CASCADE,
          CONSTRAINT "uq_inv_rev" UNIQUE ("id", "revision_id")
        );
        CREATE TABLE "repository_indexes" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "revision_id" TEXT NOT NULL REFERENCES "repository_revisions"("id") ON DELETE CASCADE,
          "inventory_id" TEXT NOT NULL,
          CONSTRAINT "repository_indexes_inventory_id_revision_id_fkey"
            FOREIGN KEY ("inventory_id", "revision_id") REFERENCES "repository_inventories"("id", "revision_id") ON DELETE CASCADE,
          "idempotency_key" VARCHAR(200) NOT NULL UNIQUE,
          "analyzer_version" VARCHAR(64) NOT NULL,
          "status" "IndexingStatus" NOT NULL DEFAULT 'QUEUED',
          "generation" INTEGER NOT NULL DEFAULT 1,
          "claim_token" VARCHAR(128),
          "attempt_count" INTEGER NOT NULL DEFAULT 0,
          "lease_expires_at" TIMESTAMPTZ(6),
          "effective_version_hash" VARCHAR(128),
          "structural_version_hash" VARCHAR(128),
          "semantic_version_hash" VARCHAR(128),
          "semantic_status" "IndexSemanticStatus" NOT NULL DEFAULT 'SKIPPED',
          "semantic_failure_reason" VARCHAR(500),
          "eligible_file_count" INTEGER NOT NULL DEFAULT 0,
          "indexed_file_count" INTEGER NOT NULL DEFAULT 0,
          "aborted_file_count" INTEGER NOT NULL DEFAULT 0,
          "skipped_file_count" INTEGER NOT NULL DEFAULT 0,
          "symbol_count" INTEGER NOT NULL DEFAULT 0,
          "edge_count" INTEGER NOT NULL DEFAULT 0,
          "symbol_edge_count" INTEGER NOT NULL DEFAULT 0,
          "semantic_project_count" INTEGER NOT NULL DEFAULT 0,
          "semantic_failed_project_count" INTEGER NOT NULL DEFAULT 0,
          "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
          "duration_ms" INTEGER,
          "started_at" TIMESTAMPTZ(6),
          "completed_at" TIMESTAMPTZ(6),
          "error_code" VARCHAR(100),
          "error_message" VARCHAR(1000),
          CONSTRAINT "uq_ri_id_gen" UNIQUE ("id", "generation")
        );
        CREATE TABLE "outbox_events" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "event_type" TEXT NOT NULL,
          "aggregate_type" TEXT NOT NULL,
          "aggregate_id" TEXT NOT NULL,
          "payload" JSONB NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'PENDING'
        );
        CREATE TABLE "repository_index_batches" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_index_batches_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_symbols" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_symbols_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_module_edges" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_module_edges_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_index_file_outcomes" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_index_file_outcomes_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_index_diagnostics" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_index_diagnostics_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_semantic_projects" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_semantic_projects_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
        CREATE TABLE "repository_symbol_edges" (
          "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
          "index_id" TEXT NOT NULL,
          "generation" INTEGER NOT NULL,
          CONSTRAINT "repository_symbol_edges_index_id_fkey"
            FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE
        );
      `;
      const revId = randomUUID();
      const invId = randomUUID();
      const idxId = randomUUID();
      const seedSql = `
        INSERT INTO "repository_revisions" ("id") VALUES ('${revId}');
        INSERT INTO "repository_inventories" ("id", "revision_id") VALUES ('${invId}', '${revId}');
        INSERT INTO "repository_indexes" ("id", "revision_id", "inventory_id", "idempotency_key", "analyzer_version", "status", "generation", "completed_at")
        VALUES ('${idxId}', '${revId}', '${invId}', '${revId}:0.1.0', '0.1.0', 'COMPLETED', 2, NOW());
        INSERT INTO "repository_symbols" ("index_id", "generation") VALUES ('${idxId}', 1);
      `;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaName}"`);
        for (const stmt of [...splitPgStatements(setupSql), ...splitPgStatements(seedSql)]) {
          await tx.$executeRawUnsafe(stmt);
        }
      });

      const migStatements = splitPgStatements(migrationSql);
      // 1. Preflight fails closed on unrecoverable stale-generation child rows
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaName}"`);
          for (const stmt of migStatements) {
            await tx.$executeRawUnsafe(stmt);
          }
        }),
      ).rejects.toThrow(/stale/i);

      // 2. Clean stale row (operator action) -> migration succeeds & backfills cleanly
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaName}"`);
        await tx.$executeRawUnsafe(`DELETE FROM "repository_symbols" WHERE "generation" = 1`);
        for (const stmt of migStatements) {
          await tx.$executeRawUnsafe(stmt);
        }
      });

      const backfilled = await prisma.$queryRawUnsafe<
        Array<{ current_generation: number | null; gen_status: string; gen_num: number }>
      >(`
        SELECT ri.current_generation, rig.status::text AS gen_status, rig.generation AS gen_num
        FROM "${schemaName}".repository_indexes ri
        JOIN "${schemaName}".repository_index_generations rig
          ON rig.index_id = ri.id AND rig.generation = ri.current_generation
      `);
      expect(backfilled).toEqual([{ current_generation: 2, gen_status: 'COMPLETED', gen_num: 2 }]);
    } finally {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('blocks markGenerationForPurge when an Investigation references the generation and aligns recovery aggregateType', async () => {
    if (!dbAvailable) return;
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    try {
      const index = await prisma.repositoryIndex.create({
        data: {
          revisionId: rev.id,
          analyzerVersion: '0.1.0',
          idempotencyKey: `${rev.id}:0.1.0`,
          generationCounter: 2,
        },
      });
      const gen1 = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 1,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'COMPLETED',
          completedAt: new Date(),
        },
      });
      await prisma.investigation.create({
        data: {
          repositoryId: repo.id,
          revisionId: rev.id,
          indexId: index.id,
          generationId: gen1.id,
          generation: 1,
          idempotencyKey: 'cleanup-block-check',
          requestDigest: 'a'.repeat(64),
          bugReport: 'Pinned bug',
          queuedOutboxEventId: randomUUID(),
        },
      });

      // Default markGenerationForPurge queries `investigations` and returns blocked_by_reference
      expect(await markGenerationForPurge(prisma, { indexId: index.id, generation: 1 })).toBe(
        'blocked_by_reference',
      );

      // Lease recovery uses aggregateType='RepositoryIndexGeneration' and aggregateId=createdGen.id
      await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: index.id,
          generation: 2,
          inventoryId: inv.id,
          revisionId: rev.id,
          status: 'RUNNING',
          claimToken: 'expired-claim',
          leaseExpiresAt: new Date(Date.now() - 5_000),
        },
      });
      const recovered = await recoverExpiredIndexes(prisma, logger, { batchSize: 10 });
      const rec = recovered.find((r) => r.id === index.id && r.generation === 3);
      expect(rec).toBeDefined();
      const events = await prisma.outboxEvent.findMany({
        where: {
          aggregateType: 'RepositoryIndexGeneration',
          aggregateId: rec!.generationId,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
        },
      });
      expect(events).toHaveLength(1);
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndexGeneration' },
      });
      await deleteTestRepository(prisma, repo.id);
    }
  });

  it('dispatches investigation.requested.v1 and ingestion events to their queues while leaving unsupported events PENDING without starvation', async () => {
    if (!dbAvailable) return;
    const unsupportedId = randomUUID();
    const investigationEvtId = randomUUID();
    const ingestionEvtId = randomUUID();
    const staleInvestigationEvtId = randomUUID();
    const dbNowRows = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
    const dbNowMs = dbNowRows[0]!.now.getTime();
    const initialAvailableAt = new Date(dbNowMs - 10_000);
    const { repo, rev, inv } = await seedRepoRevisionInventory({ withEligibleFile: true });
    const index = await prisma.repositoryIndex.create({
      data: {
        revisionId: rev.id,
        analyzerVersion: '0.1.0',
        idempotencyKey: `${rev.id}:0.1.0`,
        generationCounter: 1,
      },
    });
    const gen = await prisma.repositoryIndexGeneration.create({
      data: {
        indexId: index.id,
        generation: 1,
        inventoryId: inv.id,
        revisionId: rev.id,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        completedAt: new Date(),
      },
    });
    const investigation = await prisma.investigation.create({
      data: {
        repositoryId: repo.id,
        revisionId: rev.id,
        indexId: index.id,
        generationId: gen.id,
        generation: 1,
        idempotencyKey: `idem-${investigationEvtId}`,
        requestDigest: 'a'.repeat(64),
        bugReport: 'Test bug report',
        status: 'QUEUED',
        queuedOutboxEventId: investigationEvtId,
        symptoms: {
          create: { ordinal: 0, description: 'Test symptom' },
        },
      },
    });

    try {
      await prisma.outboxEvent.create({
        data: {
          id: unsupportedId,
          eventType: 'future.unsupported.v1',
          aggregateType: 'FutureAggregate',
          aggregateId: randomUUID(),
          availableAt: initialAvailableAt,
          payload: { schemaVersion: 'v1' },
          status: 'PENDING',
        },
      });
      await prisma.outboxEvent.create({
        data: {
          id: staleInvestigationEvtId,
          eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
          aggregateType: 'Investigation',
          aggregateId: investigation.id,
          availableAt: new Date(dbNowMs - 7_000),
          payload: {
            schemaVersion: 'v1',
            investigationId: investigation.id,
            repositoryId: repo.id,
            revisionId: rev.id,
            indexId: index.id,
            generationId: gen.id,
            generation: 1,
          },
          status: 'PENDING',
        },
      });
      await prisma.outboxEvent.create({
        data: {
          id: investigationEvtId,
          eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
          aggregateType: 'Investigation',
          aggregateId: investigation.id,
          availableAt: new Date(dbNowMs - 5_000),
          payload: {
            schemaVersion: 'v1',
            investigationId: investigation.id,
            repositoryId: repo.id,
            revisionId: rev.id,
            indexId: index.id,
            generationId: gen.id,
            generation: 1,
          },
          status: 'PENDING',
        },
      });
      await prisma.outboxEvent.create({
        data: {
          id: ingestionEvtId,
          eventType: OUTBOX_EVENT_INGESTION_REQUESTED,
          aggregateType: 'RepositoryIngestion',
          aggregateId: randomUUID(),
          availableAt: new Date(dbNowMs - 3_000),
          payload: {
            schemaVersion: 'v1',
            ingestionId: randomUUID(),
            repositoryId: repo.id,
            requestedRef: 'main',
            generation: 1,
          },
          status: 'PENDING',
        },
      });

      const store = createPrismaOutboxStore(prisma);
      const ingestionAdd = vi.fn(async () => ({ id: 'ok-ing' }) as unknown as Job);
      const investigationAdd = vi.fn(async () => ({ id: 'ok-inv' }) as unknown as Job);
      const res = await dispatchOutboxBatch(
        store,
        { ingestion: { add: ingestionAdd }, investigation: { add: investigationAdd } },
        logger,
        { batchSize: 10 },
      );

      expect(res.claimed).toBe(3);
      expect(res.published).toBe(2);
      expect(res.staleFenced).toBe(1);
      expect(res.failed).toBe(0);
      expect(investigationAdd).toHaveBeenCalledTimes(1);
      expect(ingestionAdd).toHaveBeenCalledTimes(1);

      const unsupportedRow = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: unsupportedId },
      });
      expect(unsupportedRow.status).toBe('PENDING');
      expect(unsupportedRow.attemptCount).toBe(0);
      expect(unsupportedRow.lastError).toBeNull();
      expect(unsupportedRow.availableAt.getTime()).toBe(initialAvailableAt.getTime());

      const invEvtRow = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: investigationEvtId },
      });
      expect(invEvtRow.status).toBe('PUBLISHED');

      const ingEvtRow = await prisma.outboxEvent.findUniqueOrThrow({
        where: { id: ingestionEvtId },
      });
      expect(ingEvtRow.status).toBe('PUBLISHED');
    } finally {
      await prisma.outboxEvent.deleteMany({
        where: {
          id: { in: [unsupportedId, investigationEvtId, ingestionEvtId, staleInvestigationEvtId] },
        },
      });
      await deleteTestRepository(prisma, repo.id);
    }
  });
});
