import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OUTBOX_EVENT_INGESTION_REQUESTED } from '@forgelens/contracts';
import { createLogger } from '@forgelens/logger';
import {
  buildIngestionJobId,
  dispatchOutboxBatch,
  type ClaimedOutboxEvent,
  type OutboxStore,
} from './dispatcher.js';

interface MemoryEvent extends Omit<ClaimedOutboxEvent, 'claimToken'> {
  status: 'PENDING' | 'PROCESSING' | 'PUBLISHED' | 'FAILED';
  availableAt: Date;
  claimedAt: Date | null;
  claimedBy: string | null;
  claimToken: string | null;
  leaseExpiresAt: Date | null;
  lastError: string | null;
}

function createInMemoryOutboxStore(initialEvents: MemoryEvent[]): {
  store: OutboxStore;
  events: MemoryEvent[];
} {
  const events = initialEvents;
  const store: OutboxStore = {
    async claimPending({ dispatcherId, batchSize, leaseSeconds }) {
      const now = Date.now();
      const claimed: ClaimedOutboxEvent[] = [];
      for (const ev of events) {
        if (claimed.length >= batchSize) break;
        const staleLease =
          ev.status === 'PROCESSING' &&
          ev.leaseExpiresAt !== null &&
          ev.leaseExpiresAt.getTime() < now;
        if ((ev.status === 'PENDING' || staleLease) && ev.availableAt.getTime() <= now) {
          const token = randomUUID();
          ev.status = 'PROCESSING';
          ev.claimedAt = new Date(now);
          ev.claimedBy = dispatcherId;
          ev.claimToken = token;
          ev.leaseExpiresAt = new Date(now + leaseSeconds * 1000);
          claimed.push({
            id: ev.id,
            eventType: ev.eventType,
            aggregateType: ev.aggregateType,
            aggregateId: ev.aggregateId,
            payload: ev.payload,
            attemptCount: ev.attemptCount,
            claimToken: token,
          });
        }
      }
      return claimed;
    },
    async markPublished({ id, claimToken }) {
      const ev = events.find((e) => e.id === id);
      if (!ev || ev.status !== 'PROCESSING' || ev.claimToken !== claimToken) {
        return false;
      }
      ev.status = 'PUBLISHED';
      ev.claimToken = null;
      ev.claimedAt = null;
      ev.claimedBy = null;
      ev.leaseExpiresAt = null;
      return true;
    },
    async markRetryOrFailed({
      id,
      claimToken,
      nextAttemptCount,
      maxAttempts,
      availableAt,
      lastError,
    }) {
      const ev = events.find((e) => e.id === id);
      if (!ev || ev.status !== 'PROCESSING' || ev.claimToken !== claimToken) {
        return false;
      }
      ev.attemptCount = nextAttemptCount;
      ev.status = nextAttemptCount >= maxAttempts ? 'FAILED' : 'PENDING';
      ev.availableAt = availableAt;
      ev.lastError = lastError;
      ev.claimToken = null;
      ev.claimedAt = null;
      ev.claimedBy = null;
      ev.leaseExpiresAt = null;
      return true;
    },
  };
  return { store, events };
}

function makePendingEvent(id: string, ingestionId: string): MemoryEvent {
  return {
    id,
    eventType: OUTBOX_EVENT_INGESTION_REQUESTED,
    aggregateType: 'RepositoryIngestion',
    aggregateId: ingestionId,
    payload: {
      schemaVersion: 'v1',
      ingestionId,
      repositoryId: '11111111-1111-4111-8111-111111111111',
      requestedRef: 'main',
      generation: 1,
    },
    attemptCount: 0,
    status: 'PENDING',
    availableAt: new Date(Date.now() - 1000),
    claimedAt: null,
    claimedBy: null,
    claimToken: null,
    leaseExpiresAt: null,
    lastError: null,
  };
}

