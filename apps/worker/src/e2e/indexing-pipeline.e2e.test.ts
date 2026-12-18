import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { OUTBOX_EVENT_INDEXING_REQUESTED, REPOSITORY_INDEXING_QUEUE } from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnalyzerClient } from '../indexing/analyzer-client.js';
import { sweepStaleIndexGenerations } from '../indexing/cleanup.js';
import {
  buildIndexingJobId,
  createPrismaOutboxStore,
  dispatchOutboxBatch,
} from '../outbox/dispatcher.js';
import { recoverExpiredIndexes } from '../outbox/recovery.js';
import {
  findVisibleCompletedIndex,
  processRepositoryIndexing,
} from '../processors/repository-indexing.js';
import { processRepositoryInventory } from '../processors/repository-inventory.js';

const RUN_E2E = process.env['RUN_E2E_TESTS'] === '1';
const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const ANALYZER_DIR = path.join(REPO_ROOT, 'services', 'analyzer');
const logger = createLogger({ service: 'worker-e2e', level: 'silent', env: 'test' });

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/internal/v1/health`);
      if (res.ok) return;
    } catch {
      // Waiting for uvicorn startup
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Analyzer failed to become healthy at ${baseUrl} within ${timeoutMs}ms`);
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'ForgeLens E2E',
      GIT_AUTHOR_EMAIL: 'e2e@forgelens.local',
      GIT_COMMITTER_NAME: 'ForgeLens E2E',
      GIT_COMMITTER_EMAIL: 'e2e@forgelens.local',
    },
  })
    .toString('utf8')
    .trim();
}

