import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import {
  InvestigationJobPayloadSchema,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OUTBOX_EVENT_INVENTORY_REQUESTED,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
  OutboxIndexingRequestedPayloadSchema,
  OutboxIngestionRequestedPayloadSchema,
  OutboxInventoryRequestedPayloadSchema,
  OutboxInvestigationRequestedPayloadSchema,
  RepositoryIndexingJobPayloadSchema,
  RepositoryIngestionJobPayloadSchema,
  RepositoryInventoryJobPayloadSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';

export interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  attemptCount: number;
  claimToken: string;
}

export interface OutboxDispatcherHealth {
  running: boolean;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface DispatchBatchOptions {
  dispatcherId?: string;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
}

export interface OutboxStore {
  claimPending(options: {
    dispatcherId: string;
    batchSize: number;
    leaseSeconds: number;
  }): Promise<ClaimedOutboxEvent[]>;
  markPublished(options: { id: string; claimToken: string }): Promise<boolean>;
  markRetryOrFailed(options: {
    id: string;
    claimToken: string;
    nextAttemptCount: number;
    maxAttempts: number;
    availableAt: Date;
    lastError: string;
  }): Promise<boolean>;
  /** Optional check to prevent stale indexing outbox events from enqueuing superseded/non-authorized generations. */
  isIndexingGenerationCurrent?(input: {
    generationId: string;
    indexId: string;
    generation: number;
    outboxEventId: string;
  }): Promise<boolean>;
  /** Optional check to prevent stale investigation outbox events from enqueuing superseded retries. */
  isInvestigationCurrent?(input: {
    investigationId: string;
    indexId: string;
    generationId: string;
    generation: number;
    outboxEventId: string;
  }): Promise<boolean>;
}

export const SUPPORTED_OUTBOX_EVENT_TYPES = [
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OUTBOX_EVENT_INVENTORY_REQUESTED,
  OUTBOX_EVENT_INDEXING_REQUESTED,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
] as const;

export function createPrismaOutboxStore(prisma: PrismaClient): OutboxStore {
  return {
    async claimPending({ dispatcherId, batchSize, leaseSeconds }) {
      const claimToken = randomUUID();
      const rows = await prisma.$queryRaw<ClaimedOutboxEvent[]>`
        UPDATE outbox_events
        SET
          status = 'PROCESSING',
          claimed_at = NOW(),
          claimed_by = ${dispatcherId},
          claim_token = ${claimToken},
          lease_expires_at = NOW() + (${leaseSeconds} * INTERVAL '1 second'),
          updated_at = NOW()
        WHERE id IN (
          SELECT id
          FROM outbox_events
          WHERE (
            status = 'PENDING'
            OR (
              status = 'PROCESSING'
              AND (
                lease_expires_at < NOW()
                OR (lease_expires_at IS NULL AND claimed_at < NOW() - (${leaseSeconds} * INTERVAL '1 second'))
              )
            )
          )
          AND event_type IN (
            ${OUTBOX_EVENT_INGESTION_REQUESTED},
            ${OUTBOX_EVENT_INVENTORY_REQUESTED},
            ${OUTBOX_EVENT_INDEXING_REQUESTED},
            ${OUTBOX_EVENT_INVESTIGATION_REQUESTED}
          )
          AND available_at <= NOW()
          ORDER BY created_at ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING
          id,
          event_type AS "eventType",
          aggregate_type AS "aggregateType",
          aggregate_id AS "aggregateId",
          payload,
          attempt_count AS "attemptCount",
          claim_token AS "claimToken"
      `;
      return rows;
    },

    async markPublished({ id, claimToken }) {
      const updated = await prisma.outboxEvent.updateMany({
        where: {
          id,
          status: 'PROCESSING',
          claimToken,
        },
        data: {
          status: 'PUBLISHED',
          publishedAt: new Date(),
          claimToken: null,
          claimedAt: null,
          claimedBy: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });
      return updated.count === 1;
    },

    async markRetryOrFailed({
      id,
      claimToken,
      nextAttemptCount,
      maxAttempts,
      availableAt,
      lastError,
    }) {
      const exhausted = nextAttemptCount >= maxAttempts;
      const updated = await prisma.outboxEvent.updateMany({
        where: {
          id,
          status: 'PROCESSING',
          claimToken,
        },
        data: {
          status: exhausted ? 'FAILED' : 'PENDING',
          attemptCount: nextAttemptCount,
          availableAt,
          claimToken: null,
          claimedAt: null,
          claimedBy: null,
          leaseExpiresAt: null,
          lastError,
        },
      });
      return updated.count === 1;
    },

    async isIndexingGenerationCurrent(input) {
      const row = await prisma.repositoryIndexGeneration.findUnique({
        where: { id: input.generationId },
        select: {
          indexId: true,
          generation: true,
          status: true,
          retentionStatus: true,
          queuedOutboxEventId: true,
        },
      });
      if (!row) {
        return false;
      }
      return (
        row.indexId === input.indexId &&
        row.generation === input.generation &&
        row.status === 'QUEUED' &&
        row.retentionStatus === 'RETAINED' &&
        row.queuedOutboxEventId === input.outboxEventId
      );
    },

    async isInvestigationCurrent(input) {
      const row = await prisma.investigation.findUnique({
        where: { id: input.investigationId },
        select: {
          indexId: true,
          generationId: true,
          generation: true,
          status: true,
          queuedOutboxEventId: true,
        },
      });
      if (!row) {
        return false;
      }
      return (
        row.indexId === input.indexId &&
        row.generationId === input.generationId &&
        row.generation === input.generation &&
        row.status === 'QUEUED' &&
        row.queuedOutboxEventId === input.outboxEventId
      );
    },
  };
}

export function buildIngestionJobId(ingestionId: string, generation: number): string {
  return `ingestion-${ingestionId}-gen-${generation}`;
}

export function buildInventoryJobId(inventoryId: string, generation: number): string {
  return `inventory-${inventoryId}-gen-${generation}`;
}

export function buildIndexingJobId(generationId: string, outboxEventId: string): string {
  return `index-${generationId}-evt-${outboxEventId}`;
}

export function buildInvestigationJobId(investigationId: string, outboxEventId: string): string {
  return `investigation-${investigationId}-evt-${outboxEventId}`;
}

export type OutboxQueues =
  | Pick<Queue, 'add'>
  | {
      ingestion: Pick<Queue, 'add'>;
      inventory?: Pick<Queue, 'add'>;
      indexing?: Pick<Queue, 'add'>;
      investigation?: Pick<Queue, 'add'>;
    };

export function computeOutboxBackoffMs(attemptCount: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, attemptCount - 1));
}

