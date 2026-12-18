import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateInvestigationRequestSchema,
  CreateInvestigationResponseSchema,
  INVESTIGATION_CONTRACT_VERSION,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { createInvestigation } from './investigation.service.js';

const RepositoryIdParamsSchema = z.object({
  repositoryId: z.string().uuid('Repository ID must be a valid UUID'),
});

export function registerInvestigationRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  logger: Logger,
): void {
  app.post('/repositories/:repositoryId/investigations', async (request, reply) => {
    const params = RepositoryIdParamsSchema.parse(request.params);
    const body = CreateInvestigationRequestSchema.parse(request.body);

    const result = await createInvestigation(prisma, logger, {
      repositoryId: params.repositoryId,
      ...body,
    });

    const payload = CreateInvestigationResponseSchema.parse({
      contractVersion: INVESTIGATION_CONTRACT_VERSION,
      investigation: result.investigation,
    });

    return reply.status(result.created ? 201 : 200).send(payload);
  });
}
