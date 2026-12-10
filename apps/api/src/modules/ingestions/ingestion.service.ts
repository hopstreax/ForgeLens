import {
  ACTIVE_INGESTION_STATUSES,
  assertIngestionTransition,
  canRetryIngestion,
  type IngestionExecutionStage,
  type IngestionStatus,
  OUTBOX_EVENT_INGESTION_REQUESTED,
  OutboxIngestionRequestedPayloadSchema,
  REPOSITORY_CONTRACT_VERSION,
  type RepositoryIngestionDto,
  type RequestRepositoryIngestion,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { AppError } from '../../errors.js';

export interface RepositoryIngestionRecord {
  id: string;
  repositoryId: string;
  revisionId: string | null;
  requestedRef: string;
  idempotencyKey: string | null;
  status: IngestionStatus;
  executionStage?: IngestionExecutionStage | null;
  attemptCount: number;
  generation: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RequestIngestionResult {
  ingestion: RepositoryIngestionDto;
  outboxEventId: string | null;
  created: boolean;
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

export function toIngestionDto(record: RepositoryIngestionRecord): RepositoryIngestionDto {
  return {
    id: record.id,
    repositoryId: record.repositoryId,
    revisionId: record.revisionId,
    requestedRef: record.requestedRef,
    idempotencyKey: record.idempotencyKey,
    status: record.status,
    executionStage: record.executionStage ?? null,
    attemptCount: record.attemptCount,
    generation: record.generation,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    startedAt: record.startedAt ? record.startedAt.toISOString() : null,
    completedAt: record.completedAt ? record.completedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * Creates or reuses an asynchronous RepositoryIngestion record and writes an
 * OutboxEvent in the same PostgreSQL transaction.
 */
export async function requestRepositoryIngestion(
  prisma: PrismaClient,
  logger: Logger,
  input: RequestRepositoryIngestion & { repositoryId: string },
): Promise<RequestIngestionResult> {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const repo = await tx.repository.findUnique({
        where: { id: input.repositoryId },
      });
      if (!repo) {
        throw new AppError(
          404,
          'REPOSITORY_NOT_FOUND',
          `Repository ${input.repositoryId} was not found`,
        );
      }

      if (input.idempotencyKey) {
        const byKey = await tx.repositoryIngestion.findUnique({
          where: {
            repositoryId_idempotencyKey: {
              repositoryId: input.repositoryId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (byKey) {
          return { ingestion: toIngestionDto(byKey), outboxEventId: null, created: false };
        }
      }

      const active = await tx.repositoryIngestion.findFirst({
        where: {
          repositoryId: input.repositoryId,
          requestedRef: input.requestedRef,
          status: { in: [...ACTIVE_INGESTION_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (active) {
        return { ingestion: toIngestionDto(active), outboxEventId: null, created: false };
      }

      assertIngestionTransition('PENDING', 'QUEUED');

      const createdIngestion = await tx.repositoryIngestion.create({
        data: {
          repositoryId: input.repositoryId,
          requestedRef: input.requestedRef,
          idempotencyKey: input.idempotencyKey ?? null,
          status: 'QUEUED',
          attemptCount: 0,
          generation: 1,
        },
      });

      const outboxPayload = OutboxIngestionRequestedPayloadSchema.parse({
        schemaVersion: REPOSITORY_CONTRACT_VERSION,
        ingestionId: createdIngestion.id,
        repositoryId: input.repositoryId,
        requestedRef: input.requestedRef,
        generation: createdIngestion.generation,
      });

      const outboxEvent = await tx.outboxEvent.create({
        data: {
          eventType: OUTBOX_EVENT_INGESTION_REQUESTED,
          aggregateType: 'RepositoryIngestion',
          aggregateId: createdIngestion.id,
          payload: outboxPayload,
          status: 'PENDING',
        },
      });

      return {
        ingestion: toIngestionDto(createdIngestion),
        outboxEventId: outboxEvent.id,
        created: true,
      };
    });

    if (result.created) {
      logger.info(
        {
          ingestionId: result.ingestion.id,
          repositoryId: result.ingestion.repositoryId,
          generation: result.ingestion.generation,
          eventId: result.outboxEventId,
        },
        'Queued repository ingestion and recorded outbox event',
      );
    }

    return result;
  } catch (err) {
    if (isPrismaUniqueConstraintError(err)) {
      if (input.idempotencyKey) {
        const racedByKey = await prisma.repositoryIngestion.findUnique({
          where: {
            repositoryId_idempotencyKey: {
              repositoryId: input.repositoryId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (racedByKey) {
          return { ingestion: toIngestionDto(racedByKey), outboxEventId: null, created: false };
        }
      }

      const racedActive = await prisma.repositoryIngestion.findFirst({
        where: {
          repositoryId: input.repositoryId,
          requestedRef: input.requestedRef,
          status: { in: [...ACTIVE_INGESTION_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (racedActive) {
        return { ingestion: toIngestionDto(racedActive), outboxEventId: null, created: false };
      }
    }
    throw err;
  }
}

/**
 * Retries a FAILED ingestion by atomically transitioning FAILED -> QUEUED,
 * incrementing generation, clearing error fields, and emitting a new OutboxEvent.
 */
export async function retryRepositoryIngestion(
  prisma: PrismaClient,
  logger: Logger,
  ingestionId: string,
): Promise<RequestIngestionResult> {
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.repositoryIngestion.findUnique({
      where: { id: ingestionId },
    });
    if (!existing) {
      throw new AppError(404, 'INGESTION_NOT_FOUND', `Ingestion ${ingestionId} was not found`);
    }

    if (!canRetryIngestion(existing.status)) {
      throw new AppError(
        409,
        'INGESTION_NOT_RETRYABLE',
        `Ingestion ${ingestionId} cannot be retried from status ${existing.status}`,
      );
    }

    assertIngestionTransition(existing.status, 'QUEUED');
    const nextGeneration = existing.generation + 1;

    const updated = await tx.repositoryIngestion.updateMany({
      where: {
        id: ingestionId,
        status: 'FAILED',
        generation: existing.generation,
      },
      data: {
        status: 'QUEUED',
        generation: nextGeneration,
        errorCode: null,
        errorMessage: null,
        completedAt: null,
      },
    });

    if (updated.count === 0) {
      throw new AppError(
        409,
        'INGESTION_CONCURRENT_MODIFICATION',
        `Ingestion ${ingestionId} state changed concurrently`,
      );
    }

    const reloaded = await tx.repositoryIngestion.findUnique({ where: { id: ingestionId } });
    if (!reloaded) {
      throw new AppError(404, 'INGESTION_NOT_FOUND', `Ingestion ${ingestionId} was not found`);
    }

    const outboxPayload = OutboxIngestionRequestedPayloadSchema.parse({
      schemaVersion: REPOSITORY_CONTRACT_VERSION,
      ingestionId: reloaded.id,
      repositoryId: reloaded.repositoryId,
      requestedRef: reloaded.requestedRef,
      generation: reloaded.generation,
    });

    const outboxEvent = await tx.outboxEvent.create({
      data: {
        eventType: OUTBOX_EVENT_INGESTION_REQUESTED,
        aggregateType: 'RepositoryIngestion',
        aggregateId: reloaded.id,
        payload: outboxPayload,
        status: 'PENDING',
      },
    });

    return {
      ingestion: toIngestionDto(reloaded),
      outboxEventId: outboxEvent.id,
      created: true,
    };
  });

  logger.info(
    {
      ingestionId: result.ingestion.id,
      repositoryId: result.ingestion.repositoryId,
      generation: result.ingestion.generation,
      eventId: result.outboxEventId,
    },
    'Retried failed repository ingestion and recorded outbox event',
  );

  return result;
}

export async function getIngestionById(
  prisma: PrismaClient,
  ingestionId: string,
): Promise<RepositoryIngestionDto> {
  const ingestion = await prisma.repositoryIngestion.findUnique({
    where: { id: ingestionId },
  });
  if (!ingestion) {
    throw new AppError(404, 'INGESTION_NOT_FOUND', `Ingestion ${ingestionId} was not found`);
  }
  return toIngestionDto(ingestion);
}
