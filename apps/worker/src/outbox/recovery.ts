import {
  assertIngestionTransition,
  INDEXING_CONTRACT_VERSION,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OUTBOX_EVENT_INVENTORY_REQUESTED,
  OutboxIndexingRequestedPayloadSchema,
  OutboxIngestionRequestedPayloadSchema,
  OutboxInventoryRequestedPayloadSchema,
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
  inventoryId: string;
  revisionId: string;
  repositoryId: string;
  commitSha: string;
  analyzerVersion: string;
  generation: number;
}

/**
 * Atomically recovers expired RUNNING repository indexes using FOR UPDATE SKIP LOCKED:
 * 1. Transitions expired RUNNING -> QUEUED, clears claimToken/leaseExpiresAt,
 *    and increments generation so stale workers cannot mutate or finalize.
 * 2. Inserts a new OutboxEvent in the same transaction for durable re-dispatch.
 */
export async function recoverExpiredIndexes(
  prisma: PrismaClient,
  logger: Logger,
  options: { batchSize?: number } = {},
): Promise<RecoveredIndexRow[]> {
  const batchSize = options.batchSize ?? 10;

  const recovered = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<RecoveredIndexRow[]>`
      UPDATE repository_indexes ri
      SET
        status = 'QUEUED',
        claim_token = NULL,
        lease_expires_at = NULL,
        generation = ri.generation + 1,
        error_code = 'WORKER_LEASE_EXPIRED',
        error_message = 'Indexing worker lease expired before completion; recovered for re-execution',
        updated_at = NOW()
      FROM repository_revisions rr
      WHERE ri.id IN (
        SELECT id
        FROM repository_indexes
        WHERE status = 'RUNNING'
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW()
        ORDER BY lease_expires_at ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      AND rr.id = ri.revision_id
      RETURNING
        ri.id,
        ri.inventory_id AS "inventoryId",
        ri.revision_id AS "revisionId",
        rr.repository_id AS "repositoryId",
        rr.commit_sha AS "commitSha",
        ri.analyzer_version AS "analyzerVersion",
        ri.generation
    `;

    for (const row of rows) {
      const payload = OutboxIndexingRequestedPayloadSchema.parse({
        schemaVersion: INDEXING_CONTRACT_VERSION,
        indexId: row.id,
        inventoryId: row.inventoryId,
        revisionId: row.revisionId,
        repositoryId: row.repositoryId,
        commitSha: row.commitSha,
        analyzerVersion: row.analyzerVersion,
        generation: row.generation,
      });

      await tx.outboxEvent.create({
        data: {
          eventType: OUTBOX_EVENT_INDEXING_REQUESTED,
          aggregateType: 'RepositoryIndex',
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
        indexId: row.id,
        inventoryId: row.inventoryId,
        revisionId: row.revisionId,
        repositoryId: row.repositoryId,
        generation: row.generation,
      },
      'Recovered expired RUNNING index and queued outbox re-dispatch',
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
