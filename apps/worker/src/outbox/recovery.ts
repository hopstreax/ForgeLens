import { randomUUID } from 'node:crypto';
import {
  assertIngestionTransition,
  INDEXING_CONTRACT_VERSION,
  INVESTIGATION_CONTRACT_VERSION,
  MAX_INVESTIGATION_EXECUTION_ATTEMPTS,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OUTBOX_EVENT_INVENTORY_REQUESTED,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
  OutboxIndexingRequestedPayloadSchema,
  OutboxIngestionRequestedPayloadSchema,
  OutboxInventoryRequestedPayloadSchema,
  OutboxInvestigationRequestedPayloadSchema,
  REPOSITORY_CONTRACT_VERSION,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { sweepStaleIndexGenerations } from '../indexing/cleanup.js';

export interface RecoveredIngestionRow {
  id: string;
  repositoryId: string;
  requestedRef: string;
  generation: number;
}

/**
 * Atomically recovers expired PROCESSING ingestions in a single PostgreSQL
 * transaction using FOR UPDATE SKIP LOCKED:
 * 1. Transitions expired PROCESSING -> QUEUED, clears claimToken/leaseExpiresAt,
 *    and increments generation so any stale worker is fenced.
 * 2. Inserts a new OutboxEvent in the same transaction so OutboxDispatcher
 *    durably publishes the next attempt to BullMQ.
 */
export async function recoverExpiredIngestions(
  prisma: PrismaClient,
  logger: Logger,
  options: { batchSize?: number } = {},
): Promise<RecoveredIngestionRow[]> {
  const batchSize = options.batchSize ?? 10;
  assertIngestionTransition('PROCESSING', 'QUEUED');

  const recovered = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<RecoveredIngestionRow[]>`
      UPDATE repository_ingestions
      SET
        status = 'QUEUED',
        execution_stage = NULL,
        claim_token = NULL,
        lease_expires_at = NULL,
        generation = generation + 1,
        error_code = 'WORKER_LEASE_EXPIRED',
        error_message = 'Worker lease expired before completion; recovered for re-execution',
        updated_at = NOW()
      WHERE id IN (
        SELECT id
        FROM repository_ingestions
        WHERE status = 'PROCESSING'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW()
        ORDER BY lease_expires_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id,
        repository_id AS "repositoryId",
        requested_ref AS "requestedRef",
        generation
    `;

    for (const row of rows) {
      const payload = OutboxIngestionRequestedPayloadSchema.parse({
        schemaVersion: REPOSITORY_CONTRACT_VERSION,
        ingestionId: row.id,
        repositoryId: row.repositoryId,
        requestedRef: row.requestedRef,
        generation: row.generation,
      });

      await tx.outboxEvent.create({
        data: {
          eventType: OUTBOX_EVENT_INGESTION_REQUESTED,
          aggregateType: 'RepositoryIngestion',
          aggregateId: row.id,
          payload,
          status: 'PENDING',
        },
      });
    }

    return rows;
  });

  for (const row of recovered) {
    logger.warn(
      {
        ingestionId: row.id,
        repositoryId: row.repositoryId,
        generation: row.generation,
      },
      'Recovered expired PROCESSING ingestion and queued outbox re-dispatch',
    );
  }

  return recovered;
}

export interface RecoveredInventoryRow {
  id: string;
  revisionId: string;
  repositoryId: string;
  commitSha: string;
  inventoryVersion: string;
  generation: number;
}

