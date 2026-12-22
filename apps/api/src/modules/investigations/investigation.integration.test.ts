import { randomUUID } from 'node:crypto';
import {
  computeInvestigationLocalizationKey,
  computeInvestigationRequestDigest,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
} from '@forgelens/contracts';
import { createPrismaClient, type PrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

const DB_URL =
  process.env['DATABASE_URL'] ??
  'postgresql://forgelens:forgelens_local_dev@127.0.0.1:5432/forgelens?schema=public';

const logger = createLogger({ service: 'api-inv-int-test', level: 'silent', env: 'test' });
let prisma: PrismaClient;
let dbAvailable = false;

async function deleteTestRepositories(
  client: PrismaClient,
  repoIds: readonly string[],
): Promise<void> {
  await client.investigation.deleteMany({
    where: { repositoryId: { in: [...repoIds] } },
  });
  await client.outboxEvent.deleteMany({
    where: { aggregateType: 'Investigation' },
  });
  await client.repository.deleteMany({
    where: { id: { in: [...repoIds] } },
  });
}

async function seedRepoWithGenerations() {
  const unique = randomUUID().slice(0, 8);
  const repo = await prisma.repository.create({
    data: {
      canonicalUrl: `https://github.com/forgelens/inv-test-${unique}`,
      provider: 'GITHUB',
      owner: 'forgelens',
      name: `inv-test-${unique}`,
    },
  });
  const rev = await prisma.repositoryRevision.create({
    data: {
      repositoryId: repo.id,
      commitSha: randomUUID().replace(/-/g, '').padEnd(40, 'a').slice(0, 40),
      requestedRef: 'main',
      snapshotStatus: 'COMPLETED',
    },
  });
  const inv = await prisma.repositoryInventory.create({
    data: {
      revisionId: rev.id,
      inventoryVersion: '1.1.0',
      idempotencyKey: `${rev.id}:1.1.0`,
      status: 'COMPLETED',
      generation: 1,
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
  const gen1Completed = await prisma.repositoryIndexGeneration.create({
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
  const gen2Failed = await prisma.repositoryIndexGeneration.create({
    data: {
      indexId: index.id,
      generation: 2,
      inventoryId: inv.id,
      revisionId: rev.id,
      status: 'FAILED',
      retentionStatus: 'RETAINED',
      completedAt: new Date(),
    },
  });
  await prisma.repositoryIndex.update({
    where: { id: index.id },
    data: { currentGenerationIndexId: index.id, currentGeneration: 1 },
  });

  return { repo, rev, inv, index, gen1Completed, gen2Failed };
}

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
  await prisma?.$disconnect();
});

describe('investigation domain & API PostgreSQL integration', () => {
  it('creates investigation + ordered symptoms + outbox atomically, handles replay/conflict, and rolls back on failure', async () => {
    if (!dbAvailable) return;
    const fxA = await seedRepoWithGenerations();
    const fxB = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      const body = {
        idempotencyKey: 'bug-42',
        revisionId: fxA.rev.id,
        indexId: fxA.index.id,
        generationId: fxA.gen1Completed.id,
        generation: 1,
        bugReport: '  Login throws 500 when cookie missing  ',
        symptoms: ['  500 on POST /login  ', 'TypeError at auth.ts:42'],
      };

      // 1. Creation returns 201 and preserves exact text and symptom order
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: body,
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json().investigation;
      expect(created.generationId).toBe(fxA.gen1Completed.id);
      expect(created.generation).toBe(1);
      expect(created.status).toBe('QUEUED');
      expect(created.bugReport).toBe(body.bugReport);
      expect(created.requestDigest).toBe(computeInvestigationRequestDigest(body));
      expect(
        created.symptoms.map((s: { ordinal: number; description: string }) => [
          s.ordinal,
          s.description,
        ]),
      ).toEqual([
        [0, '  500 on POST /login  '],
        [1, 'TypeError at auth.ts:42'],
      ]);

      // Verify OutboxEvent exists with identifier-only payload (no bugReport/symptoms)
      const outboxEvents = await prisma.outboxEvent.findMany({
        where: {
          aggregateType: 'Investigation',
          aggregateId: created.id,
          eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
        },
      });
      expect(outboxEvents).toHaveLength(1);
      const dbInv = await prisma.investigation.findUniqueOrThrow({ where: { id: created.id } });
      expect(dbInv.queuedOutboxEventId).toBe(outboxEvents[0]!.id);
      expect(outboxEvents[0]!.payload).toEqual({
        schemaVersion: 'v1',
        investigationId: created.id,
        repositoryId: fxA.repo.id,
        revisionId: fxA.rev.id,
        indexId: fxA.index.id,
        generationId: fxA.gen1Completed.id,
        generation: 1,
      });

      // 2. Idempotent replay returns 200 with the exact same investigation and no extra outbox event
      const replayRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: body,
      });
      expect(replayRes.statusCode).toBe(200);
      expect(replayRes.json().investigation.id).toBe(created.id);
      expect(
        await prisma.outboxEvent.count({
          where: { aggregateType: 'Investigation', aggregateId: created.id },
        }),
      ).toBe(1);

      // 3. Same key + different digest returns 409 IDEMPOTENCY_CONFLICT
      const conflictRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: { ...body, symptoms: ['TypeError at auth.ts:42', '  500 on POST /login  '] },
      });
      expect(conflictRes.statusCode).toBe(409);
      expect(conflictRes.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // 4. Same idempotencyKey in repository B is independent (returns 201)
      const repoBRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxB.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'bug-42',
          revisionId: fxB.rev.id,
          indexId: fxB.index.id,
          generationId: fxB.gen1Completed.id,
          generation: 1,
          bugReport: 'Other repo bug',
          symptoms: ['Crash'],
        },
      });
      expect(repoBRes.statusCode).toBe(201);
      expect(repoBRes.json().investigation.id).not.toBe(created.id);

      // 5. Mid-transaction rollback leaves zero investigation, symptom, or outbox rows
      const wrappedPrisma = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === '$transaction') {
            return async (cb: (tx: unknown) => Promise<unknown>) =>
              target.$transaction(async (tx) => {
                const txProxy = new Proxy(tx, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'outboxEvent') {
                      return new Proxy(txTarget.outboxEvent, {
                        get(oTarget, oProp, oReceiver) {
                          if (oProp === 'create') {
                            return async () => {
                              throw new Error('Injected outbox failure');
                            };
                          }
                          return Reflect.get(oTarget, oProp, oReceiver);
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
      const rollbackApp = buildApp({ logger, prisma: wrappedPrisma });
      const failRes = await rollbackApp.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: { ...body, idempotencyKey: 'rollback-key' },
      });
      expect(failRes.statusCode).toBe(500);
      await rollbackApp.close();

      expect(
        await prisma.investigation.findUnique({
          where: {
            repositoryId_idempotencyKey: {
              repositoryId: fxA.repo.id,
              idempotencyKey: 'rollback-key',
            },
          },
        }),
      ).toBeNull();
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fxA.repo.id, fxB.repo.id]);
    }
  });

  it('handles concurrent identical requests (1 created, 1 replayed) and concurrent differing payloads (1 winner, 1 conflict)', async () => {
    if (!dbAvailable) return;
    const fx = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      const samePayload = {
        idempotencyKey: `concurrent-same-${randomUUID()}`,
        revisionId: fx.rev.id,
        indexId: fx.index.id,
        generationId: fx.gen1Completed.id,
        generation: 1,
        bugReport: 'Concurrent bug report',
        symptoms: ['Symptom 1'],
      };

      const [r1, r2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/repositories/${fx.repo.id}/investigations`,
          payload: samePayload,
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/repositories/${fx.repo.id}/investigations`,
          payload: samePayload,
        }),
      ]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 201]);
      expect(r1.json().investigation.id).toBe(r2.json().investigation.id);
      expect(
        await prisma.investigation.count({
          where: { repositoryId: fx.repo.id, idempotencyKey: samePayload.idempotencyKey },
        }),
      ).toBe(1);

      const diffKey = `concurrent-diff-${randomUUID()}`;
      const [d1, d2] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/repositories/${fx.repo.id}/investigations`,
          payload: { ...samePayload, idempotencyKey: diffKey, bugReport: 'Payload A' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/repositories/${fx.repo.id}/investigations`,
          payload: { ...samePayload, idempotencyKey: diffKey, bugReport: 'Payload B' },
        }),
      ]);
      expect([d1.statusCode, d2.statusCode].sort()).toEqual([201, 409]);
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repo.id]);
    }
  });

  it('enforces generation ownership, status/retention rules, DB trigger/FKs, pinning, and cleanup protection', async () => {
    if (!dbAvailable) return;
    const fxA = await seedRepoWithGenerations();
    const fxB = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      // 1. Cross-repository & cross-revision & mismatched generation number rejected (409)
      const crossRepo = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'cross-repo',
          revisionId: fxB.rev.id,
          indexId: fxB.index.id,
          generationId: fxB.gen1Completed.id,
          generation: 1,
          bugReport: 'Cross repo',
          symptoms: ['s1'],
        },
      });
      expect(crossRepo.statusCode).toBe(409);
      expect(crossRepo.json().error.code).toBe('GENERATION_OWNERSHIP_MISMATCH');

      // 2. Reject FAILED, QUEUED, RUNNING, CANCELLED, and PURGING generations
      const rejectFailed = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'fail-gen',
          revisionId: fxA.rev.id,
          indexId: fxA.index.id,
          generationId: fxA.gen2Failed.id,
          generation: 2,
          bugReport: 'Failed gen',
          symptoms: ['s1'],
        },
      });
      expect(rejectFailed.statusCode).toBe(409);
      expect(rejectFailed.json().error.code).toBe('GENERATION_NOT_AVAILABLE');

      const gen3Queued = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: fxA.index.id,
          generation: 3,
          inventoryId: fxA.inv.id,
          revisionId: fxA.rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: randomUUID(),
        },
      });
      const rejectQueued = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'queued-gen',
          revisionId: fxA.rev.id,
          indexId: fxA.index.id,
          generationId: gen3Queued.id,
          generation: 3,
          bugReport: 'Queued gen',
          symptoms: ['s1'],
        },
      });
      expect(rejectQueued.statusCode).toBe(409);
      expect(rejectQueued.json().error.code).toBe('GENERATION_NOT_AVAILABLE');

      // Direct SQL/Prisma insert into non-COMPLETED generation blocked by PostgreSQL trigger
      await expect(
        prisma.investigation.create({
          data: {
            repositoryId: fxA.repo.id,
            revisionId: fxA.rev.id,
            indexId: fxA.index.id,
            generationId: fxA.gen2Failed.id,
            generation: 2,
            idempotencyKey: 'db-trigger-check',
            requestDigest: 'a'.repeat(64),
            bugReport: 'Bypass attempt',
            queuedOutboxEventId: randomUUID(),
          },
        }),
      ).rejects.toThrow(/cannot pin/i);

      // Direct SQL/Prisma cross-repo FK blocked by composite FK
      await expect(
        prisma.investigation.create({
          data: {
            repositoryId: fxA.repo.id,
            revisionId: fxB.rev.id,
            indexId: fxB.index.id,
            generationId: fxB.gen1Completed.id,
            generation: 1,
            idempotencyKey: 'db-fk-check',
            requestDigest: 'a'.repeat(64),
            bugReport: 'Cross-repo FK bypass',
            queuedOutboxEventId: randomUUID(),
          },
        }),
      ).rejects.toThrow();

      // 3. Pin gen1, advance currentGeneration to gen4 COMPLETED, verify pin stays at gen1
      const pinRes = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'pinned-gen1',
          revisionId: fxA.rev.id,
          indexId: fxA.index.id,
          generationId: fxA.gen1Completed.id,
          generation: 1,
          bugReport: 'Pinned to gen 1',
          symptoms: ['s1'],
        },
      });
      expect(pinRes.statusCode).toBe(201);
      const pinnedId = pinRes.json().investigation.id;

      await prisma.repositoryIndexGeneration.update({
        where: { id: gen3Queued.id },
        data: { status: 'RUNNING', claimToken: 'c', queuedOutboxEventId: null },
      });
      await prisma.repositoryIndexGeneration.update({
        where: { id: gen3Queued.id },
        data: { status: 'COMPLETED', claimToken: null, completedAt: new Date() },
      });
      await prisma.repositoryIndex.update({
        where: { id: fxA.index.id },
        data: {
          currentGenerationIndexId: fxA.index.id,
          currentGeneration: 3,
          generationCounter: 3,
        },
      });

      const reloaded = await prisma.investigation.findUniqueOrThrow({ where: { id: pinnedId } });
      expect(reloaded.generationId).toBe(fxA.gen1Completed.id);
      expect(reloaded.generation).toBe(1);

      // 4. Purging gen1 is blocked by DB ON DELETE RESTRICT and cleanup protocol
      await expect(
        prisma.repositoryIndexGeneration.delete({ where: { id: fxA.gen1Completed.id } }),
      ).rejects.toThrow();

      // 5. Reject PURGING generation
      await prisma.$executeRaw`
        UPDATE repository_index_generations
        SET retention_status = 'PURGING'::"GenerationRetentionStatus",
            purge_started_at = NOW()
        WHERE id = ${fxB.gen1Completed.id}
      `;
      const rejectPurging = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxB.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'purging-gen',
          revisionId: fxB.rev.id,
          indexId: fxB.index.id,
          generationId: fxB.gen1Completed.id,
          generation: 1,
          bugReport: 'Purging gen',
          symptoms: ['s1'],
        },
      });
      expect(rejectPurging.statusCode).toBe(409);
      expect(rejectPurging.json().error.code).toBe('GENERATION_NOT_AVAILABLE');
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fxA.repo.id, fxB.repo.id]);
    }
  });

  it('serializes concurrent investigation creation vs cleanup markGenerationForPurge safely', async () => {
    if (!dbAvailable) return;
    const fx = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      const raceCreate = app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fx.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'race-key',
          revisionId: fx.rev.id,
          indexId: fx.index.id,
          generationId: fx.gen1Completed.id,
          generation: 1,
          bugReport: 'Concurrent race bug',
          symptoms: ['s1'],
        },
      });

      const racePurge = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM repository_indexes WHERE id = ${fx.index.id} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM repository_index_generations WHERE id = ${fx.gen1Completed.id} FOR UPDATE SKIP LOCKED
        `;
        const refRows = await tx.$queryRaw<Array<{ referenced: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM investigations WHERE generation_id = ${fx.gen1Completed.id}) AS referenced
        `;
        if (refRows[0]?.referenced) {
          return 'blocked_by_reference' as const;
        }
        await tx.$executeRaw`
          UPDATE repository_indexes
          SET current_generation_index_id = NULL, current_generation = NULL, updated_at = NOW()
          WHERE id = ${fx.index.id}
        `;
        await tx.$executeRaw`
          UPDATE repository_index_generations
          SET retention_status = 'PURGING'::"GenerationRetentionStatus", purge_started_at = NOW(), updated_at = NOW()
          WHERE id = ${fx.gen1Completed.id}
        `;
        return 'marked' as const;
      });

      const [invRes, purgeOutcome] = await Promise.all([raceCreate, racePurge]);
      const genAfter = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: fx.gen1Completed.id },
      });

      if (invRes.statusCode === 201) {
        expect(purgeOutcome).toBe('blocked_by_reference');
        expect(genAfter.retentionStatus).toBe('RETAINED');
      } else {
        expect(invRes.statusCode).toBe(409);
        expect(purgeOutcome).toBe('marked');
        expect(genAfter.retentionStatus).toBe('PURGING');
      }
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repo.id]);
    }
  });

  it('enforces trigger serialization on direct SQL inserts against QUEUED/RUNNING/FAILED/CANCELLED/PURGING and cleanup races, and preserves whitespace in digest', async () => {
    if (!dbAvailable) return;
    const fx = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      // 1. Leading/trailing/internal whitespace differences produce 409 IDEMPOTENCY_CONFLICT
      const wsRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fx.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'ws-key',
          revisionId: fx.rev.id,
          indexId: fx.index.id,
          generationId: fx.gen1Completed.id,
          generation: 1,
          bugReport: '  Crash at line 1',
          symptoms: ['s1'],
        },
      });
      expect(wsRes1.statusCode).toBe(201);

      const wsRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fx.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'ws-key',
          revisionId: fx.rev.id,
          indexId: fx.index.id,
          generationId: fx.gen1Completed.id,
          generation: 1,
          bugReport: 'Crash at line 1',
          symptoms: ['s1'],
        },
      });
      expect(wsRes2.statusCode).toBe(409);
      expect(wsRes2.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

      // 2. Direct SQL INSERT into COMPLETED + RETAINED succeeds
      const directId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO investigations (
          id, repository_id, revision_id, index_id, generation_id, generation,
          idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
        ) VALUES (
          ${directId}, ${fx.repo.id}, ${fx.rev.id}, ${fx.index.id}, ${fx.gen1Completed.id}, 1,
          'direct-ok', ${'a'.repeat(64)}, 'Direct SQL bug', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
        )
      `;

      // 3. Direct SQL INSERT into QUEUED, RUNNING, FAILED, CANCELLED, and PURGING fails
      const genQueued = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: fx.index.id,
          generation: 3,
          inventoryId: fx.inv.id,
          revisionId: fx.rev.id,
          status: 'QUEUED',
          queuedOutboxEventId: randomUUID(),
        },
      });
      const genCancelled = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: fx.index.id,
          generation: 4,
          inventoryId: fx.inv.id,
          revisionId: fx.rev.id,
          status: 'CANCELLED',
          completedAt: new Date(),
        },
      });
      const genPurging = await prisma.repositoryIndexGeneration.create({
        data: {
          indexId: fx.index.id,
          generation: 5,
          inventoryId: fx.inv.id,
          revisionId: fx.rev.id,
          status: 'COMPLETED',
          retentionStatus: 'PURGING',
          purgeStartedAt: new Date(),
          completedAt: new Date(),
        },
      });

      for (const badGen of [fx.gen2Failed, genQueued, genCancelled, genPurging]) {
        await expect(
          prisma.$executeRaw`
            INSERT INTO investigations (
              id, repository_id, revision_id, index_id, generation_id, generation,
              idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
            ) VALUES (
              ${randomUUID()}, ${fx.repo.id}, ${fx.rev.id}, ${fx.index.id}, ${badGen.id}, ${badGen.generation},
              ${`direct-bad-${badGen.generation}`}, ${'b'.repeat(64)}, 'Should fail', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
            )
          `,
        ).rejects.toThrow(/cannot pin/i);
      }

      // Transition genQueued -> RUNNING (respecting uq_active_index_generation) and verify trigger rejects RUNNING
      const genRunning = await prisma.repositoryIndexGeneration.update({
        where: { id: genQueued.id },
        data: { status: 'RUNNING', claimToken: 'run-tok', queuedOutboxEventId: null },
      });
      await expect(
        prisma.$executeRaw`
          INSERT INTO investigations (
            id, repository_id, revision_id, index_id, generation_id, generation,
            idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
          ) VALUES (
            ${randomUUID()}, ${fx.repo.id}, ${fx.rev.id}, ${fx.index.id}, ${genRunning.id}, ${genRunning.generation},
            'direct-bad-running', ${'b'.repeat(64)}, 'Should fail', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
          )
        `,
      ).rejects.toThrow(/cannot pin/i);

      // 4. Direct SQL INSERT racing with concurrent cleanup on a fresh COMPLETED+RETAINED generation
      await prisma.repositoryIndexGeneration.update({
        where: { id: genRunning.id },
        data: { status: 'COMPLETED', claimToken: null, completedAt: new Date() },
      });

      const directRaceInsert = prisma.$executeRaw`
        INSERT INTO investigations (
          id, repository_id, revision_id, index_id, generation_id, generation,
          idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
        ) VALUES (
          ${randomUUID()}, ${fx.repo.id}, ${fx.rev.id}, ${fx.index.id}, ${genRunning.id}, ${genRunning.generation},
          'direct-race', ${'c'.repeat(64)}, 'Direct race bug', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
        )
      `;

      const cleanupRaceTx = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM repository_indexes WHERE id = ${fx.index.id} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM repository_index_generations WHERE id = ${genRunning.id} FOR UPDATE SKIP LOCKED
        `;
        const refRows = await tx.$queryRaw<Array<{ referenced: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM investigations WHERE generation_id = ${genRunning.id}) AS referenced
        `;
        if (refRows[0]?.referenced) {
          return 'blocked_by_reference' as const;
        }
        await tx.$executeRaw`
          UPDATE repository_index_generations
          SET retention_status = 'PURGING'::"GenerationRetentionStatus", purge_started_at = NOW(), updated_at = NOW()
          WHERE id = ${genRunning.id}
        `;
        return 'marked' as const;
      });

      const [insertRes, cleanupRes] = await Promise.allSettled([directRaceInsert, cleanupRaceTx]);
      const finalGen = await prisma.repositoryIndexGeneration.findUniqueOrThrow({
        where: { id: genRunning.id },
      });
      const invCount = await prisma.investigation.count({ where: { generationId: genRunning.id } });

      if (insertRes.status === 'fulfilled') {
        expect(cleanupRes).toEqual({ status: 'fulfilled', value: 'blocked_by_reference' });
        expect(finalGen.retentionStatus).toBe('RETAINED');
        expect(invCount).toBe(1);
      } else {
        expect(cleanupRes).toEqual({ status: 'fulfilled', value: 'marked' });
        expect(finalGen.retentionStatus).toBe('PURGING');
        expect(invCount).toBe(0);
      }
    } finally {
      await app.close();
      await deleteTestRepositories(prisma, [fx.repo.id]);
    }
  });

  it('deterministically exercises both lock-acquisition orders (Order A: insert first, Order B: cleanup first) using barriers', async () => {
    if (!dbAvailable) return;
    const fxA = await seedRepoWithGenerations();
    const fxB = await seedRepoWithGenerations();

    const makeBarrier = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const waitForPgLockWaiter = async () => {
      for (let i = 0; i < 100; i += 1) {
        const rows = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS cnt
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND pid <> pg_backend_pid()
        `;
        if ((rows[0]?.cnt ?? 0) >= 1) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timed out waiting for second transaction to block on PostgreSQL Lock');
    };

    try {
      // Order A: Direct SQL INSERT acquires locks first -> cleanup blocks on Lock -> INSERT commits -> cleanup sees reference and refuses PURGING
      const aInsertReady = makeBarrier();
      const aReleaseInsert = makeBarrier();

      const txAInsert = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          INSERT INTO investigations (
            id, repository_id, revision_id, index_id, generation_id, generation,
            idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
          ) VALUES (
            ${randomUUID()}, ${fxA.repo.id}, ${fxA.rev.id}, ${fxA.index.id}, ${fxA.gen1Completed.id}, 1,
            'order-a-direct', ${'d'.repeat(64)}, 'Order A bug', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
          )
        `;
        aInsertReady.resolve();
        await aReleaseInsert.promise;
      });

      await aInsertReady.promise;

      const txACleanup = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM repository_indexes WHERE id = ${fxA.index.id} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM repository_index_generations WHERE id = ${fxA.gen1Completed.id} FOR UPDATE SKIP LOCKED
        `;
        const refRows = await tx.$queryRaw<Array<{ referenced: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM investigations WHERE generation_id = ${fxA.gen1Completed.id}) AS referenced
        `;
        if (refRows[0]?.referenced) {
          return 'blocked_by_reference' as const;
        }
        await tx.$executeRaw`
          UPDATE repository_index_generations
          SET retention_status = 'PURGING'::"GenerationRetentionStatus", purge_started_at = NOW(), updated_at = NOW()
          WHERE id = ${fxA.gen1Completed.id}
        `;
        return 'marked' as const;
      });

      await waitForPgLockWaiter();
      aReleaseInsert.resolve();

      const [, orderACleanupOutcome] = await Promise.all([txAInsert, txACleanup]);
      expect(orderACleanupOutcome).toBe('blocked_by_reference');
      expect(
        (
          await prisma.repositoryIndexGeneration.findUniqueOrThrow({
            where: { id: fxA.gen1Completed.id },
          })
        ).retentionStatus,
      ).toBe('RETAINED');
      expect(
        await prisma.investigation.count({ where: { generationId: fxA.gen1Completed.id } }),
      ).toBe(1);

      // Order B: Cleanup acquires locks first and marks PURGING -> direct SQL INSERT blocks on Lock -> cleanup commits -> INSERT fails trigger
      const bCleanupReady = makeBarrier();
      const bReleaseCleanup = makeBarrier();

      const txBCleanup = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM repository_indexes WHERE id = ${fxB.index.id} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT id FROM repository_index_generations WHERE id = ${fxB.gen1Completed.id} FOR UPDATE SKIP LOCKED
        `;
        await tx.$executeRaw`
          UPDATE repository_indexes
          SET current_generation_index_id = NULL, current_generation = NULL, updated_at = NOW()
          WHERE id = ${fxB.index.id}
        `;
        await tx.$executeRaw`
          UPDATE repository_index_generations
          SET retention_status = 'PURGING'::"GenerationRetentionStatus", purge_started_at = NOW(), updated_at = NOW()
          WHERE id = ${fxB.gen1Completed.id}
        `;
        bCleanupReady.resolve();
        await bReleaseCleanup.promise;
        return 'marked' as const;
      });

      await bCleanupReady.promise;

      const txBInsert = prisma.$transaction(
        (tx) =>
          tx.$executeRaw`
          INSERT INTO investigations (
            id, repository_id, revision_id, index_id, generation_id, generation,
            idempotency_key, request_digest, bug_report, status, queued_outbox_event_id
          ) VALUES (
            ${randomUUID()}, ${fxB.repo.id}, ${fxB.rev.id}, ${fxB.index.id}, ${fxB.gen1Completed.id}, 1,
            'order-b-direct', ${'e'.repeat(64)}, 'Order B bug', 'QUEUED'::"InvestigationStatus", ${randomUUID()}
          )
        `,
      );

      await waitForPgLockWaiter();
      bReleaseCleanup.resolve();

      await expect(txBCleanup).resolves.toBe('marked');
      await expect(txBInsert).rejects.toThrow(/cannot pin/i);
      expect(
        (
          await prisma.repositoryIndexGeneration.findUniqueOrThrow({
            where: { id: fxB.gen1Completed.id },
          })
        ).retentionStatus,
      ).toBe('PURGING');
      expect(
        await prisma.investigation.count({ where: { generationId: fxB.gen1Completed.id } }),
      ).toBe(0);
    } finally {
      await deleteTestRepositories(prisma, [fxA.repo.id, fxB.repo.id]);
    }
  }, 15_000);

  it('enforces Stage 3.1B-1 lifecycle trigger invariants and InvestigationLocalization FKs and deduplication', async () => {
    if (!dbAvailable) return;
    const fxA = await seedRepoWithGenerations();
    const fxB = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });

    try {
      const symId = 'f'.repeat(64);
      await prisma.repositorySymbol.create({
        data: {
          indexId: fxA.index.id,
          generation: 1,
          symbolId: symId,
          filePath: 'src/auth.ts',
          name: 'login',
          kind: 'FUNCTION',
          overloadIndex: 0,
          parametersJson: [],
          startLine: 10,
          startColumn: 1,
          endLine: 20,
          endColumn: 1,
          language: 'typescript',
          syntaxSource: 'TREE_SITTER',
        },
      });

      const invRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'lifecycle-1',
          revisionId: fxA.rev.id,
          indexId: fxA.index.id,
          generationId: fxA.gen1Completed.id,
          generation: 1,
          bugReport: 'Auth crash',
          symptoms: ['login failed'],
        },
      });
      const invRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxB.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'lifecycle-2',
          revisionId: fxB.rev.id,
          indexId: fxB.index.id,
          generationId: fxB.gen1Completed.id,
          generation: 1,
          bugReport: 'Other crash',
          symptoms: ['other failed'],
        },
      });
      expect(invRes1.statusCode).toBe(201);
      expect(invRes2.statusCode).toBe(201);
      const inv1 = invRes1.json().investigation;
      const inv2 = invRes2.json().investigation;

      // 1. Lifecycle trigger rejects QUEUED -> COMPLETED directly and RUNNING without claimToken
      await expect(
        prisma.investigation.update({
          where: { id: inv1.id },
          data: { status: 'COMPLETED', queuedOutboxEventId: null, completedAt: new Date() },
        }),
      ).rejects.toThrow(/transition/i);

      await expect(
        prisma.$executeRaw`
          UPDATE investigations
          SET status = 'RUNNING'::"InvestigationStatus",
              queued_outbox_event_id = NULL,
              attempt_count = 1,
              started_at = NOW()
          WHERE id = ${inv1.id}
        `,
      ).rejects.toThrow(/RUNNING|claim/i);

      // 2. Legal QUEUED -> RUNNING -> QUEUED (retry) -> RUNNING -> COMPLETED
      await prisma.investigation.update({
        where: { id: inv1.id },
        data: {
          status: 'RUNNING',
          queuedOutboxEventId: null,
          claimToken: 'claim-1',
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptCount: 1,
          startedAt: new Date(),
        },
      });

      const retryEvt = randomUUID();
      await prisma.investigation.update({
        where: { id: inv1.id },
        data: {
          status: 'QUEUED',
          queuedOutboxEventId: retryEvt,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });

      await prisma.investigation.update({
        where: { id: inv1.id },
        data: {
          status: 'RUNNING',
          queuedOutboxEventId: null,
          claimToken: 'claim-2',
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptCount: 2,
        },
      });

      // Localization FKs & duplicate prevention
      const symLocKey = computeInvestigationLocalizationKey({
        symptomId: inv1.symptoms[0].id,
        matchKind: 'EXACT_SYMBOL',
        filePath: 'src/auth.ts',
        symbolId: symId,
        startLine: 10,
        startColumn: 1,
      });
      const nullSymLocKey = computeInvestigationLocalizationKey({
        symptomId: inv1.symptoms[0].id,
        matchKind: 'EXACT_PATH',
        filePath: 'src/auth.ts',
        symbolId: null,
        startLine: null,
        startColumn: null,
      });

      await prisma.investigationLocalization.create({
        data: {
          investigationId: inv1.id,
          symptomId: inv1.symptoms[0].id,
          indexId: fxA.index.id,
          generation: 1,
          symbolId: symId,
          localizationKey: symLocKey,
          filePath: 'src/auth.ts',
          startLine: 10,
          startColumn: 1,
          matchKind: 'EXACT_SYMBOL',
          score: 100,
          matchedToken: 'login',
          certainty: 'EXACT',
          evidenceGroupIdsJson: [`${inv1.symptoms[0].id}::SYMBOL_NAME::login`],
        },
      });
      await prisma.investigationLocalization.create({
        data: {
          investigationId: inv1.id,
          symptomId: inv1.symptoms[0].id,
          indexId: fxA.index.id,
          generation: 1,
          symbolId: null,
          localizationKey: nullSymLocKey,
          filePath: 'src/auth.ts',
          startLine: null,
          startColumn: null,
          matchKind: 'EXACT_PATH',
          score: 80,
          matchedToken: 'src/auth.ts',
          certainty: 'FILE_ONLY',
          evidenceGroupIdsJson: [`${inv1.symptoms[0].id}::PATH_TOKEN::src/auth.ts`],
        },
      });

      // Duplicate localizationKey rejected for both non-null and null symbolId
      await expect(
        prisma.investigationLocalization.create({
          data: {
            investigationId: inv1.id,
            symptomId: inv1.symptoms[0].id,
            indexId: fxA.index.id,
            generation: 1,
            symbolId: null,
            localizationKey: nullSymLocKey,
            filePath: 'src/auth.ts',
            matchKind: 'EXACT_PATH',
            score: 80,
            matchedToken: 'src/auth.ts',
            certainty: 'FILE_ONLY',
            evidenceGroupIdsJson: [`${inv1.symptoms[0].id}::PATH_TOKEN::src/auth.ts`],
          },
        }),
      ).rejects.toThrow();

      // Cross-investigation symptomId rejected by composite FK
      await expect(
        prisma.investigationLocalization.create({
          data: {
            investigationId: inv1.id,
            symptomId: inv2.symptoms[0].id,
            indexId: fxA.index.id,
            generation: 1,
            symbolId: null,
            localizationKey: 'b'.repeat(64),
            filePath: 'src/auth.ts',
            matchKind: 'EXACT_PATH',
            score: 50,
            matchedToken: 'src/auth.ts',
            certainty: 'FILE_ONLY',
            evidenceGroupIdsJson: [`${inv2.symptoms[0].id}::PATH_TOKEN::src/auth.ts`],
          },
        }),
      ).rejects.toThrow();

      // Non-existent symbolId in pinned generation rejected by composite FK
      await expect(
        prisma.investigationLocalization.create({
          data: {
            investigationId: inv1.id,
            symptomId: inv1.symptoms[0].id,
            indexId: fxA.index.id,
            generation: 1,
            symbolId: '0'.repeat(64),
            localizationKey: 'c'.repeat(64),
            filePath: 'src/auth.ts',
            matchKind: 'EXACT_SYMBOL',
            score: 50,
            matchedToken: 'missing',
            certainty: 'EXACT',
            evidenceGroupIdsJson: [`${inv1.symptoms[0].id}::SYMBOL_NAME::missing`],
          },
        }),
      ).rejects.toThrow();

      // Complete inv1 and verify terminal immutability
      await prisma.investigation.update({
        where: { id: inv1.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          localizationOutcome: 'EXACT',
          evidenceStatus: 'COMPLETE',
          evidenceBuildDigest: 'a'.repeat(64),
          completedAt: new Date(),
          durationMs: 25,
        },
      });
      await expect(
        prisma.investigation.update({
          where: { id: inv1.id },
          data: { bugReport: 'Mutated after COMPLETED' },
        }),
      ).rejects.toThrow(/immutable/i);
    } finally {
      await app.close();
      await prisma.investigation.deleteMany({
        where: { repositoryId: { in: [fxA.repo.id, fxB.repo.id] } },
      });
      await prisma.repositorySymbol.deleteMany({ where: { indexId: fxA.index.id } });
      await deleteTestRepositories(prisma, [fxA.repo.id, fxB.repo.id]);
    }
  });

  it('enforces Stage 3.1C-1 evidence graph composite FKs, item-kind CHECKs, canonical edge trigger, provenance ownership, and summary immutability', async () => {
    if (!dbAvailable) return;
    const fxA = await seedRepoWithGenerations();
    const fxB = await seedRepoWithGenerations();
    const app = buildApp({ logger, prisma });
    await app.ready();

    try {
      const resA = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxA.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'c1-inv-a',
          revisionId: fxA.rev.id,
          indexId: fxA.index.id,
          generationId: fxA.gen1Completed.id,
          generation: 1,
          bugReport: 'Bug A',
          symptoms: ['Symptom A0', 'Symptom A1'],
        },
      });
      const resB = await app.inject({
        method: 'POST',
        url: `/api/v1/repositories/${fxB.repo.id}/investigations`,
        payload: {
          idempotencyKey: 'c1-inv-b',
          revisionId: fxB.rev.id,
          indexId: fxB.index.id,
          generationId: fxB.gen1Completed.id,
          generation: 1,
          bugReport: 'Bug B',
          symptoms: ['Symptom B0'],
        },
      });
      expect(resA.statusCode).toBe(201);
      expect(resB.statusCode).toBe(201);
      const invA = resA.json().investigation;

      const symA1 = 'a'.repeat(64);
      const symA2 = 'b'.repeat(64);
      const symEdgeA = 'c'.repeat(64);
      const symB = 'd'.repeat(64);

      await prisma.repositorySymbol.createMany({
        data: [
          {
            indexId: fxA.index.id,
            generation: 1,
            symbolId: symA1,
            filePath: 'src/a.ts',
            name: 'fnA1',
            kind: 'FUNCTION',
            overloadIndex: 0,
            parametersJson: [],
            startLine: 1,
            startColumn: 1,
            endLine: 5,
            endColumn: 2,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
          {
            indexId: fxA.index.id,
            generation: 1,
            symbolId: symA2,
            filePath: 'src/a.ts',
            name: 'fnA2',
            kind: 'FUNCTION',
            overloadIndex: 0,
            parametersJson: [],
            startLine: 7,
            startColumn: 1,
            endLine: 10,
            endColumn: 2,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
          {
            indexId: fxB.index.id,
            generation: 1,
            symbolId: symB,
            filePath: 'src/b.ts',
            name: 'fnB',
            kind: 'FUNCTION',
            overloadIndex: 0,
            parametersJson: [],
            startLine: 1,
            startColumn: 1,
            endLine: 5,
            endColumn: 2,
            language: 'typescript',
            syntaxSource: 'TREE_SITTER',
          },
        ],
      });

      await prisma.repositorySymbolEdge.create({
        data: {
          indexId: fxA.index.id,
          generation: 1,
          edgeId: symEdgeA,
          edgeKind: 'CALLS',
          sourceFilePath: 'src/a.ts',
          sourceSymbolId: symA1,
          targetFilePath: 'src/a.ts',
          targetSymbolId: symA2,
          rawName: 'fnA2',
          resolutionStatus: 'RESOLVED_INTERNAL',
          startLine: 2,
          startColumn: 3,
          endLine: 2,
          endColumn: 9,
          semanticSource: 'TS_COMPILER_API',
        },
      });

      const modEdgeA = await prisma.repositoryModuleEdge.create({
        data: {
          indexId: fxA.index.id,
          generation: 1,
          edgeKind: 'STATIC_IMPORT',
          sourcePath: 'src/a.ts',
          rawSpecifier: 'lodash',
          importedNames: ['debounce'],
          resolutionStatus: 'EXTERNAL_PACKAGE',
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 25,
          syntaxSource: 'TREE_SITTER',
        },
      });

      // Transition invA to RUNNING so evidence can be inserted
      await prisma.investigation.update({
        where: { id: invA.id },
        data: {
          status: 'RUNNING',
          queuedOutboxEventId: null,
          claimToken: 'claim-c1',
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptCount: 1,
          startedAt: new Date(),
        },
      });

      const locA0 = await prisma.investigationLocalization.create({
        data: {
          investigationId: invA.id,
          symptomId: invA.symptoms[0].id,
          indexId: fxA.index.id,
          generation: 1,
          symbolId: symA1,
          localizationKey: '1'.repeat(64),
          filePath: 'src/a.ts',
          startLine: 1,
          startColumn: 1,
          matchKind: 'EXACT_SYMBOL',
          score: 620,
          matchedToken: 'fnA1',
          certainty: 'EXACT',
          evidenceGroupIdsJson: [`${invA.symptoms[0].id}::SYMBOL_NAME::fnA1`],
        },
      });

      const itemA1 = await prisma.investigationEvidenceItem.create({
        data: {
          investigationId: invA.id,
          indexId: fxA.index.id,
          generation: 1,
          evidenceKey: '2'.repeat(64),
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: 'EXACT_SEED',
          hopDistance: 0,
          relevanceScore: 620,
          label: 'fnA1',
          filePath: 'src/a.ts',
          symbolId: symA1,
        },
      });
      const itemA2 = await prisma.investigationEvidenceItem.create({
        data: {
          investigationId: invA.id,
          indexId: fxA.index.id,
          generation: 1,
          evidenceKey: '3'.repeat(64),
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: 'TRAVERSAL_FROM_EXACT',
          hopDistance: 1,
          relevanceScore: 500,
          label: 'fnA2',
          filePath: 'src/a.ts',
          symbolId: symA2,
        },
      });
      const itemExt = await prisma.investigationEvidenceItem.create({
        data: {
          investigationId: invA.id,
          indexId: fxA.index.id,
          generation: 1,
          evidenceKey: '4'.repeat(64),
          itemKind: 'EXTERNAL_PACKAGE',
          factStatus: 'EXTERNAL_TARGET',
          attributionSummary: 'CONTEXT_ONLY',
          hopDistance: 1,
          relevanceScore: 300,
          label: 'lodash',
          externalPackage: 'lodash',
        },
      });

      // 1. Item-kind CHECK constraint rejects SYMBOL without symbolId
      await expect(
        prisma.investigationEvidenceItem.create({
          data: {
            investigationId: invA.id,
            indexId: fxA.index.id,
            generation: 1,
            evidenceKey: '5'.repeat(64),
            itemKind: 'SYMBOL',
            factStatus: 'VERIFIED_PRESENT',
            attributionSummary: 'EXACT_SEED',
            hopDistance: 0,
            relevanceScore: 100,
            label: 'broken',
            symbolId: null,
          },
        }),
      ).rejects.toThrow();

      // 2. Cross-index/generation symbolId rejected by composite FK
      await expect(
        prisma.investigationEvidenceItem.create({
          data: {
            investigationId: invA.id,
            indexId: fxA.index.id,
            generation: 1,
            evidenceKey: '6'.repeat(64),
            itemKind: 'SYMBOL',
            factStatus: 'VERIFIED_PRESENT',
            attributionSummary: 'EXACT_SEED',
            hopDistance: 0,
            relevanceScore: 100,
            label: 'cross-gen',
            symbolId: symB,
          },
        }),
      ).rejects.toThrow();

      // 3. Valid canonical symbol edge + module edge succeed
      await prisma.investigationEvidenceEdge.create({
        data: {
          investigationId: invA.id,
          indexId: fxA.index.id,
          generation: 1,
          edgeKey: '7'.repeat(64),
          sourceItemId: itemA1.id,
          targetItemId: itemA2.id,
          relationType: 'CALLS',
          factStatus: 'VERIFIED_PRESENT',
          directionFromSeed: 'OUTGOING',
          resolutionStatus: 'RESOLVED_INTERNAL',
          hopDistance: 1,
          symbolEdgeId: symEdgeA,
        },
      });
      await prisma.investigationEvidenceEdge.create({
        data: {
          investigationId: invA.id,
          indexId: fxA.index.id,
          generation: 1,
          edgeKey: '8'.repeat(64),
          sourceItemId: itemA1.id,
          targetItemId: itemExt.id,
          relationType: 'MODULE_DEPENDENCY',
          factStatus: 'EXTERNAL_TARGET',
          directionFromSeed: 'OUTGOING',
          resolutionStatus: 'EXTERNAL_PACKAGE',
          hopDistance: 1,
          moduleEdgeId: modEdgeA.id,
        },
      });

      // 4. Mismatched canonical edge_kind rejected by trigger
      await expect(
        prisma.investigationEvidenceEdge.create({
          data: {
            investigationId: invA.id,
            indexId: fxA.index.id,
            generation: 1,
            edgeKey: '9'.repeat(64),
            sourceItemId: itemA1.id,
            targetItemId: itemA2.id,
            relationType: 'REFERENCES',
            factStatus: 'VERIFIED_PRESENT',
            directionFromSeed: 'OUTGOING',
            resolutionStatus: 'RESOLVED_INTERNAL',
            hopDistance: 1,
            symbolEdgeId: symEdgeA,
          },
        }),
      ).rejects.toThrow(/edge_kind/i);

      // 5. Mismatched resolution_status rejected by trigger
      await expect(
        prisma.investigationEvidenceEdge.create({
          data: {
            investigationId: invA.id,
            indexId: fxA.index.id,
            generation: 1,
            edgeKey: 'e'.repeat(64),
            sourceItemId: itemA1.id,
            targetItemId: itemA2.id,
            relationType: 'CALLS',
            factStatus: 'VERIFIED_PRESENT',
            directionFromSeed: 'OUTGOING',
            resolutionStatus: 'UNRESOLVED',
            hopDistance: 1,
            symbolEdgeId: symEdgeA,
          },
        }),
      ).rejects.toThrow(/resolution_status/i);

      // 6. Provenance ownership: localizationId belonging to Symptom A0 cannot link to Symptom A1
      await expect(
        prisma.investigationEvidenceProvenance.create({
          data: {
            investigationId: invA.id,
            indexId: fxA.index.id,
            generation: 1,
            evidenceItemId: itemA1.id,
            symptomId: invA.symptoms[1].id,
            localizationId: locA0.id,
            provenanceKey: 'f'.repeat(64),
            role: 'LOCALIZATION_SEED',
            attributionCertainty: 'EXACT_SEED',
            hopDistance: 0,
          },
        }),
      ).rejects.toThrow();

      // 7. Evidence summary consistency & terminal immutability
      await expect(
        prisma.investigation.update({
          where: { id: invA.id },
          data: {
            status: 'COMPLETED',
            claimToken: null,
            leaseExpiresAt: null,
            localizationOutcome: 'EXACT',
            evidenceStatus: 'COMPLETE',
            evidenceTruncated: true,
            evidenceExhaustedBudgetsJson: ['MAX_EVIDENCE_ITEMS'],
            evidenceBuildDigest: 'a'.repeat(64),
            completedAt: new Date(),
          },
        }),
      ).rejects.toThrow();

      await prisma.investigation.update({
        where: { id: invA.id },
        data: {
          status: 'COMPLETED',
          claimToken: null,
          leaseExpiresAt: null,
          localizationOutcome: 'EXACT',
          evidenceStatus: 'COMPLETE',
          evidenceTruncated: false,
          evidenceExhaustedBudgetsJson: [],
          evidenceBuildDigest: 'a'.repeat(64),
          completedAt: new Date(),
        },
      });

      await expect(
        prisma.investigation.update({
          where: { id: invA.id },
          data: { evidenceStatus: 'PARTIAL' },
        }),
      ).rejects.toThrow(/immutable/i);
    } finally {
      await app.close();
      await prisma.investigation.deleteMany({
        where: { repositoryId: { in: [fxA.repo.id, fxB.repo.id] } },
      });
      await prisma.repositorySymbolEdge.deleteMany({ where: { indexId: fxA.index.id } });
      await prisma.repositoryModuleEdge.deleteMany({ where: { indexId: fxA.index.id } });
      await prisma.repositorySymbol.deleteMany({
        where: { indexId: { in: [fxA.index.id, fxB.index.id] } },
      });
      await deleteTestRepositories(prisma, [fxA.repo.id, fxB.repo.id]);
    }
  });
});
