import { randomUUID } from 'node:crypto';
import {
  computeInvestigationRequestDigest,
  type CreateInvestigationRequest,
  type EvidenceExhaustedBudget,
  INVESTIGATION_CONTRACT_VERSION,
  type InvestigationDto,
  type InvestigationEvidenceStatus,
  type InvestigationStatus,
  type LocalizationExhaustedBudget,
  type LocalizationOutcome,
  OUTBOX_EVENT_INVESTIGATION_REQUESTED,
  OutboxInvestigationRequestedPayloadSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { AppError } from '../../errors.js';

export interface InvestigationSymptomRecord {
  id: string;
  investigationId: string;
  ordinal: number;
  description: string;
  createdAt: Date;
}

export interface InvestigationRecord {
  id: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  idempotencyKey: string;
  requestDigest: string;
  bugReport: string;
  status: InvestigationStatus;
  localizationOutcome?: LocalizationOutcome | null;
  localizationTruncated?: boolean;
  localizationExhaustedBudgetsJson?: unknown;
  evidenceStatus?: InvestigationEvidenceStatus | null;
  evidenceTruncated?: boolean;
  evidenceExhaustedBudgetsJson?: unknown;
  evidenceBuildDigest?: string | null;
  createdAt: Date;
  updatedAt: Date;
  symptoms: InvestigationSymptomRecord[];
}

export interface CreateInvestigationResult {
  investigation: InvestigationDto;
  outboxEventId: string | null;
  created: boolean;
}

function isIdempotencyKeyUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  if ((err as { code?: unknown }).code !== 'P2002') {
    return false;
  }
  const meta = (err as { meta?: { target?: unknown } }).meta;
  if (!meta || meta.target === undefined) {
    return true;
  }
  if (Array.isArray(meta.target)) {
    return meta.target.includes('repository_id') && meta.target.includes('idempotency_key');
  }
  if (typeof meta.target === 'string') {
    return meta.target.includes('idempotency_key');
  }
  return false;
}