export async function recoverExpiredInventories(
  prisma: PrismaClient,
  logger: Logger,
  options: { batchSize?: number } = {},
): Promise<RecoveredInventoryRow[]> {
  const batchSize = options.batchSize ?? 10;

  const recovered = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<RecoveredInventoryRow[]>`
      UPDATE repository_inventories ri
      SET
        status = 'QUEUED',
        claim_token = NULL,
        lease_expires_at = NULL,
        generation = ri.generation + 1,
        error_code = 'WORKER_LEASE_EXPIRED',
        error_message = 'Inventory worker lease expired before completion; recovered for re-execution',
        updated_at = NOW()
      FROM repository_revisions rr
      WHERE ri.id IN (
        SELECT id
        FROM repository_inventories
        WHERE status = 'PROCESSING'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW()
        ORDER BY lease_expires_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      AND rr.id = ri.revision_id
      RETURNING
        ri.id,
        ri.revision_id AS "revisionId",
        rr.repository_id AS "repositoryId",
        rr.commit_sha AS "commitSha",
        ri.inventory_version AS "inventoryVersion",
        ri.generation
    `;

    for (const row of rows) {
      const payload = OutboxInventoryRequestedPayloadSchema.parse({
        schemaVersion: REPOSITORY_CONTRACT_VERSION,
        inventoryId: row.id,
        revisionId: row.revisionId,
        repositoryId: row.repositoryId,
        commitSha: row.commitSha,
        inventoryVersion: row.inventoryVersion,
        generation: row.generation,
      });

      await tx.outboxEvent.create({
        data: {
          eventType: OUTBOX_EVENT_INVENTORY_REQUESTED,
          aggregateType: 'RepositoryInventory',
          aggregateId: row.id,
          payload,
          status: 'PENDING',
        },
      });
    }

    return rows;
  });

  for (const row of recovered) {
    logger.warn(
      {
        inventoryId: row.id,
        revisionId: row.revisionId,
        repositoryId: row.repositoryId,
        generation: row.generation,
      },
      'Recovered expired PROCESSING inventory and queued outbox re-dispatch',
    );
  }

  return recovered;
}

export interface RecoveredIndexRow {
  id: string;
  generationId: string;
  inventoryId: string;
  revisionId: string;
  repositoryId: string;
  commitSha: string;
  analyzerVersion: string;
  generation: number;
  supersededGeneration: number;
}

/**
 * Atomically recovers expired RUNNING repository index generations in strict global lock order:
 * 1. Lock parent RepositoryIndex aggregate row (FOR UPDATE SKIP LOCKED).
 * 2. Lock expired RUNNING RepositoryIndexGeneration row (FOR UPDATE) and transition it -> FAILED
 *    (`WORKER_LEASE_EXPIRED`, clearing claimToken/leaseExpiresAt).
 * 3. Increment RepositoryIndex.generation_counter and insert a replacement QUEUED generation
 *    with a fresh authorized `queuedOutboxEventId`.
 * 4. Insert the matching OutboxEvent in the same transaction.
 */
