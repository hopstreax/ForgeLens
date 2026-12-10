import { randomUUID } from 'node:crypto';
import { UnrecoverableError, type Job } from 'bullmq';
import {
  assertIngestionTransition,
  isTerminalIngestionStatus,
  RepositoryIngestionJobPayloadSchema,
  type RepositoryIngestionJobPayload,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';

export interface IngestionPlaceholderResult {
  [key: string]: string;
  mode: 'placeholder';
  milestone: '1.2B';
  requestedRef: string;
  executedAt: string;
  note: string;
}

export type PlaceholderExecutor = (
  payload: RepositoryIngestionJobPayload,
) => Promise<IngestionPlaceholderResult>;

export const defaultPlaceholderExecutor: PlaceholderExecutor = async (payload) => ({
  mode: 'placeholder',
  milestone: '1.2B',
  requestedRef: payload.requestedRef,
  executedAt: new Date().toISOString(),
  note: 'Controlled Milestone 1.2B placeholder execution; no Git clone or fetch performed',
});

export interface ProcessIngestionOutcome {
  status: 'completed' | 'skipped' | 'failed';
  reason?: string;
}

export class ActiveLeaseHeldError extends Error {
  constructor(ingestionId: string) {
    super(`Ingestion ${ingestionId} is actively held by another worker lease`);
    this.name = 'ActiveLeaseHeldError';
  }
}

export interface ProcessIngestionOptions {
  leaseMs?: number;
  now?: Date;
}

/**
 * Processes a BullMQ repository-ingestion job using authoritative PostgreSQL
 * state, generation checks (stale-job protection), lease-based crash recovery,
 * and atomic compare-and-set transitions with claimToken fencing.
 */
export async function processRepositoryIngestion(
  job: Job<unknown>,
  prisma: PrismaClient,
  logger: Logger,
  executePlaceholder: PlaceholderExecutor = defaultPlaceholderExecutor,
  options: ProcessIngestionOptions = {},
): Promise<ProcessIngestionOutcome> {
  const parsed = RepositoryIngestionJobPayloadSchema.safeParse(job.data);
  if (!parsed.success) {
    logger.error(
      { jobId: job.id, issues: parsed.error.issues },
      'Invalid repository-ingestion job payload',
    );
    throw new UnrecoverableError('Invalid repository-ingestion job payload');
  }

  const payload = parsed.data;
  const leaseMs = options.leaseMs ?? 60_000;
  let now = options.now;
  if (!now) {
    if (typeof (prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
      const rows = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT NOW() AS now`;
      now = rows[0]?.now ?? new Date();
    } else {
      now = new Date();
    }
  }
  const claimToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const logCtx = {
    jobId: job.id,
    ingestionId: payload.ingestionId,
    repositoryId: payload.repositoryId,
    generation: payload.generation,
    eventId: payload.outboxEventId,
    claimToken,
  };

  const current = await prisma.repositoryIngestion.findUnique({
    where: { id: payload.ingestionId },
  });

  if (!current) {
    logger.warn(logCtx, 'Ingestion record not found; skipping job');
    return { status: 'skipped', reason: 'not_found' };
  }

  if (isTerminalIngestionStatus(current.status)) {
    logger.info(
      { ...logCtx, currentStatus: current.status },
      'Ingestion already terminal; skipping',
    );
    return { status: 'skipped', reason: 'terminal_state' };
  }

  if (current.generation !== payload.generation) {
    logger.warn(
      { ...logCtx, currentGeneration: current.generation },
      'Stale ingestion job generation; skipping',
    );
    return { status: 'skipped', reason: 'stale_generation' };
  }

  assertIngestionTransition('QUEUED', 'PROCESSING');

  // Claim either a QUEUED row or a PROCESSING row whose worker lease expired (crash recovery)
  const claimed = await prisma.repositoryIngestion.updateMany({
    where: {
      id: payload.ingestionId,
      generation: payload.generation,
      OR: [
        { status: 'QUEUED' },
        {
          status: 'PROCESSING',
          leaseExpiresAt: { lt: now },
        },
      ],
    },
    data: {
      status: 'PROCESSING',
      claimToken,
      leaseExpiresAt,
      attemptCount: { increment: 1 },
      startedAt: current.startedAt ?? now,
    },
  });

  if (claimed.count === 0) {
    const latest = await prisma.repositoryIngestion.findUnique({
      where: { id: payload.ingestionId },
    });

    if (latest && latest.status === 'PROCESSING' && latest.generation === payload.generation) {
      logger.warn(
        logCtx,
        'Ingestion is actively PROCESSING under an unexpired lease; refusing silent completion',
      );
      throw new ActiveLeaseHeldError(payload.ingestionId);
    }

    logger.info(logCtx, 'Ingestion already claimed or transitioned; skipping');
    return { status: 'skipped', reason: 'concurrent_claim' };
  }

  try {
    const placeholderResult = await executePlaceholder(payload);

    assertIngestionTransition('PROCESSING', 'COMPLETED');
    const completed = await prisma.repositoryIngestion.updateMany({
      where: {
        id: payload.ingestionId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        status: 'COMPLETED',
        claimToken: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
        errorCode: null,
        errorMessage: null,
        placeholderResult,
      },
    });

    if (completed.count === 0) {
      logger.warn(logCtx, 'Ingestion lease lost or state changed before completion');
      return { status: 'skipped', reason: 'lease_lost' };
    }

    logger.info(logCtx, 'Completed placeholder repository ingestion');
    return { status: 'completed' };
  } catch (err) {
    const message = (err instanceof Error ? err.message : 'Unknown ingestion error').slice(0, 500);
    const maxAttempts = job.opts?.attempts ?? 1;
    const currentAttempt = (job.attemptsMade ?? 0) + 1;
    const isFinalAttempt = err instanceof UnrecoverableError || currentAttempt >= maxAttempts;

    const nextStatus = isFinalAttempt ? 'FAILED' : 'QUEUED';
    assertIngestionTransition('PROCESSING', nextStatus);

    await prisma.repositoryIngestion.updateMany({
      where: {
        id: payload.ingestionId,
        status: 'PROCESSING',
        generation: payload.generation,
        claimToken,
      },
      data: {
        status: nextStatus,
        claimToken: null,
        leaseExpiresAt: null,
        errorCode: 'INGESTION_PROCESSING_ERROR',
        errorMessage: message,
      },
    });

    logger.error(
      { ...logCtx, currentAttempt, maxAttempts, isFinalAttempt, err: message },
      isFinalAttempt
        ? 'Repository ingestion exhausted retries and transitioned to FAILED'
        : 'Repository ingestion failed transiently; returned to QUEUED for BullMQ retry',
    );
    throw err;
  }
}
