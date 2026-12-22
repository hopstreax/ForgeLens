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
import {
  processRepositoryInvestigation,
  renewInvestigationLease,
} from './repository-investigation.js';
import { buildInvestigationEvidence } from '../investigations/evidence-builder.js';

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

  it('enforces bounded shutdown requeues across attempts 1..3, blocks attempt 4, and enforces maxShutdownRequeues', async () => {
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

    const runShutdownAttempt = async (evtId: string) => {
      const ctrl = new AbortController();
      return processRepositoryInvestigation(
        { id: `shut-${evtId}`, data: { ...basePayload, outboxEventId: evtId } },
        prisma,
        logger,
        {
          shutdownSignal: ctrl.signal,
          deps: {
            localize: async () => {
              ctrl.abort();
              throw new Error('shutdown');
            },
          },
        },
      );
    };

    // Attempt 1 shutdown -> increments shutdownRequeueCount (0 -> 1), keeps attemptCount = 1, requeues
    const s1 = await runShutdownAttempt(f.outboxEventId);
    expect(s1).toEqual({ status: 'requeued', reason: 'INVESTIGATION_WORKER_SHUTDOWN' });
    const after1 = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    expect(after1.attemptCount).toBe(1);
    expect(after1.shutdownRequeueCount).toBe(1);
    expect(after1.status).toBe('QUEUED');
    const evt2 = after1.queuedOutboxEventId!;

    // Stale event evt1 rejected by dispatcher & processor (only evt2 is enqueued)
    const invAddSpy = vi.fn().mockResolvedValue({ id: 'dispatched' });
    await dispatchOutboxBatch(
      createPrismaOutboxStore(prisma),
      { ingestion: { add: vi.fn() }, investigation: { add: invAddSpy } },
      logger,
    );
    const dispatchedEvtIds = invAddSpy.mock.calls.map((c) => c[1].outboxEventId);
    expect(dispatchedEvtIds).toContain(evt2);
    expect(dispatchedEvtIds).not.toContain(f.outboxEventId);
    const staleClaim = await processRepositoryInvestigation(
      { id: 'stale', data: { ...basePayload, outboxEventId: f.outboxEventId } },
      prisma,
      logger,
    );
    expect(staleClaim).toEqual({ status: 'skipped', reason: 'stale_outbox_event' });

    // Attempt 2 shutdown -> increments shutdownRequeueCount (1 -> 2), attemptCount = 2, requeues
    const s2 = await runShutdownAttempt(evt2);
    expect(s2).toEqual({ status: 'requeued', reason: 'INVESTIGATION_WORKER_SHUTDOWN' });
    const after2 = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    expect(after2.attemptCount).toBe(2);
    expect(after2.shutdownRequeueCount).toBe(2);
    const evt3 = after2.queuedOutboxEventId!;

    // Attempt 3 shutdown -> attemptCount === 3, does NOT permit attempt 4; transitions to FAILED
    const s3 = await runShutdownAttempt(evt3);
    expect(s3).toEqual({ status: 'failed', reason: 'WORKER_SHUTDOWN_LIMIT_EXCEEDED' });
    const after3 = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
    });
    expect(after3.status).toBe('FAILED');
    expect(after3.attemptCount).toBe(3);
    expect(after3.shutdownRequeueCount).toBe(2);
    expect(after3.queuedOutboxEventId).toBeNull();
    expect(after3.errorCode).toBe('WORKER_SHUTDOWN_LIMIT_EXCEEDED');

    // No extra outbox event was created on terminal failure
    const outboxCount = await prisma.outboxEvent.count({
      where: { aggregateType: 'Investigation', aggregateId: f.investigationId },
    });
    expect(outboxCount).toBe(3);

    // Separate test: repeated shutdowns with maxExecutionAttempts=5 and maxShutdownRequeues=3
    const f2 = await seedInvestigationFixture('verifySignature');
    let nextEvt: string = f2.outboxEventId;
    for (let i = 1; i <= 3; i += 1) {
      const ctrl = new AbortController();
      const res = await processRepositoryInvestigation(
        {
          id: `rep-${i}`,
          data: {
            schemaVersion: INVESTIGATION_CONTRACT_VERSION,
            investigationId: f2.investigationId,
            repositoryId: f2.repoId,
            revisionId: f2.revId,
            indexId: f2.indexId,
            generationId: f2.genId,
            generation: 1,
            outboxEventId: nextEvt,
          },
        },
        prisma,
        logger,
        {
          shutdownSignal: ctrl.signal,
          config: { maxExecutionAttempts: 5, maxShutdownRequeues: 3 },
          deps: {
            localize: async () => {
              ctrl.abort();
              throw new Error('shutdown');
            },
          },
        },
      );
      expect(res).toEqual({ status: 'requeued', reason: 'INVESTIGATION_WORKER_SHUTDOWN' });
      const row = await prisma.investigation.findUniqueOrThrow({
        where: { id: f2.investigationId },
      });
      expect(row.shutdownRequeueCount).toBe(i);
      nextEvt = row.queuedOutboxEventId!;
    }

    const ctrl4 = new AbortController();
    const res4 = await processRepositoryInvestigation(
      {
        id: 'rep-4',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f2.investigationId,
          repositoryId: f2.repoId,
          revisionId: f2.revId,
          indexId: f2.indexId,
          generationId: f2.genId,
          generation: 1,
          outboxEventId: nextEvt,
        },
      },
      prisma,
      logger,
      {
        shutdownSignal: ctrl4.signal,
        config: { maxExecutionAttempts: 5, maxShutdownRequeues: 3 },
        deps: {
          localize: async () => {
            ctrl4.abort();
            throw new Error('shutdown');
          },
        },
      },
    );
    expect(res4).toEqual({ status: 'failed', reason: 'WORKER_SHUTDOWN_LIMIT_EXCEEDED' });
    const f2Final = await prisma.investigation.findUniqueOrThrow({
      where: { id: f2.investigationId },
    });
    expect(f2Final.status).toBe('FAILED');
    expect(f2Final.shutdownRequeueCount).toBe(3);
  });

  it('refuses claim when attemptCount >= maxExecutionAttempts, fails expired lease at max attempt, and serializes concurrent shutdown vs recovery', async () => {
    // 1. Claim guard at attemptCount = 3
    const f1 = await seedInvestigationFixture('verifySignature');
    await prisma.investigation.update({
      where: { id: f1.investigationId },
      data: { attemptCount: 3 },
    });
    const claimBlocked = await processRepositoryInvestigation(
      {
        id: 'blocked-4',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f1.investigationId,
          repositoryId: f1.repoId,
          revisionId: f1.revId,
          indexId: f1.indexId,
          generationId: f1.genId,
          generation: 1,
          outboxEventId: f1.outboxEventId,
        },
      },
      prisma,
      logger,
    );
    expect(claimBlocked).toEqual({ status: 'skipped', reason: 'max_attempts_reached' });
    const f1After = await prisma.investigation.findUniqueOrThrow({
      where: { id: f1.investigationId },
    });
    expect(f1After.attemptCount).toBe(3);
    expect(f1After.status).toBe('QUEUED');

    // 2. Lease recovery at attemptCount = 3 -> FAILED
    await prisma.investigation.update({
      where: { id: f1.investigationId },
      data: {
        status: 'RUNNING',
        queuedOutboxEventId: null,
        claimToken: 'exp-3',
        leaseExpiresAt: new Date(Date.now() - 10_000),
        startedAt: new Date(),
      },
    });
    const recFailed = await recoverExpiredInvestigations(prisma, logger);
    expect(recFailed.some((r) => r.id === f1.investigationId && r.outcome === 'FAILED')).toBe(true);
    const f1Failed = await prisma.investigation.findUniqueOrThrow({
      where: { id: f1.investigationId },
    });
    expect(f1Failed.status).toBe('FAILED');
    expect(f1Failed.errorCode).toBe('WORKER_LEASE_EXPIRED');

    // 3. Concurrent shutdown vs lease recovery cannot create duplicate outbox events
    const f2 = await seedInvestigationFixture('verifySignature');
    const shutCtrl = new AbortController();
    const res = await processRepositoryInvestigation(
      {
        id: 'conc-shut',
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
        shutdownSignal: shutCtrl.signal,
        deps: {
          localize: async () => {
            // Simulate lease expiry & recovery winning the race right before shutdown handler runs
            await prisma.investigation.update({
              where: { id: f2.investigationId },
              data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
            });
            await recoverExpiredInvestigations(prisma, logger);
            shutCtrl.abort();
            throw new Error('shutdown after recovery');
          },
        },
      },
    );
    expect(res).toEqual({ status: 'skipped', reason: 'lease_lost' });
    const f2OutboxCount = await prisma.outboxEvent.count({
      where: { aggregateType: 'Investigation', aggregateId: f2.investigationId },
    });
    // Initial evt + 1 recovery evt = 2 (no duplicate from losing shutdown handler)
    expect(f2OutboxCount).toBe(2);
  });

  it('persists full evidence graph atomically and matches builder summary, counts, digest, and FKs', async () => {
    const f = await seedInvestigationFixture('verifySignature');

    const res = await processRepositoryInvestigation(
      {
        id: 'ev-full-1',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f.investigationId,
          repositoryId: f.repoId,
          revisionId: f.revId,
          indexId: f.indexId,
          generationId: f.genId,
          generation: 1,
          outboxEventId: f.outboxEventId,
        },
      },
      prisma,
      logger,
    );

    expect(res.status).toBe('completed');
    expect(res.evidenceStatus).toBe('COMPLETE');
    expect(res.evidenceItemCount).toBeGreaterThan(0);

    const inv = await prisma.investigation.findUniqueOrThrow({
      where: { id: f.investigationId },
      include: {
        evidenceItems: true,
        evidenceEdges: true,
        evidenceProvenance: true,
      },
    });

    expect(inv.status).toBe('COMPLETED');
    expect(inv.evidenceStatus).toBe('COMPLETE');
    expect(inv.evidenceTruncated).toBe(false);
    expect(inv.evidenceExhaustedBudgetsJson).toEqual([]);
    expect(inv.evidenceBuildDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(inv.evidenceItems).toHaveLength(res.evidenceItemCount!);
    expect(inv.evidenceEdges).toHaveLength(res.evidenceEdgeCount!);
    expect(inv.evidenceProvenance).toHaveLength(res.evidenceProvenanceCount!);

    const itemIds = new Set(inv.evidenceItems.map((i) => i.id));
    for (const edge of inv.evidenceEdges) {
      expect(itemIds.has(edge.sourceItemId)).toBe(true);
      expect(itemIds.has(edge.targetItemId)).toBe(true);
    }
    const provKeys = new Set(inv.evidenceProvenance.map((p) => p.provenanceKey));
    expect(provKeys.size).toBe(inv.evidenceProvenance.length);
    for (const prov of inv.evidenceProvenance) {
      expect(itemIds.has(prov.evidenceItemId)).toBe(true);
      expect(prov.symptomId).toBe(f.symptomId);
    }
  });

  it('rolls back all evidence rows atomically if finalization fails after item insertion begins', async () => {
    const f = await seedInvestigationFixture('verifySignature');

    const res = await processRepositoryInvestigation(
      {
        id: 'ev-rollback-1',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f.investigationId,
          repositoryId: f.repoId,
          revisionId: f.revId,
          indexId: f.indexId,
          generationId: f.genId,
          generation: 1,
          outboxEventId: f.outboxEventId,
        },
      },
      prisma,
      logger,
      {
        deps: {
          onBeforeFinalizationCommit: async (tx) => {
            const countInsideTx = await tx.investigationEvidenceItem.count({
              where: { investigationId: f.investigationId },
            });
            expect(countInsideTx).toBeGreaterThan(0);
            throw new Error('simulated_mid_finalization_crash');
          },
        },
      },
    );

    expect(res).toEqual({ status: 'requeued', reason: 'INVESTIGATION_PROCESSING_ERROR' });

    const [itemCount, edgeCount, provCount, inv] = await Promise.all([
      prisma.investigationEvidenceItem.count({ where: { investigationId: f.investigationId } }),
      prisma.investigationEvidenceEdge.count({ where: { investigationId: f.investigationId } }),
      prisma.investigationEvidenceProvenance.count({
        where: { investigationId: f.investigationId },
      }),
      prisma.investigation.findUniqueOrThrow({ where: { id: f.investigationId } }),
    ]);

    expect(itemCount).toBe(0);
    expect(edgeCount).toBe(0);
    expect(provCount).toBe(0);
    expect(inv.status).toBe('QUEUED');
    expect(inv.evidenceStatus).toBeNull();
    expect(inv.evidenceBuildDigest).toBeNull();
  });

  it('rejects stale claim, expired lease, exact <= NOW() boundary, and PURGING generation before finalization', async () => {
    // 1. Stale claim before finalization
    const f1 = await seedInvestigationFixture('verifySignature');
    const staleRes = await processRepositoryInvestigation(
      {
        id: 'ev-stale-1',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f1.investigationId,
          repositoryId: f1.repoId,
          revisionId: f1.revId,
          indexId: f1.indexId,
          generationId: f1.genId,
          generation: 1,
          outboxEventId: f1.outboxEventId,
        },
      },
      prisma,
      logger,
      {
        deps: {
          buildEvidence: async (input, lookup, opts) => {
            const built = await buildInvestigationEvidence(input, lookup, opts);
            await prisma.investigation.update({
              where: { id: f1.investigationId },
              data: { claimToken: 'hijacked-claim-token' },
            });
            return built;
          },
        },
      },
    );
    expect(staleRes).toEqual({ status: 'skipped', reason: 'lease_lost' });
    expect(
      await prisma.investigationEvidenceItem.count({
        where: { investigationId: f1.investigationId },
      }),
    ).toBe(0);

    // 2. Expired lease (DB NOW()) before finalization without recovery having run
    const f2 = await seedInvestigationFixture('verifySignature');
    const expRes = await processRepositoryInvestigation(
      {
        id: 'ev-exp-1',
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
        deps: {
          buildEvidence: async (input, lookup, opts) => {
            const built = await buildInvestigationEvidence(input, lookup, opts);
            await prisma.$executeRaw`
              UPDATE investigations
              SET lease_expires_at = NOW() - INTERVAL '1 second'
              WHERE id = ${f2.investigationId}
            `;
            return built;
          },
        },
      },
    );
    expect(expRes).toEqual({ status: 'skipped', reason: 'lease_lost' });
    expect(
      await prisma.investigationEvidenceItem.count({
        where: { investigationId: f2.investigationId },
      }),
    ).toBe(0);

    // 3. Exact lease boundary: lease_expires_at <= NOW() cannot be renewed and IS recovered
    await prisma.$executeRaw`
      UPDATE investigations
      SET lease_expires_at = NOW()
      WHERE id = ${f2.investigationId}
    `;
    const currentF2 = await prisma.investigation.findUniqueOrThrow({
      where: { id: f2.investigationId },
      select: { claimToken: true },
    });
    const renewed = await renewInvestigationLease(prisma, {
      investigationId: f2.investigationId,
      claimToken: currentF2.claimToken!,
      leaseMs: 60_000,
    });
    expect(renewed).toBe(false);
    const recoveredF2 = await recoverExpiredInvestigations(prisma, logger);
    expect(recoveredF2.some((r) => r.id === f2.investigationId && r.outcome === 'QUEUED')).toBe(
      true,
    );

    // 4. Generation enters PURGING before finalization
    const f3 = await seedInvestigationFixture('verifySignature');
    const purgeRes = await processRepositoryInvestigation(
      {
        id: 'ev-purge-1',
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
          buildEvidence: async (input, lookup, opts) => {
            const built = await buildInvestigationEvidence(input, lookup, opts);
            await prisma.repositoryIndexGeneration.update({
              where: { id: f3.genId },
              data: { retentionStatus: 'PURGING', purgeStartedAt: new Date() },
            });
            return built;
          },
        },
      },
    );
    expect(purgeRes).toEqual({ status: 'failed', reason: 'GENERATION_NOT_AVAILABLE' });
    expect(
      await prisma.investigationEvidenceItem.count({
        where: { investigationId: f3.investigationId },
      }),
    ).toBe(0);
  });

  it('handles retry cleanup, shutdown/cancel during evidence build, provenance cap, and DB completion invariants', async () => {
    // 1. Shutdown during evidence build -> QUEUED, 0 evidence rows; then retry succeeds cleanly
    const f1 = await seedInvestigationFixture('verifySignature');
    const shutCtrl = new AbortController();
    const shutRes = await processRepositoryInvestigation(
      {
        id: 'ev-shut-1',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f1.investigationId,
          repositoryId: f1.repoId,
          revisionId: f1.revId,
          indexId: f1.indexId,
          generationId: f1.genId,
          generation: 1,
          outboxEventId: f1.outboxEventId,
        },
      },
      prisma,
      logger,
      {
        shutdownSignal: shutCtrl.signal,
        deps: {
          buildEvidence: async (input, lookup, opts) => {
            shutCtrl.abort();
            return buildInvestigationEvidence(input, lookup, opts);
          },
        },
      },
    );
    expect(shutRes).toEqual({ status: 'requeued', reason: 'INVESTIGATION_WORKER_SHUTDOWN' });
    expect(
      await prisma.investigationEvidenceItem.count({
        where: { investigationId: f1.investigationId },
      }),
    ).toBe(0);

    // Add a symbol edge so evidence construction attempts >= 2 provenance rows and hits cap=1
    await prisma.repositorySymbolEdge.create({
      data: {
        indexId: f1.indexId,
        generation: 1,
        edgeId: sha64(`edge-prov-cap-${f1.investigationId}`),
        edgeKind: 'CALLS',
        sourceFilePath: 'src/auth/verify.ts',
        sourceSymbolId: f1.exactSymId,
        targetFilePath: 'src/hot/pool.ts',
        targetSymbolId: sha64(`hot-${f1.repoId}-0`),
        rawName: 'commonHot',
        resolutionStatus: 'RESOLVED_INTERNAL',
        startLine: 12,
        startColumn: 3,
        endLine: 12,
        endColumn: 12,
        semanticSource: 'TS_COMPILER_API',
      },
    });

    const invAfterShut = await prisma.investigation.findUniqueOrThrow({
      where: { id: f1.investigationId },
    });
    const retryRes = await processRepositoryInvestigation(
      {
        id: 'ev-retry-2',
        data: {
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: f1.investigationId,
          repositoryId: f1.repoId,
          revisionId: f1.revId,
          indexId: f1.indexId,
          generationId: f1.genId,
          generation: 1,
          outboxEventId: invAfterShut.queuedOutboxEventId!,
        },
      },
      prisma,
      logger,
      {
        config: {
          evidenceBudgets: { maxEvidenceProvenance: 1 },
        },
      },
    );
    expect(retryRes.status).toBe('completed');
    expect(retryRes.evidenceStatus).toBe('PARTIAL');
    expect(retryRes.evidenceProvenanceCount).toBe(1);

    const invCompleted = await prisma.investigation.findUniqueOrThrow({
      where: { id: f1.investigationId },
    });
    expect(invCompleted.evidenceTruncated).toBe(true);
    expect(invCompleted.evidenceExhaustedBudgetsJson).toEqual(['MAX_EVIDENCE_PROVENANCE']);

    // 2. Explicit cancel during evidence build -> CANCELLED, 0 evidence rows
    const f2 = await seedInvestigationFixture('verifySignature');
    const cancelCtrl = new AbortController();
    const cancelRes = await processRepositoryInvestigation(
      {
        id: 'ev-cancel-1',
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
          buildEvidence: async (input, lookup, opts) => {
            cancelCtrl.abort();
            return buildInvestigationEvidence(input, lookup, opts);
          },
        },
      },
    );
    expect(cancelRes).toEqual({ status: 'cancelled', reason: 'INVESTIGATION_CANCELLED' });
    const invCancelled = await prisma.investigation.findUniqueOrThrow({
      where: { id: f2.investigationId },
    });
    expect(invCancelled.status).toBe('CANCELLED');
    expect(invCancelled.evidenceStatus).toBeNull();

    // 3. DB trigger rejects transition to COMPLETED without evidence_status / valid budget enum
    const f3 = await seedInvestigationFixture('verifySignature');
    await expect(
      prisma.$executeRaw`
        UPDATE investigations
        SET
          status = 'COMPLETED',
          queued_outbox_event_id = NULL,
          claim_token = NULL,
          lease_expires_at = NULL,
          completed_at = NOW(),
          localization_outcome = 'EXACT'
        WHERE id = ${f3.investigationId}
      `,
    ).rejects.toThrow();

    await expect(
      prisma.$executeRaw`
        UPDATE investigations
        SET
          status = 'COMPLETED',
          queued_outbox_event_id = NULL,
          claim_token = NULL,
          lease_expires_at = NULL,
          completed_at = NOW(),
          localization_outcome = 'EXACT',
          evidence_status = 'PARTIAL',
          evidence_truncated = true,
          evidence_exhausted_budgets_json = '["BOGUS_BUDGET"]'::jsonb,
          evidence_build_digest = ${'a'.repeat(64)}
        WHERE id = ${f3.investigationId}
      `,
    ).rejects.toThrow();
  });
});