export async function dispatchOutboxBatch(
  store: OutboxStore,
  queues: OutboxQueues,
  logger: Logger,
  options: DispatchBatchOptions = {},
): Promise<{ claimed: number; published: number; failed: number; staleFenced: number }> {
  const dispatcherId = options.dispatcherId ?? `dispatcher-${process.pid}`;
  const batchSize = options.batchSize ?? 10;
  const leaseSeconds = options.leaseSeconds ?? 30;
  const maxAttempts = options.maxAttempts ?? 5;

  const ingestionQueue = 'add' in queues ? queues : queues.ingestion;
  const inventoryQueue = 'add' in queues ? queues : (queues.inventory ?? queues.ingestion);
  const indexingQueue = 'add' in queues ? queues : (queues.indexing ?? queues.ingestion);
  const investigationQueue = 'add' in queues ? queues : (queues.investigation ?? queues.ingestion);

  const events = await store.claimPending({ dispatcherId, batchSize, leaseSeconds });
  let published = 0;
  let failed = 0;
  let staleFenced = 0;

  for (const event of events) {
    try {
      let jobId: string;
      if (event.eventType === OUTBOX_EVENT_INGESTION_REQUESTED) {
        const parsed = OutboxIngestionRequestedPayloadSchema.parse(event.payload);
        const jobPayload = RepositoryIngestionJobPayloadSchema.parse({
          ...parsed,
          outboxEventId: event.id,
        });
        jobId = buildIngestionJobId(parsed.ingestionId, parsed.generation);

        await ingestionQueue.add(OUTBOX_EVENT_INGESTION_REQUESTED, jobPayload, {
          jobId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 100 },
        });
      } else if (event.eventType === OUTBOX_EVENT_INVENTORY_REQUESTED) {
        const parsed = OutboxInventoryRequestedPayloadSchema.parse(event.payload);
        const jobPayload = RepositoryInventoryJobPayloadSchema.parse({
          ...parsed,
          outboxEventId: event.id,
        });
        jobId = buildInventoryJobId(parsed.inventoryId, parsed.generation);

        await inventoryQueue.add(OUTBOX_EVENT_INVENTORY_REQUESTED, jobPayload, {
          jobId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 100 },
        });
      } else if (event.eventType === OUTBOX_EVENT_INDEXING_REQUESTED) {
        const parsed = OutboxIndexingRequestedPayloadSchema.parse(event.payload);
        if (store.isIndexingGenerationCurrent) {
          const isCurrent = await store.isIndexingGenerationCurrent({
            generationId: parsed.generationId,
            indexId: parsed.indexId,
            generation: parsed.generation,
            outboxEventId: event.id,
          });
          if (!isCurrent) {
            const finalized = await store.markPublished({
              id: event.id,
              claimToken: event.claimToken,
            });
            staleFenced += 1;
            logger.warn(
              {
                eventId: event.id,
                indexId: parsed.indexId,
                generationId: parsed.generationId,
                generation: parsed.generation,
                finalized,
              },
              'Skipped stale indexing outbox event without enqueuing BullMQ job',
            );
            continue;
          }
        }
        const jobPayload = RepositoryIndexingJobPayloadSchema.parse({
          ...parsed,
          outboxEventId: event.id,
        });
        jobId = buildIndexingJobId(parsed.generationId, event.id);

        await indexingQueue.add(OUTBOX_EVENT_INDEXING_REQUESTED, jobPayload, {
          jobId,
          attempts: 1,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 100 },
        });
      } else if (event.eventType === OUTBOX_EVENT_INVESTIGATION_REQUESTED) {
        const parsed = OutboxInvestigationRequestedPayloadSchema.parse(event.payload);
        if (store.isInvestigationCurrent) {
          const isCurrent = await store.isInvestigationCurrent({
            investigationId: parsed.investigationId,
            indexId: parsed.indexId,
            generationId: parsed.generationId,
            generation: parsed.generation,
            outboxEventId: event.id,
          });
          if (!isCurrent) {
            const finalized = await store.markPublished({
              id: event.id,
              claimToken: event.claimToken,
            });
            staleFenced += 1;
            logger.warn(
              {
                eventId: event.id,
                investigationId: parsed.investigationId,
                indexId: parsed.indexId,
                generationId: parsed.generationId,
                generation: parsed.generation,
                finalized,
              },
              'Skipped stale investigation outbox event without enqueuing BullMQ job',
            );
            continue;
          }
        }
        const jobPayload = InvestigationJobPayloadSchema.parse({
          ...parsed,
          outboxEventId: event.id,
        });
        jobId = buildInvestigationJobId(parsed.investigationId, event.id);

        await investigationQueue.add(OUTBOX_EVENT_INVESTIGATION_REQUESTED, jobPayload, {
          jobId,
          attempts: 1,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 100 },
        });
      } else {
        throw new Error(`Unsupported outbox event type: ${event.eventType}`);
      }

      const finalized = await store.markPublished({
        id: event.id,
        claimToken: event.claimToken,
      });

      if (finalized) {
        published += 1;
        logger.info(
          {
            eventId: event.id,
            eventType: event.eventType,
            aggregateId: event.aggregateId,
            jobId,
            claimToken: event.claimToken,
          },
          'Published outbox event to BullMQ',
        );
      } else {
        staleFenced += 1;
        logger.warn(
          { eventId: event.id, claimToken: event.claimToken },
          'Outbox claim lease expired before markPublished; fenced stale update',
        );
      }
    } catch (err) {
      failed += 1;
      const nextAttemptCount = event.attemptCount + 1;
      const backoffMs = computeOutboxBackoffMs(nextAttemptCount);
      const errorMessage = (err instanceof Error ? err.message : 'Unknown dispatch error').slice(
        0,
        500,
      );

      const updated = await store.markRetryOrFailed({
        id: event.id,
        claimToken: event.claimToken,
        nextAttemptCount,
        maxAttempts,
        availableAt: new Date(Date.now() + backoffMs),
        lastError: errorMessage,
      });

      if (!updated) {
        staleFenced += 1;
        logger.warn(
          { eventId: event.id, claimToken: event.claimToken },
          'Outbox claim lease expired before markRetryOrFailed; fenced stale update',
        );
      } else {
        logger.warn(
          {
            eventId: event.id,
            attemptCount: nextAttemptCount,
            err: errorMessage,
          },
          'Failed to publish outbox event; scheduled retry or marked failed',
        );
      }
    }
  }

  return { claimed: events.length, published, failed, staleFenced };
}

