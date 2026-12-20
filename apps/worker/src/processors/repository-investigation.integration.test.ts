import { createHash, randomUUID } from 'node:crypto';
import {
  INVESTIGATION_CONTRACT_VERSION,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { markGenerationForPurge } from '../indexing/cleanup.js';
import {
  buildInvestigationJobId,
  createPrismaOutboxStore,
  dispatchOutboxBatch,
} from '../outbox/dispatcher.js';
import { recoverExpiredInvestigations } from '../outbox/recovery.js';
import { ActiveLeaseHeldError } from './repository-ingestion.js';
import { processRepositoryInvestigation } from './repository-investigation.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

const logger = createLogger({
  service: 'worker-investigation-int-test',
  level: 'silent',
  env: 'test',
});

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

async function deleteTestRepo(prisma: PrismaClient, repoId: string): Promise<void> {
  await prisma.outboxEvent.deleteMany({
    where: { aggregateType: 'Investigation' },
  });
  await prisma.investigation.deleteMany({ where: { repositoryId: repoId } });
  const indexes = await prisma.repositoryIndex.findMany({
    where: { revision: { repositoryId: repoId } },
    select: { id: true },
  });
  const indexIds = indexes.map((i) => i.id);
  if (indexIds.length > 0) {
    await prisma.repositoryIndexDiagnostic.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexFileOutcome.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryModuleEdge.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySymbol.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositorySemanticProject.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndexBatch.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndex.updateMany({
      where: { id: { in: indexIds } },
      data: { currentGenerationIndexId: null, currentGeneration: null },
    });
    await prisma.repositoryIndexGeneration.updateMany({
      where: { indexId: { in: indexIds }, retentionStatus: 'RETAINED' },
      data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
    });
    await prisma.repositoryIndexGeneration.deleteMany({ where: { indexId: { in: indexIds } } });
    await prisma.repositoryIndex.deleteMany({ where: { id: { in: indexIds } } });
  }
  await prisma.repository.deleteMany({ where: { id: repoId } });
}

describe('repository-investigation lifecycle & persistence PostgreSQL integration', () => {
  let prisma: PrismaClient;
  const createdRepoIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient(DB_URL);
  });

  afterAll(async () => {
    for (const repoId of createdRepoIds) {
      await deleteTestRepo(prisma, repoId);
    }
    await prisma.$disconnect();
  });

  async function seedInvestigationFixture(symptomDescription: string) {
    const repoId = randomUUID();
    createdRepoIds.push(repoId);
    const revId = randomUUID();
    const invId = randomUUID();
    const indexId = randomUUID();
    const genId = randomUUID();
    const investigationId = randomUUID();
    const symptomId = randomUUID();
    const outboxEventId = randomUUID();

    await prisma.repository.create({
      data: {
        id: repoId,
        provider: 'GITHUB',
        owner: 'forgelens-test',
        name: `inv-proc-${repoId.slice(0, 8)}`,
        canonicalUrl: `https://github.com/forgelens-test/inv-proc-${repoId.slice(0, 8)}`,
        defaultBranch: 'main',
      },
    });

    await prisma.repositoryRevision.create({
      data: {
        id: revId,
        repositoryId: repoId,
        commitSha: sha40(`commit-${repoId}`),
        requestedRef: 'main',
      },
    });

    await prisma.repositoryInventory.create({
      data: {
        id: invId,
        revisionId: revId,
        inventoryVersion: '1.1.0',
        idempotencyKey: `inv-${revId}`,
        status: 'COMPLETED',
        generation: 1,
        completedAt: new Date(),
      },
    });

    await prisma.repositoryInventoryFile.createMany({
      data: [
        {
          inventoryId: invId,
          generation: 1,
          path: 'src/auth/verify.ts',
          objectSha: sha40(`f1-${repoId}`),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 512,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
        {
          inventoryId: invId,
          generation: 1,
          path: 'src/hot/pool.ts',
          objectSha: sha40(`f2-${repoId}`),
          objectType: 'BLOB',
          fileMode: '100644',
          sizeBytes: 1024,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
        },
      ],
    });

    await prisma.repositoryIndex.create({
      data: {
        id: indexId,
        revisionId: revId,
        analyzerVersion: '1.0.0',
        idempotencyKey: `idx-${revId}`,
        generationCounter: 1,
      },
    });

    await prisma.repositoryIndexGeneration.create({
      data: {
        id: genId,
        indexId,
        generation: 1,
        inventoryId: invId,
        revisionId: revId,
        status: 'COMPLETED',
        retentionStatus: 'RETAINED',
        completedAt: new Date(),
      },
    });

    await prisma.repositoryIndex.update({
      where: { id: indexId },
      data: { currentGenerationIndexId: indexId, currentGeneration: 1 },
    });

    const exactSymId = sha64(`exact-${repoId}`);
    await prisma.repositorySymbol.create({
      data: {
        indexId,
        generation: 1,
        symbolId: exactSymId,
        filePath: 'src/auth/verify.ts',
        name: 'verifySignature',
        kind: 'FUNCTION',
        isExported: true,
        overloadIndex: 0,
        parametersJson: [],
        startLine: 10,
        startColumn: 1,
        endLine: 25,
        endColumn: 2,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      },
    });

    await prisma.repositorySymbol.createMany({
      data: Array.from({ length: 15 }, (_, i) => ({
        indexId,
        generation: 1,
        symbolId: sha64(`hot-${repoId}-${i}`),
        filePath: 'src/hot/pool.ts',
        name: 'commonHot',
        kind: 'VARIABLE',
        isExported: false,
        overloadIndex: i,
        parametersJson: [],
        startLine: i + 1,
        startColumn: 1,
        endLine: i + 1,
        endColumn: 15,
        language: 'typescript',
        syntaxSource: 'TREE_SITTER',
      })),
    });

    await prisma.investigation.create({
      data: {
        id: investigationId,
        repositoryId: repoId,
        revisionId: revId,
        indexId,
        generationId: genId,
        generation: 1,
        idempotencyKey: `idem-${investigationId}`,
        requestDigest: sha64(`digest-${investigationId}`),
        bugReport: 'Bug report',
        status: 'QUEUED',
        queuedOutboxEventId: outboxEventId,
        symptoms: {
          create: {
            id: symptomId,
            ordinal: 0,
            description: symptomDescription,
          },
        },
      },
    });

    await prisma.outboxEvent.create({
      data: {
        id: outboxEventId,
        eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
        aggregateType: 'Investigation',
        aggregateId: investigationId,
        payload: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId,
          repositoryId: repoId,
          revisionId: revId,
          indexId,
          generationId: genId,
          generation: 1,
        },
        status: 'PENDING',
      },
    });

    return {
      repoId,
      revId,
      invId,
      indexId,
      genId,
      investigationId,
      symptomId,
      outboxEventId,
      exactSymId,
    };
  }

  it('dispatches outbox event, persists EXACT candidate certainty alongside unrelated truncation, and skips duplicate delivery', async () => {
    const f = await seedInvestigationFixture('commonHot failed inside verifySignature');
    const addSpy = vi.fn().mockResolvedValue({ id: 'job-1' });
    const store = createPrismaOutboxStore(prisma);

    const dispatchRes = await dispatchOutboxBatch(
      store,
      { ingestion: { add: vi.fn() }, investigation: { add: addSpy } },
      logger,
    );
    expect(dispatchRes.published).toBe(1);
    expect(addSpy).toHaveBeenCalledWith(
      OUTBOX_EVENT_INVESTIGATION_REQUESTED,
      expect.objectContaining({
        investigationId: f.investigationId,
        outboxEventId: f.outboxEventId,
      }),
      expect.objectContaining({
        jobId: buildInvestigationJobId(f.investigationId, f.outboxEventId),
        attempts: 1,
      }),
    );

    const jobPayload = addSpy.mock.calls[0]![1];
    const result = await processRepositoryInvestigation(
      { id: buildInvestigationJobId(f.investigationId, f.outboxEventId), data: jobPayload },
      prisma,
      logger,
      {
        config: {
          budgets: { perSymbolNameCap: 10, quantumRows: 10 },
        },
      },
    );

    expect(result.status).toBe('completed');
    expect(result.outcome).toBe('AMBIGUOUS');

    const persistedInv = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
      include: { localizations: true },
    });
    expect(persistedInv.status).toBe('COMPLETED');
    expect(persistedInv.localizationOutcome).toBe('AMBIGUOUS');
    expect(persistedInv.localizationTruncated).toBe(true);
    expect(persistedInv.localizationExhaustedBudgetsJson).toEqual(['PER_GROUP_ROW_CAP']);
    expect(persistedInv.claimToken).toBeNull();
    expect(persistedInv.queuedOutboxEventId).toBeNull();

    const exactRow = persistedInv.localizations.find((l) => l.symbolId === f.exactSymId);
    expect(exactRow).toBeDefined();
    expect(exactRow!.certainty).toBe('EXACT');
    expect(exactRow!.ambiguityReason).toBeNull();
    expect(exactRow!.truncated).toBe(false);
    expect(exactRow!.evidenceGroupIdsJson).toEqual([
      `${f.symptomId}::SYMBOL_NAME::verifySignature`,
    ]);

    const hotRows = persistedInv.localizations.filter((l) => l.matchedToken === 'commonHot');
    expect(hotRows).toHaveLength(10);
    expect(
      hotRows.every(
        (r) =>
          r.certainty === 'AMBIGUOUS' &&
          r.ambiguityReason === 'RETRIEVAL_BUDGET_EXHAUSTED' &&
          r.truncated === true,
      ),
    ).toBe(true);

    // Duplicate delivery after completion must skip safely without duplicating rows
    const dupRes = await processRepositoryInvestigation(
      { id: 'dup-job', data: jobPayload },
      prisma,
      logger,
    );
    expect(dupRes).toEqual({ status: 'skipped', reason: 'concurrent_claim' });

    // Retention check: cleanup cannot purge generation while investigation references it
    const purgeResult = await markGenerationForPurge(prisma, {
      indexId: f.indexId,
      generation: 1,
    });
    expect(purgeResult).toBe('blocked_by_reference');
  });

  it('throws ActiveLeaseHeldError on concurrent claim and fences stale claimToken', async () => {
    const f = await seedInvestigationFixture('verifySignature');
    const jobData = {
      schemaVersion: INVESTIGATION_CONTRACT_VERSION,
      investigationId: f.investigationId,
      repositoryId: f.repoId,
      revisionId: f.revId,
      indexId: f.indexId,
      generationId: f.genId,
      generation: 1,
      outboxEventId: f.outboxEventId,
    };

    const secondAttemptPromise: Array<Promise<unknown>> = [];
    const res = await processRepositoryInvestigation(
      { id: 'job-1', data: jobData },
      prisma,
      logger,
      {
        deps: {
          localize: async (lookup, input, opts) => {
            // Concurrent duplicate while Worker 1 holds active lease
            secondAttemptPromise.push(
              processRepositoryInvestigation({ id: 'job-2', data: jobData }, prisma, logger).catch(
                (e: unknown) => e,
              ),
            );
            // Simulate stale claimToken overwrite
            const out = await (
              await import('../investigations/localization-engine.js')
            ).localizeInvestigationSymptoms(lookup, input, opts);
            await prisma.investigation.update({
              where: { id: f.investigationId },
              data: { claimToken: 'stolen-claim-token' },
            });
            return out;
          },
        },
      },
    );

    expect(res).toEqual({ status: 'skipped', reason: 'lease_lost' });
    const concurrentErr = await secondAttemptPromise[0];
    expect(concurrentErr).toBeInstanceOf(ActiveLeaseHeldError);

    const inv = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
      include: { localizations: true },
    });
    expect(inv.status).toBe('RUNNING');
    expect(inv.localizations).toHaveLength(0);
  });

  it('handles lease expiry recovery, retry exhaustion, and transactional rollback on unavailable generation', async () => {
    const f = await seedInvestigationFixture('verifySignature');
    const basePayload = {
      schemaVersion: INVESTIGATION_CONTRACT_VERSION,
      investigationId: f.investigationId,
      repositoryId: f.repoId,
      revisionId: f.revId,
      indexId: f.indexId,
      generationId: f.genId,
      generation: 1,
    };

    // Attempt 1: retryable failure -> requeued
    const r1 = await processRepositoryInvestigation(
      { id: 'j1', data: { ...basePayload, outboxEventId: f.outboxEventId } },
      prisma,
      logger,
      {
        deps: {
          localize: async () => {
            throw new Error('Transient DB blip');
          },
        },
      },
    );
    expect(r1.status).toBe('requeued');

    const afterR1 = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    expect(afterR1.status).toBe('QUEUED');
    expect(afterR1.attemptCount).toBe(1);
    const evt2 = afterR1.queuedOutboxEventId!;
    expect(evt2).not.toBe(f.outboxEventId);

    // Attempt 2: claim, expire lease, and recover via recoverExpiredInvestigations
    await prisma.investigation.update({
      where: { id: f.investigationId },
      data: {
        status: 'RUNNING',
        queuedOutboxEventId: null,
        claimToken: 'expired-claim',
        leaseExpiresAt: new Date(Date.now() - 10_000),
        attemptCount: 2,
      },
    });
    const recovered = await recoverExpiredInvestigations(prisma, logger);
    expect(recovered.some((r) => r.id === f.investigationId && r.outcome === 'QUEUED')).toBe(true);

    const afterRec = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    const evt3 = afterRec.queuedOutboxEventId!;
    expect(afterRec.status).toBe('QUEUED');

    // Attempt 3: final attempt failure -> FAILED terminal
    const r3 = await processRepositoryInvestigation(
      { id: 'j3', data: { ...basePayload, outboxEventId: evt3 } },
      prisma,
      logger,
      {
        deps: {
          localize: async () => {
            throw new Error('Exhausted failure');
          },
        },
      },
    );
    expect(r3.status).toBe('failed');
    const finalInv = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    expect(finalInv.status).toBe('FAILED');
    expect(finalInv.attemptCount).toBe(3);
    expect(finalInv.completedAt).not.toBeNull();
  });

  it('distinguishes graceful shutdown (requeued even at max attempts) from explicit cancellation (CANCELLED) and rolls back if generation becomes unavailable', async () => {
    const f1 = await seedInvestigationFixture('verifySignature');
    const shutdownCtrl = new AbortController();
    const p1 = {
      schemaVersion: INVESTIGATION_CONTRACT_VERSION,
      investigationId: f1.investigationId,
      repositoryId: f1.repoId,
      revisionId: f1.revId,
      indexId: f1.indexId,
      generationId: f1.genId,
      generation: 1,
      outboxEventId: f1.outboxEventId,
    };

    const shutdownRes = await processRepositoryInvestigation(
      { id: 'j-shut', data: p1 },
      prisma,
      logger,
      {
        shutdownSignal: shutdownCtrl.signal,
        config: { maxExecutionAttempts: 1 },
        deps: {
          localize: async (_l, _i, opts) => {
            shutdownCtrl.abort();
            expect(opts?.signal?.aborted).toBe(true);
            throw new Error('aborted on shutdown');
          },
        },
      },
    );
    expect(shutdownRes).toEqual({ status: 'requeued', reason: 'INVESTIGATION_WORKER_SHUTDOWN' });

    const f2 = await seedInvestigationFixture('verifySignature');
    const cancelCtrl = new AbortController();
    const cancelRes = await processRepositoryInvestigation(
      {
        id: 'j-cancel',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f2.investigationId,
          repositoryId: f2.repoId,
          revisionId: f2.revId,
          indexId: f2.indexId,
          generationId: f2.genId,
          generation: 1,
          outboxEventId: f2.outboxEventId,
        },
      },
      prisma,
      logger,
      {
        signal: cancelCtrl.signal,
        deps: {
          localize: async () => {
            cancelCtrl.abort();
            throw new Error('cancelled');
          },
        },
      },
    );
    expect(cancelRes).toEqual({ status: 'cancelled', reason: 'INVESTIGATION_CANCELLED' });

    const f3 = await seedInvestigationFixture('verifySignature');
    const rollbackRes = await processRepositoryInvestigation(
      {
        id: 'j-rb',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f3.investigationId,
          repositoryId: f3.repoId,
          revisionId: f3.revId,
          indexId: f3.indexId,
          generationId: f3.genId,
          generation: 1,
          outboxEventId: f3.outboxEventId,
        },
      },
      prisma,
      logger,
      {
        deps: {
          localize: async (lookup, input, opts) => {
            const out = await (
              await import('../investigations/localization-engine.js')
            ).localizeInvestigationSymptoms(lookup, input, opts);
            await prisma.repositoryIndexGeneration.update({
              where: { id: f3.genId },
              data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
            });
            return out;
          },
        },
      },
    );
    expect(rollbackRes).toEqual({ status: 'failed', reason: 'GENERATION_NOT_AVAILABLE' });
    const rbInv = await prisma.investigation.findUniqueOrThrow({
      where: { id: f3.investigationId },
      include: { localizations: true },
    });
    expect(rbInv.status).toBe('FAILED');
    expect(rbInv.localizations).toHaveLength(0);
  });
});