export async function recoverExpiredIndexes(
  prisma: PrismaClient,
  logger: Logger,
  options: { batchSize?: number } = {},
): Promise<RecoveredIndexRow[]> {
  const batchSize = options.batchSize ?? 10;

  const recovered = await prisma.$transaction(async (tx) => {
    const lockedAggregates = await tx.$queryRaw<
      Array<{
        indexId: string;
        generationCounter: number;
        revisionId: string;
        repositoryId: string;
        commitSha: string;
        analyzerVersion: string;
      }>
    >`
      SELECT
        ri.id AS "indexId",
        ri.generation_counter AS "generationCounter",
        ri.revision_id AS "revisionId",
        rr.repository_id AS "repositoryId",
        rr.commit_sha AS "commitSha",
        ri.analyzer_version AS "analyzerVersion"
      FROM repository_indexes ri
      INNER JOIN repository_revisions rr ON rr.id = ri.revision_id
      WHERE ri.id IN (
        SELECT sub.id
        FROM repository_indexes sub
        WHERE EXISTS (
          SELECT 1
          FROM repository_index_generations rig
          WHERE rig.index_id = sub.id
            AND rig.status = 'RUNNING'
            AND rig.lease_expires_at IS NOT NULL
            AND rig.lease_expires_at < NOW()
        )
        ORDER BY sub.id ASC
        LIMIT ${batchSize}
        FOR UPDATE OF sub SKIP LOCKED
      )
    `;

    const results: RecoveredIndexRow[] = [];

    for (const agg of lockedAggregates) {
      const expiredRows = await tx.$queryRaw<
        Array<{
          id: string;
          generation: number;
          inventoryId: string;
          eligibleFileCount: number;
        }>
      >`
        SELECT
          id,
          generation,
          inventory_id AS "inventoryId",
          eligible_file_count AS "eligibleFileCount"
        FROM repository_index_generations
        WHERE index_id = ${agg.indexId}
          AND status = 'RUNNING'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW()
        ORDER BY generation ASC
        LIMIT 1
        FOR UPDATE
      `;
      const expired = expiredRows[0];
      if (!expired) {
        continue;
      }

      await tx.$executeRaw`
        UPDATE repository_index_generations
        SET
          status = 'FAILED',
          claim_token = NULL,
          lease_expires_at = NULL,
          error_code = 'WORKER_LEASE_EXPIRED',
          error_message = 'Indexing worker lease expired before completion; superseded by recovery generation',
          updated_at = NOW()
        WHERE id = ${expired.id}
          AND status = 'RUNNING'
      `;

      const nextGen = agg.generationCounter + 1;
      await tx.repositoryIndex.update({
        where: { id: agg.indexId },
        data: { generationCounter: nextGen },
      });

      const evtId = randomUUID();
      const createdGen = await tx.repositoryIndexGeneration.create({
        data: {
          indexId: agg.indexId,
          generation: nextGen,
          inventoryId: expired.inventoryId,
          revisionId: agg.revisionId,
          status: 'QUEUED',
          retentionStatus: 'RETAINED',
          queuedOutboxEventId: evtId,
          supersededFromGeneration: expired.generation,
          eligibleFileCount: expired.eligibleFileCount,
        },
      });

      const payload = OutboxIndexingRequestedPayloadSchema.parse({
        schemaVersion: INDEXING_CONTRACT_VERSION,
        indexId: agg.indexId,
        generationId: createdGen.id,
        inventoryId: expired.inventoryId,
        revisionId: agg.revisionId,
        repositoryId: agg.repositoryId,
        commitSha: agg.commitSha,
        analyzerVersion: agg.analyzerVersion,
        generation: nextGen,
      });

      await tx.outboxEvent.create({
        data: {
          id: evtId,
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
          aggregateType: 'RepositoryIndexGeneration',
          aggregateId: createdGen.id,
          payload,
          status: 'PENDING',
        },
      });

      results.push({
        id: agg.indexId,
        generationId: createdGen.id,
        inventoryId: expired.inventoryId,
        revisionId: agg.revisionId,
        repositoryId: agg.repositoryId,
        commitSha: agg.commitSha,
        analyzerVersion: agg.analyzerVersion,
        generation: nextGen,
        supersededGeneration: expired.generation,
      });
    }

    return results;
  });

  for (const row of recovered) {
    logger.warn(
      {
        indexId: row.id,
        generationId: row.generationId,
        inventoryId: row.inventoryId,
        revisionId: row.revisionId,
        repositoryId: row.repositoryId,
        generation: row.generation,
        supersededGeneration: row.supersededGeneration,
      },
      'Recovered expired RUNNING generation and queued replacement generation',
    );
  }

  return recovered;
}

export interface RecoveredInvestigationRow {
  id: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  attemptCount: number;
  outcome: 'QUEUED' | 'FAILED';
  outboxEventId: string | null;
}

/**
 * Atomically recovers expired RUNNING investigations using FOR UPDATE SKIP LOCKED:
 * - If attemptCount < maxExecutionAttempts: transitions RUNNING -> QUEUED, clears claim/lease,
 *   assigns a fresh queuedOutboxEventId, and inserts a new OutboxEvent in the same transaction.
 * - If attemptCount >= maxExecutionAttempts: transitions RUNNING -> FAILED permanently.
 */