export function toInvestigationDto(record: InvestigationRecord): InvestigationDto {
  return {
    id: record.id,
    repositoryId: record.repositoryId,
    revisionId: record.revisionId,
    indexId: record.indexId,
    generationId: record.generationId,
    generation: record.generation,
    idempotencyKey: record.idempotencyKey,
    requestDigest: record.requestDigest,
    bugReport: record.bugReport,
    status: record.status,
    localizationOutcome: record.localizationOutcome ?? null,
    localizationTruncated: record.localizationTruncated ?? false,
    localizationExhaustedBudgets: Array.isArray(record.localizationExhaustedBudgetsJson)
      ? (record.localizationExhaustedBudgetsJson as LocalizationExhaustedBudget[])
      : [],
    evidenceStatus: record.evidenceStatus ?? null,
    evidenceTruncated: record.evidenceTruncated ?? false,
    evidenceExhaustedBudgets: Array.isArray(record.evidenceExhaustedBudgetsJson)
      ? (record.evidenceExhaustedBudgetsJson as EvidenceExhaustedBudget[])
      : [],
    evidenceBuildDigest: record.evidenceBuildDigest ?? null,
    symptoms: [...record.symptoms]
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((s) => ({
        id: s.id,
        investigationId: s.investigationId,
        ordinal: s.ordinal,
        description: s.description,
        createdAt: s.createdAt.toISOString(),
      })),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * Atomically creates an Investigation pinned to a COMPLETED + RETAINED RepositoryIndexGeneration,
 * its ordered InvestigationSymptom rows, and a durable OutboxEvent.
 *
 * Follows Stage 3.1A-0 global lock ordering:
 * 1. Lock RepositoryIndex (FOR UPDATE)
 * 2. Lock RepositoryIndexGeneration (FOR UPDATE)
 * 3. Validate ownership, status, and retention -> insert Investigation + symptoms + OutboxEvent.
 */
export async function createInvestigation(
  prisma: PrismaClient,
  logger: Logger,
  input: CreateInvestigationRequest & { repositoryId: string },
): Promise<CreateInvestigationResult> {
  const requestDigest = computeInvestigationRequestDigest({
    revisionId: input.revisionId,
    indexId: input.indexId,
    generationId: input.generationId,
    generation: input.generation,
    bugReport: input.bugReport,
    symptoms: input.symptoms,
  });

  try {
    const result = await prisma.$transaction(async (tx) => {
      const repo = await tx.repository.findUnique({
        where: { id: input.repositoryId },
        select: { id: true },
      });
      if (!repo) {
        throw new AppError(
          404,
          'REPOSITORY_NOT_FOUND',
          `Repository ${input.repositoryId} was not found`,
        );
      }

      const existing = await tx.investigation.findUnique({
        where: {
          repositoryId_idempotencyKey: {
            repositoryId: input.repositoryId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          symptoms: { orderBy: { ordinal: 'asc' } },
        },
      });
      if (existing) {
        if (existing.requestDigest === requestDigest) {
          return {
            investigation: toInvestigationDto(existing),
            outboxEventId: null,
            created: false,
          };
        }
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key "${input.idempotencyKey}" was already used with a different request payload`,
        );
      }

      // Global lock order: 1. RepositoryIndex -> 2. RepositoryIndexGeneration
      const lockedAggRows = await tx.$queryRaw<
        Array<{ id: string; revisionId: string; repositoryId: string }>
      >`
        SELECT ri.id, ri.revision_id AS "revisionId", rr.repository_id AS "repositoryId"
        FROM repository_indexes ri
        INNER JOIN repository_revisions rr ON rr.id = ri.revision_id
        WHERE ri.id = ${input.indexId}
        FOR UPDATE OF ri
      `;
      const lockedAgg = lockedAggRows[0];
      if (!lockedAgg) {
        throw new AppError(
          404,
          'INDEX_NOT_FOUND',
          `RepositoryIndex ${input.indexId} was not found`,
        );
      }

      const lockedGenRows = await tx.$queryRaw<
        Array<{
          id: string;
          indexId: string;
          revisionId: string;
          generation: number;
          status: string;
          retentionStatus: string;
        }>
      >`
        SELECT
          id,
          index_id AS "indexId",
          revision_id AS "revisionId",
          generation,
          status::text AS status,
          retention_status::text AS "retentionStatus"
        FROM repository_index_generations
        WHERE id = ${input.generationId}
        FOR UPDATE
      `;
      const lockedGen = lockedGenRows[0];
      if (!lockedGen) {
        throw new AppError(
          404,
          'GENERATION_NOT_FOUND',
          `RepositoryIndexGeneration ${input.generationId} was not found`,
        );
      }

      if (
        lockedAgg.repositoryId !== input.repositoryId ||
        lockedAgg.revisionId !== input.revisionId ||
        lockedGen.indexId !== input.indexId ||
        lockedGen.revisionId !== input.revisionId ||
        lockedGen.generation !== input.generation
      ) {
        throw new AppError(
          409,
          'GENERATION_OWNERSHIP_MISMATCH',
          'Selected generation does not match the specified repository, revision, index, or generation number',
        );
      }

      if (lockedGen.status !== 'COMPLETED' || lockedGen.retentionStatus !== 'RETAINED') {
        throw new AppError(
          409,
          'GENERATION_NOT_AVAILABLE',
          `RepositoryIndexGeneration ${input.generationId} is not available for investigation (status=${lockedGen.status}, retentionStatus=${lockedGen.retentionStatus})`,
        );
      }

      const outboxEventId = randomUUID();
      const createdInvestigation = await tx.investigation.create({
        data: {
          repositoryId: input.repositoryId,
          revisionId: input.revisionId,
          indexId: input.indexId,
          generationId: input.generationId,
          generation: input.generation,
          idempotencyKey: input.idempotencyKey,
          requestDigest,
          bugReport: input.bugReport,
          status: 'QUEUED',
          queuedOutboxEventId: outboxEventId,
          symptoms: {
            create: input.symptoms.map((description, ordinal) => ({
              ordinal,
              description,
            })),
          },
        },
        include: {
          symptoms: { orderBy: { ordinal: 'asc' } },
        },
      });

      const outboxPayload = OutboxInvestigationRequestedPayloadSchema.parse({
        schemaVersion: INVESTIGATION_CONTRACT_VERSION,
        investigationId: createdInvestigation.id,
        repositoryId: input.repositoryId,
        revisionId: input.revisionId,
        indexId: input.indexId,
        generationId: input.generationId,
        generation: input.generation,
      });

      const outboxEvent = await tx.outboxEvent.create({
        data: {
          id: outboxEventId,
          eventType: OUTBOX_EVENT_INVESTIGATION_REQUESTED,
          aggregateType: 'Investigation',
          aggregateId: createdInvestigation.id,
          payload: outboxPayload,
          status: 'PENDING',
        },
      });

      return {
        investigation: toInvestigationDto(createdInvestigation),
        outboxEventId: outboxEvent.id,
        created: true,
      };
    });

    logger.info(
      {
        investigationId: result.investigation.id,
        repositoryId: input.repositoryId,
        revisionId: input.revisionId,
        indexId: input.indexId,
        generationId: input.generationId,
        generation: input.generation,
        outboxEventId: result.outboxEventId,
        created: result.created,
      },
      result.created
        ? 'Created investigation pinned to COMPLETED+RETAINED generation and wrote outbox event'
        : 'Reused existing investigation for idempotency key',
    );

    return result;
  } catch (err) {
    if (isIdempotencyKeyUniqueViolation(err)) {
      const winner = await prisma.investigation.findUnique({
        where: {
          repositoryId_idempotencyKey: {
            repositoryId: input.repositoryId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          symptoms: { orderBy: { ordinal: 'asc' } },
        },
      });
      if (winner) {
        if (winner.requestDigest === requestDigest) {
          return {
            investigation: toInvestigationDto(winner),
            outboxEventId: null,
            created: false,
          };
        }
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key "${input.idempotencyKey}" was already used with a different request payload`,
        );
      }
    }
    throw err;
  }
}