async function waitForCondition(
  fn: () => Promise<boolean>,
  timeoutMs = 20_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe.skipIf(!RUN_E2E)('Milestone 2.1D live end-to-end indexing pipeline', () => {
  let prisma: PrismaClient;
  let redis: Redis;
  let analyzerProc: ChildProcess | null = null;
  let analyzerBaseUrl = '';
  let internalToken = '';
  let snapshotRoot = '';
  let workDir = '';
  let commitSha = '';
  const createdRepoIds: string[] = [];

  async function seedFixtureRepo(analyzerVersion = '0.1.0') {
    const unique = randomUUID().slice(0, 8);
    const repoStorageKey = `fixture/e2e-${unique}/bare.git`;
    const bareDir = path.join(snapshotRoot, repoStorageKey);
    await fs.mkdir(path.dirname(bareDir), { recursive: true });
    runGit(['clone', '--bare', workDir, bareDir], snapshotRoot);

    const repo = await prisma.repository.create({
      data: {
        canonicalUrl: `https://github.com/forgelens-e2e/fixture-${unique}`,
        provider: 'GITHUB',
        owner: 'forgelens-e2e',
        name: `fixture-${unique}`,
      },
    });
    createdRepoIds.push(repo.id);
    const rev = await prisma.repositoryRevision.create({
      data: {
        repositoryId: repo.id,
        commitSha,
        requestedRef: 'main',
        snapshotStatus: 'COMPLETED',
      },
    });
    await prisma.repositorySnapshot.create({
      data: {
        revisionId: rev.id,
        status: 'VERIFIED',
        storageKey: repoStorageKey,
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

    const invJob = {
      id: `inventory-${inv.id}-gen-1`,
      data: {
        schemaVersion: 'v1',
        inventoryId: inv.id,
        revisionId: rev.id,
        repositoryId: repo.id,
        commitSha,
        inventoryVersion: '1.0.0',
        generation: 1,
        outboxEventId: randomUUID(),
      },
      opts: { attempts: 3 },
      attemptsMade: 0,
    } as unknown as Job;

    const invOutcome = await processRepositoryInventory(invJob, prisma, logger, {
      config: {
        snapshotStorageDir: snapshotRoot,
        enableAutoIndexing: true,
        analyzerVersion,
      },
    });
    expect(invOutcome.status).toBe('completed');

    const index = await prisma.repositoryIndex.findUniqueOrThrow({
      where: { idempotencyKey: `${rev.id}:${analyzerVersion}` },
    });
    const generation = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
      where: { indexId_generation: { indexId: index.id, generation: 1 } },
    });
    return { repo, rev, inv, index, generation };
  }

  beforeAll(async () => {
    prisma = createPrismaClient(DB_URL);
    await prisma.$queryRaw`SELECT 1`;
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    await redis.ping();

    // Build deterministic local Git repository fixture (cloned per test with unique storageKey)
    snapshotRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-e2e-snap-'));
    workDir = path.join(snapshotRoot, 'work');
    await fs.mkdir(path.join(workDir, 'src'), { recursive: true });

    await fs.writeFile(
      path.join(workDir, 'src', 'types.ts'),
      'export interface CalculationResult {\n  value: number;\n}\nexport type Op = "add" | "mul";\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(workDir, 'src', 'math.ts'),
      'import type { CalculationResult } from "./types";\nexport function add(a: number, b: number): number {\n  return a + b;\n}\nexport class Calculator {\n  compute(a: number, b: number): CalculationResult {\n    return { value: add(a, b) };\n  }\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(workDir, 'src', 'index.ts'),
      'import { Calculator } from "./math";\nexport function run(a: number, b: number): number {\n  return new Calculator().compute(a, b).value;\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(workDir, 'src', 'helper.js'),
      'export function greet(name) {\n  return `hi ${name}`;\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(workDir, 'src', 'util.js'),
      'import { greet } from "./helper";\nexport function welcome(name) {\n  return greet(name).toUpperCase();\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(workDir, 'src', 'malformed.ts'),
      'export function validBefore() { return 1; }\nexport function broken( { return 2;\n',
      'utf8',
    );
    await fs.writeFile(path.join(workDir, 'README.md'), '# ForgeLens E2E Fixture\n', 'utf8');

    runGit(['init', '-b', 'main'], workDir);
    runGit(['add', '.'], workDir);
    runGit(['commit', '-m', 'E2E deterministic fixture commit'], workDir);
    commitSha = runGit(['rev-parse', 'HEAD'], workDir);

    // Start real Python FastAPI analyzer with internal service token
    const port = await findFreePort();
    analyzerBaseUrl = `http://127.0.0.1:${port}`;
    internalToken = randomBytes(24).toString('hex');

    analyzerProc = spawn(
      'uv',
      ['run', 'uvicorn', 'analyzer.main:app', '--host', '127.0.0.1', '--port', String(port)],
      {
        cwd: ANALYZER_DIR,
        env: {
          ...process.env,
          ANALYZER_ENV: 'test',
          ANALYZER_INTERNAL_TOKEN: internalToken,
          ANALYZER_MAX_CONCURRENCY: '1',
          ANALYZER_LOG_LEVEL: 'WARNING',
        },
        stdio: 'pipe',
        windowsHide: true,
      },
    );

    await waitForHealth(analyzerBaseUrl, 30_000);
  }, 60_000);

  afterAll(async () => {
    if (analyzerProc && !analyzerProc.killed) {
      analyzerProc.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
      await new Promise<void>((resolve) => {
        analyzerProc?.once('close', () => resolve());
        setTimeout(() => resolve(), 3000);
      });
    }
    for (const repoId of createdRepoIds) {
      await prisma.outboxEvent.deleteMany({
        where: { aggregateType: 'RepositoryIndexGeneration' },
      });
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
        await prisma.repositoryIndexFileOutcome.deleteMany({
          where: { indexId: { in: indexIds } },
        });
        await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
        await prisma.repositoryIndexBatch.deleteMany({ where: { indexId: { in: indexIds } } });
      }
      await prisma.repository.delete({ where: { id: repoId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
    if (redis) {
      await redis.quit();
    }
    if (snapshotRoot) {
      await fs.rm(snapshotRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);

  it('Scenario A & B: executes full live pipeline via outbox + Redis/BullMQ + Python analyzer and verifies duplicate delivery idempotency', async () => {
    const { repo, rev, inv, index, generation } = await seedFixtureRepo();
    const queue = new Queue(REPOSITORY_INDEXING_QUEUE, { connection: redis });
    const analyzerClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      requestTimeoutMs: 30_000,
    });

    const worker = new Worker(
      REPOSITORY_INDEXING_QUEUE,
      async (job) =>
        processRepositoryIndexing(job, prisma, logger, {
          config: { snapshotStorageDir: snapshotRoot, batchMaxFiles: 50 },
          deps: { analyzerClient },
        }),
      { connection: redis, concurrency: 1 },
    );

    try {
      // Real outbox dispatcher pushes to real Redis/BullMQ queue
      const store = createPrismaOutboxStore(prisma);
      const dispatchRes = await dispatchOutboxBatch(
        store,
        { ingestion: queue, indexing: queue },
        logger,
        { batchSize: 10 },
      );
      expect(dispatchRes.published).toBeGreaterThanOrEqual(1);

      await waitForCondition(
        async () => {
          const row = await prisma.repositoryIndexGeneration.findUnique({
            where: { id: generation.id },
          });
          return row?.status === 'COMPLETED';
        },
        30_000,
        'RepositoryIndex COMPLETED via live BullMQ + Python analyzer',
      );

      const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(visible).not.toBeNull();
      expect(visible!.index.status).toBe('COMPLETED');
      expect(visible!.index.effectiveVersionHash).toMatch(/^[0-9a-f]{64}$/);
      expect(visible!.symbols.length).toBeGreaterThan(0);
      expect(visible!.edges.length).toBeGreaterThan(0);
      expect(visible!.batches.length).toBeGreaterThan(0);
      expect(visible!.fileOutcomes.length).toBe(visible!.index.eligibleFileCount);

      // Verify exact commit SHA is immutable
      const dbRev = await prisma.repositoryRevision.findUniqueOrThrow({ where: { id: rev.id } });
      expect(dbRev.commitSha).toBe(commitSha);

      // Emit exact database evidence JSON for Milestone 2.1D report
      console.log(
        'E2E_SCENARIO_A_EVIDENCE=' +
          JSON.stringify({
            repositoryId: repo.id,
            revisionId: rev.id,
            commitSha: dbRev.commitSha,
            inventoryId: inv.id,
            indexId: visible!.index.id,
            generation: visible!.index.generation,
            status: visible!.index.status,
            analyzerVersion: index.analyzerVersion,
            effectiveVersionHash: visible!.index.effectiveVersionHash,
            eligibleFileCount: visible!.index.eligibleFileCount,
            indexedFileCount: visible!.index.indexedFileCount,
            abortedFileCount: visible!.index.abortedFileCount,
            skippedFileCount: visible!.index.skippedFileCount,
            batchCount: visible!.batches.length,
            batchIndices: visible!.batches.map((b) => b.batchIndex).sort((a, b) => a - b),
            symbolCount: visible!.symbols.length,
            edgeCount: visible!.edges.length,
            fileOutcomeCount: visible!.fileOutcomes.length,
            diagnosticCount: visible!.diagnostics.length,
          }),
      );

      // Scenario B: Duplicate delivery of identical job must not duplicate rows or corrupt COMPLETED
      const dupOut = await processRepositoryIndexing(
        {
          id: buildIndexingJobId(generation.id, generation.queuedOutboxEventId ?? randomUUID()),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: generation.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha,
            analyzerVersion: '0.1.0',
            generation: visible!.index.generation,
            outboxEventId: randomUUID(),
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        { config: { snapshotStorageDir: snapshotRoot }, deps: { analyzerClient } },
      );
      expect(dupOut).toEqual({ status: 'skipped', reason: 'already_completed' });
      const afterDup = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
      expect(afterDup!.symbols.length).toBe(visible!.symbols.length);
      expect(afterDup!.edges.length).toBe(visible!.edges.length);
    } finally {
      await worker.close();
      await queue.close();
    }
  }, 45_000);

  it('Scenario C: handles analyzer unavailability with retryable QUEUED state and recovers when available', async () => {
    const { repo, rev, inv, index, generation } = await seedFixtureRepo();
    const deadPort = await findFreePort();
    const deadClient = new AnalyzerClient({
      baseUrl: `http://127.0.0.1:${deadPort}`,
      internalToken,
      requestTimeoutMs: 2_000,
    });
    const liveClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      requestTimeoutMs: 30_000,
    });

    const job = (outboxEventId: string) =>
      ({
        id: buildIndexingJobId(generation.id, outboxEventId),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          generationId: generation.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha,
          analyzerVersion: '0.1.0',
          generation: 1,
          outboxEventId,
        },
        opts: { attempts: 1 },
        attemptsMade: 0,
      }) as unknown as Job;

    const requeued = await processRepositoryIndexing(
      job(generation.queuedOutboxEventId ?? randomUUID()),
      prisma,
      logger,
      {
        config: { snapshotStorageDir: snapshotRoot, maxLocalRetries: 0, maxExecutionAttempts: 3 },
        deps: { analyzerClient: deadClient },
      },
    );
    expect(requeued.status).toBe('requeued');
    if (requeued.status !== 'requeued') throw new Error('expected requeued');

    const midState = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
      where: { id: generation.id },
    });
    expect(midState.status).toBe('QUEUED');
    expect(midState.generation).toBe(1);
    expect(midState.queuedOutboxEventId).toBe(requeued.nextOutboxEventId);
    expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

    // Analyzer recovers -> same generation completes cleanly with new authorized outbox event
    const recovered = await processRepositoryIndexing(
      job(requeued.nextOutboxEventId!),
      prisma,
      logger,
      {
        config: { snapshotStorageDir: snapshotRoot, maxExecutionAttempts: 3 },
        deps: { analyzerClient: liveClient },
      },
    );
    expect(recovered.status).toBe('completed');
  }, 30_000);

  it('Scenario D: graceful shutdown preserves generation/QUEUED and abrupt lease expiry recovers to generation+1', async () => {
    const { repo, rev, inv, index, generation } = await seedFixtureRepo();
    const liveClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      requestTimeoutMs: 30_000,
    });

    // Graceful shutdown preserves generation and sets QUEUED
    const shutdownController = new AbortController();
    shutdownController.abort();
    const shutdownOutcome = await processRepositoryIndexing(
      {
        id: buildIndexingJobId(generation.id, generation.queuedOutboxEventId!),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          generationId: generation.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha,
          analyzerVersion: '0.1.0',
          generation: 1,
          outboxEventId: generation.queuedOutboxEventId!,
        },
        opts: { attempts: 1 },
        attemptsMade: 0,
      } as unknown as Job,
      prisma,
      logger,
      {
        shutdownSignal: shutdownController.signal,
        config: { snapshotStorageDir: snapshotRoot },
        deps: { analyzerClient: liveClient },
      },
    );
    expect(shutdownOutcome).toMatchObject({ status: 'requeued', reason: 'shutdown' });

    const afterShutdown = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
      where: { id: generation.id },
    });
    expect(afterShutdown.status).toBe('QUEUED');
    expect(afterShutdown.generation).toBe(1);

    // Simulate abrupt termination leaving expired RUNNING lease -> durable recovery marks gen 1 FAILED and allocates gen 2
    await prisma.repositoryIndexGeneration.update({
      where: { id: generation.id },
      data: {
        status: 'RUNNING',
        claimToken: 'crashed-worker',
        leaseExpiresAt: new Date(Date.now() - 5_000),
        queuedOutboxEventId: null,
      },
    });
    const recoveredRows = await recoverExpiredIndexes(prisma, logger, { batchSize: 10 });
    const recoveredRow = recoveredRows.find((r) => r.id === index.id && r.generation === 2);
    expect(recoveredRow).toBeDefined();

    const gen2 = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
      where: { id: recoveredRow!.generationId },
    });
    const out = await processRepositoryIndexing(
      {
        id: buildIndexingJobId(gen2.id, gen2.queuedOutboxEventId!),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          generationId: gen2.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha,
          analyzerVersion: '0.1.0',
          generation: 2,
          outboxEventId: gen2.queuedOutboxEventId!,
        },
        opts: { attempts: 1 },
        attemptsMade: 0,
      } as unknown as Job,
      prisma,
      logger,
      { config: { snapshotStorageDir: snapshotRoot }, deps: { analyzerClient: liveClient } },
    );
    expect(out.status).toBe('completed');
    const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
    expect(visible!.index.generation).toBe(2);
  }, 30_000);

  it('Scenario E & F: enforces internal token auth failure cleanup and rejects version mismatch', async () => {
    const { repo, rev, inv, index, generation } = await seedFixtureRepo();
    const badAuthClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken: 'wrong-token-' + 'x'.repeat(24),
      requestTimeoutMs: 10_000,
    });

    await expect(
      processRepositoryIndexing(
        {
          id: buildIndexingJobId(generation.id, generation.queuedOutboxEventId!),
          data: {
            schemaVersion: 'v1',
            indexId: index.id,
            generationId: generation.id,
            inventoryId: inv.id,
            revisionId: rev.id,
            repositoryId: repo.id,
            commitSha,
            analyzerVersion: '0.1.0',
            generation: 1,
            outboxEventId: generation.queuedOutboxEventId!,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        } as unknown as Job,
        prisma,
        logger,
        { config: { snapshotStorageDir: snapshotRoot }, deps: { analyzerClient: badAuthClient } },
      ),
    ).rejects.toThrow(/token|unauthorized/i);

    const failedRow = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
      where: { id: generation.id },
    });
    expect(failedRow.status).toBe('FAILED');
    expect(failedRow.errorCode).toBe('ANALYZER_UNAUTHORIZED');
    expect(await findVisibleCompletedIndex(prisma, rev.id, '0.1.0')).toBeNull();

    await sweepStaleIndexGenerations(prisma, logger, { maxTargets: 10 });
    expect(await prisma.repositorySymbol.count({ where: { indexId: index.id } })).toBe(0);

    // Scenario F: Live analyzer version mismatch rejected before mixing outputs
    const liveClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      requestTimeoutMs: 15_000,
    });
    await expect(
      liveClient.analyzeSymbols(
        {
          contractVersion: 'v1',
          revisionId: rev.id,
          commitSha,
          indexId: index.id,
          generation: 1,
          analyzerVersion: '0.1.0',
          enableCompilerEnrichment: false,
          files: [
            {
              path: 'src/index.ts',
              objectSha: '1'.repeat(40),
              language: 'typescript',
              content: 'export const x = 1;',
            },
          ],
          configFiles: [],
          limits: {
            parseTimeoutMs: 5000,
            compilerTimeoutMs: 5000,
            maxFileBytes: 1_048_576,
            maxAstNodes: 500_000,
            compilerMaxOldSpaceMb: 256,
          },
        },
        { expectedEffectiveVersionHash: 'f'.repeat(64) },
      ),
    ).rejects.toMatchObject({ code: 'ANALYZER_VERSION_MISMATCH' });

    // Check outbox event table uses expected event type
    const events = await prisma.outboxEvent.findMany({
      where: {
        aggregateType: 'RepositoryIndexGeneration',
        aggregateId: generation.id,
        eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
      },
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it('Scenario G: deterministically splits batches when live analyzer response exceeds maxResponseBytes', async () => {
    const { repo, rev, inv, index, generation } = await seedFixtureRepo();
    const versionProbe = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      requestTimeoutMs: 15_000,
    });
    const versionInfo = await versionProbe.getVersion();
    const reqPayload = {
      contractVersion: 'v1' as const,
      revisionId: rev.id,
      commitSha,
      indexId: index.id,
      generation: 1,
      analyzerVersion: '0.1.0',
      enableCompilerEnrichment: false,
      files: [
        {
          path: 'src/math.ts',
          objectSha: '1'.repeat(40),
          language: 'typescript' as const,
          content: 'export function add(a: number, b: number) { return a + b; }\n',
        },
        {
          path: 'src/index.ts',
          objectSha: '2'.repeat(40),
          language: 'typescript' as const,
          content: 'export function run() { return 1; }\n',
        },
      ],
      configFiles: [],
      limits: {
        parseTimeoutMs: 5000,
        compilerTimeoutMs: 5000,
        maxFileBytes: 1_048_576,
        maxAstNodes: 500_000,
        compilerMaxOldSpaceMb: 256,
      },
    };
    const fullResp = await versionProbe.analyzeSymbols(reqPayload, {
      expectedEffectiveVersionHash: versionInfo.effectiveVersionHash,
    });
    const fullBytes = Buffer.byteLength(JSON.stringify(fullResp), 'utf8');
    // Set response cap below the multi-file response size so the live analyzer triggers SPLIT_BATCH
    const tightClient = new AnalyzerClient({
      baseUrl: analyzerBaseUrl,
      internalToken,
      maxResponseBytes: Math.max(256, fullBytes - 10),
      requestTimeoutMs: 30_000,
    });

    const out = await processRepositoryIndexing(
      {
        id: buildIndexingJobId(generation.id, generation.queuedOutboxEventId!),
        data: {
          schemaVersion: 'v1',
          indexId: index.id,
          generationId: generation.id,
          inventoryId: inv.id,
          revisionId: rev.id,
          repositoryId: repo.id,
          commitSha,
          analyzerVersion: '0.1.0',
          generation: 1,
          outboxEventId: generation.queuedOutboxEventId!,
        },
        opts: { attempts: 1 },
        attemptsMade: 0,
      } as unknown as Job,
      prisma,
      logger,
      {
        config: { snapshotStorageDir: snapshotRoot, batchMaxFiles: 50 },
        deps: { analyzerClient: tightClient },
      },
    );
    expect(out.status).toBe('completed');
    const visible = await findVisibleCompletedIndex(prisma, rev.id, '0.1.0');
    expect(visible).not.toBeNull();
    // Split tree produced distinct non-root batch indices (> 1)
    expect(visible!.batches.length).toBeGreaterThanOrEqual(2);
    expect(visible!.batches.some((b) => b.batchIndex >= 2)).toBe(true);
  }, 45_000);
});