export async function recoverExpiredInvestigations(
  prisma: PrismaClient,
  logger: Logger,
  options: { batchSize?: number; maxExecutionAttempts?: number } = {},
): Promise<RecoveredInvestigationRow[]> {
  const batchSize = options.batchSize ?? 10;
  const maxExecutionAttempts =
    options.maxExecutionAttempts ?? MAX_INVESTIGATION_EXECUTION_ATTEMPTS;

  const recovered = await prisma.$transaction(async (tx) => {
    const expiredRows = await tx.$queryRaw<
      Array<{
        id: string;
        repositoryId: string;
        revisionId: string;
        indexId: string;
        generationId: string;
        generation: number;
        attemptCount: number;
      }>
    >`
      SELECT
        id,
        repository_id AS "repositoryId",
        revision_id AS "revisionId",
        index_id AS "indexId",
        generation_id AS "generationId",
        generation,
        attempt_count AS "attemptCount"
      FROM investigations
      WHERE status = 'RUNNING'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < NOW()
      ORDER BY lease_expires_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `;

    const results: RecoveredInvestigationRow[] = [];

    for (const row of expiredRows) {
      if (row.attemptCount < maxExecutionAttempts) {
        const evtId = randomUUID();
        await tx.$executeRaw`
          UPDATE investigations
          SET
            status = 'QUEUED',
            claim_token = NULL,
            lease_expires_at = NULL,
            queued_outbox_event_id = ${evtId},
            error_code = 'WORKER_LEASE_EXPIRED',
            error_message = 'Investigation worker lease expired before completion; recovered for retry',
            updated_at = NOW()
          WHERE id = ${row.id}
            AND status = 'RUNNING'
        `;

        const payload = OutboxInvestigationRequestedPayloadSchema.parse({
          schemaVersion: INVESTIGATION_CONTRACT_VERSION,
          investigationId: row.id,
          repositoryId: row.repositoryId,
          revisionId: row.revisionId,
          indexId: row.indexId,
          generationId: row.generationId,
          generation: row.generation,
        });

        await tx.outboxEvent.create({
          data: {
            id: evtId,
            eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
            aggregateType: 'Investigation',
            aggregateId: row.id,
            payload,
            status: 'PENDING',
          },
        });

        results.push({
          ...row,
          outcome: 'QUEUED',
          outboxEventId: evtId,
        });
      } else {
        await tx.$executeRaw`
          UPDATE investigations
          SET
            status = 'FAILED',
            claim_token = NULL,
            lease_expires_at = NULL,
            queued_outbox_event_id = NULL,
            completed_at = NOW(),
            error_code = 'WORKER_LEASE_EXPIRED',
            error_message = 'Investigation worker lease expired after maximum execution attempts',
            updated_at = NOW()
          WHERE id = ${row.id}
            AND status = 'RUNNING'
        `;

        results.push({
          ...row,
          outcome: 'FAILED',
          outboxEventId: null,
        });
      }
    }

    return results;
  });

  if (recovered.length > 0) {
    logger.warn(
      {
        count: recovered.length,
        investigations: recovered.map((r) => ({
          id: r.id,
          attemptCount: r.attemptCount,
          outcome: r.outcome,
          outboxEventId: r.outboxEventId,
        })),
      },
      'Recovered expired investigation leases',
    );
  }

  return recovered;
}

export class LeaseRecoverySweeper {
  private readonly prisma: PrismaClient;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(options: {
    prisma: PrismaClient;
    logger: Logger;
    pollIntervalMs: number;
    batchSize?: number;
  }) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs;
    this.batchSize = options.batchSize ?? 10;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.inFlight) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async tick(): Promise<RecoveredIngestionRow[]> {
    if (this.inFlight) {
      return [];
    }
    this.inFlight = true;
    try {
      const [ingRecovered] = await Promise.all([
        recoverExpiredIngestions(this.prisma, this.logger, {
          batchSize: this.batchSize,
        }),
        recoverExpiredInventories(this.prisma, this.logger, {
          batchSize: this.batchSize,
        }),
        recoverExpiredIndexes(this.prisma, this.logger, {
          batchSize: this.batchSize,
        }),
        recoverExpiredInvestigations(this.prisma, this.logger, {
          batchSize: this.batchSize,
        }),
        sweepStaleIndexGenerations(this.prisma, this.logger, {
          maxTargets: this.batchSize,
        }),
      ]);
      return ingRecovered;
    } catch (err) {
      this.logger.error(
        { err: err instanceof Error ? err.message : 'Unknown lease recovery error' },
        'Expired lease recovery sweep failed',
      );
      return [];
    } finally {
      this.inFlight = false;
    }
  }
}