export class OutboxDispatcher {
  private readonly store: OutboxStore;
  private readonly queues: OutboxQueues;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly dispatcherId: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private health: OutboxDispatcherHealth = {
    running: false,
    lastPollAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    lastError: null,
  };

  constructor(options: {
    store: OutboxStore;
    queue: OutboxQueues;
    logger: Logger;
    pollIntervalMs: number;
    batchSize: number;
  }) {
    this.store = options.store;
    this.queues = options.queue;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs;
    this.batchSize = options.batchSize;
    this.dispatcherId = `dispatcher-${randomUUID()}`;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.health.running = true;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.health.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.inFlight) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  getHealth(): OutboxDispatcherHealth {
    return { ...this.health };
  }

  async tick(): Promise<void> {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    this.health.lastPollAt = new Date().toISOString();
    try {
      await dispatchOutboxBatch(this.store, this.queues, this.logger, {
        dispatcherId: this.dispatcherId,
        batchSize: this.batchSize,
      });
      this.health.lastSuccessAt = new Date().toISOString();
      this.health.consecutiveFailures = 0;
      this.health.lastError = null;
    } catch (err) {
      this.health.consecutiveFailures += 1;
      this.health.lastError = err instanceof Error ? err.message : 'Outbox poll error';
      this.logger.error({ err: this.health.lastError }, 'Outbox dispatcher poll failed');
    } finally {
      this.inFlight = false;
    }
  }
}