describe('outbox dispatcher', () => {
  const logger = createLogger({ service: 'worker-test', env: 'test' });

  it('claims pending events, publishes to BullMQ with stable jobId, and marks PUBLISHED', async () => {
    const ingestionId = '22222222-2222-4222-8222-222222222222';
    const eventId = '33333333-3333-4333-8333-333333333333';
    const { store, events } = createInMemoryOutboxStore([makePendingEvent(eventId, ingestionId)]);
    const enqueued: Array<{ name: string; data: unknown; opts: { jobId?: string } }> = [];

    const result = await dispatchOutboxBatch(
      store,
      {
        add: async (name, data, opts) => {
          enqueued.push({ name, data, opts: opts ?? {} });
          return {} as never;
        },
      },
      logger,
    );

    expect(result).toEqual({ claimed: 1, published: 1, failed: 0, staleFenced: 0 });
    expect(events[0]?.status).toBe('PUBLISHED');
    expect(enqueued[0]?.opts.jobId).toBe(buildIngestionJobId(ingestionId, 1));
  });

  it('fences stale dispatcher A after lease expiry and reclamation by dispatcher B', async () => {
    const ingestionId = '22222222-2222-4222-8222-222222222222';
    const eventId = '33333333-3333-4333-8333-333333333333';
    const { store, events } = createInMemoryOutboxStore([makePendingEvent(eventId, ingestionId)]);

    // 1. Dispatcher A claims event
    const claimedA = await store.claimPending({
      dispatcherId: 'dispatcher-A',
      batchSize: 10,
      leaseSeconds: 30,
    });
    expect(claimedA).toHaveLength(1);
    const tokenA = claimedA[0]!.claimToken;

    // 2. Simulate A's lease expiring
    events[0]!.leaseExpiresAt = new Date(Date.now() - 1000);

    // 3. Dispatcher B claims the same event
    const claimedB = await store.claimPending({
      dispatcherId: 'dispatcher-B',
      batchSize: 10,
      leaseSeconds: 30,
    });
    expect(claimedB).toHaveLength(1);
    const tokenB = claimedB[0]!.claimToken;
    expect(tokenB).not.toBe(tokenA);

    // 4. Stale Dispatcher A attempts markPublished -> fenced (returns false)
    const aResult = await store.markPublished({ id: eventId, claimToken: tokenA });
    expect(aResult).toBe(false);
    expect(events[0]?.status).toBe('PROCESSING');
    expect(events[0]?.claimToken).toBe(tokenB);

    // 5. Dispatcher B successfully finalizes the event
    const bResult = await store.markPublished({ id: eventId, claimToken: tokenB });
    expect(bResult).toBe(true);
    expect(events[0]?.status).toBe('PUBLISHED');
  });

  it('schedules retry with backoff on Redis failure and marks FAILED after maxAttempts', async () => {
    const { store, events } = createInMemoryOutboxStore([
      makePendingEvent(
        '33333333-3333-4333-8333-333333333333',
        '22222222-2222-4222-8222-222222222222',
      ),
    ]);

    const failingQueue = {
      add: async () => {
        throw new Error('Redis ECONNREFUSED');
      },
    };

    const r1 = await dispatchOutboxBatch(store, failingQueue, logger, { maxAttempts: 2 });
    expect(r1).toEqual({ claimed: 1, published: 0, failed: 1, staleFenced: 0 });
    expect(events[0]?.status).toBe('PENDING');
    expect(events[0]?.attemptCount).toBe(1);
    expect(events[0]?.lastError).toContain('Redis ECONNREFUSED');

    events[0]!.availableAt = new Date(Date.now() - 1000);
    const r2 = await dispatchOutboxBatch(store, failingQueue, logger, { maxAttempts: 2 });
    expect(r2).toEqual({ claimed: 1, published: 0, failed: 1, staleFenced: 0 });
    expect(events[0]?.status).toBe('FAILED');
    expect(events[0]?.attemptCount).toBe(2);
  });

  it('safely re-publishes after simulated crash between Redis enqueue and markPublished', async () => {
    const ingestionId = '22222222-2222-4222-8222-222222222222';
    const eventId = '33333333-3333-4333-8333-333333333333';
    const { store, events } = createInMemoryOutboxStore([makePendingEvent(eventId, ingestionId)]);
    const bullmqJobIds = new Set<string>();

    const crashedStore: OutboxStore = {
      ...store,
      markPublished: async () => {
        throw new Error('Simulated crash before markPublished');
      },
    };

    await dispatchOutboxBatch(
      crashedStore,
      {
        add: async (_name, _data, opts) => {
          if (opts?.jobId) bullmqJobIds.add(opts.jobId);
          return {} as never;
        },
      },
      logger,
    );

    events[0]!.availableAt = new Date(Date.now() - 1000);
    const r2 = await dispatchOutboxBatch(
      store,
      {
        add: async (_name, _data, opts) => {
          if (opts?.jobId) bullmqJobIds.add(opts.jobId);
          return {} as never;
        },
      },
      logger,
    );

    expect(r2).toEqual({ claimed: 1, published: 1, failed: 0, staleFenced: 0 });
    expect(events[0]?.status).toBe('PUBLISHED');
    expect(bullmqJobIds.size).toBe(1);
  });

  it('prevents two concurrent dispatchers from claiming the same event', async () => {
    const { store } = createInMemoryOutboxStore([
      makePendingEvent(
        '33333333-3333-4333-8333-333333333333',
        '22222222-2222-4222-8222-222222222222',
      ),
    ]);

    const [d1, d2] = await Promise.all([
      dispatchOutboxBatch(store, { add: async () => ({}) as never }, logger, {
        dispatcherId: 'd1',
      }),
      dispatchOutboxBatch(store, { add: async () => ({}) as never }, logger, {
        dispatcherId: 'd2',
      }),
    ]);

    expect(d1.claimed + d2.claimed).toBe(1);
    expect(d1.published + d2.published).toBe(1);
  });
});
