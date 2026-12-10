import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  REPOSITORY_CONTRACT_VERSION,
  RepositoryIngestionResponseSchema,
  RequestRepositoryIngestionSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import {
  getIngestionById,
  requestRepositoryIngestion,
  retryRepositoryIngestion,
} from './ingestion.service.js';

const RepositoryIdParamsSchema = z.object({
  repositoryId: z.string().uuid('Repository ID must be a valid UUID'),
});

const IngestionIdParamsSchema = z.object({
  ingestionId: z.string().uuid('Ingestion ID must be a valid UUID'),
});

export function registerIngestionRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  logger: Logger,
): void {
  app.post('/repositories/:repositoryId/ingestions', async (request, reply) => {
    const params = RepositoryIdParamsSchema.parse(request.params);
    const body = RequestRepositoryIngestionSchema.parse(request.body);

    const result = await requestRepositoryIngestion(prisma, logger, {
      repositoryId: params.repositoryId,
      requestedRef: body.requestedRef,
      idempotencyKey: body.idempotencyKey,
    });

    const payload = RepositoryIngestionResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      ingestion: result.ingestion,
    });

    return reply.status(result.created ? 201 : 200).send(payload);
  });

  app.get('/ingestions/:ingestionId', async (request, reply) => {
    const params = IngestionIdParamsSchema.parse(request.params);
    const ingestion = await getIngestionById(prisma, params.ingestionId);

    const payload = RepositoryIngestionResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      ingestion,
    });

    return reply.status(200).send(payload);
  });

  app.post('/ingestions/:ingestionId/retry', async (request, reply) => {
    const params = IngestionIdParamsSchema.parse(request.params);
    const result = await retryRepositoryIngestion(prisma, logger, params.ingestionId);

    const payload = RepositoryIngestionResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      ingestion: result.ingestion,
    });

    return reply.status(200).send(payload);
  });
}
