import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateInvestigationRequestSchema,
  CreateInvestigationResponseSchema,
  GetInvestigationResponseSchema,
  INVESTIGATION_CONTRACT_VERSION,
  ListEvidenceEdgesQuerySchema,
  ListEvidenceEdgesResponseSchema,
  ListEvidenceItemsQuerySchema,
  ListEvidenceItemsResponseSchema,
  ListSymptomEvidenceQuerySchema,
  ListSymptomEvidenceResponseSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import {
  getInvestigationSummary,
  listInvestigationEvidenceEdges,
  listInvestigationEvidenceItems,
  listSymptomEvidence,
} from './evidence-read.service.js';
import { createInvestigation } from './investigation.service.js';

const RepositoryIdParamsSchema = z.object({
  repositoryId: z.string().uuid('Repository ID must be a valid UUID'),
});

const InvestigationScopedParamsSchema = RepositoryIdParamsSchema.extend({
  investigationId: z.string().uuid('Investigation ID must be a valid UUID'),
});

const SymptomScopedParamsSchema = InvestigationScopedParamsSchema.extend({
  symptomId: z.string().uuid('Symptom ID must be a valid UUID'),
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

  app.get('/repositories/:repositoryId/investigations/:investigationId', async (request, reply) => {
    const params = InvestigationScopedParamsSchema.parse(request.params);
    const result = await getInvestigationSummary(prisma, params);
    const payload = GetInvestigationResponseSchema.parse(result);
    return reply.status(200).send(payload);
  });

  app.get(
    '/repositories/:repositoryId/investigations/:investigationId/evidence/items',
    async (request, reply) => {
      const params = InvestigationScopedParamsSchema.parse(request.params);
      const query = ListEvidenceItemsQuerySchema.parse(request.query ?? {});
      const result = await listInvestigationEvidenceItems(prisma, {
        ...params,
        query,
      });
      const payload = ListEvidenceItemsResponseSchema.parse(result);
      return reply.status(200).send(payload);
    },
  );

  app.get(
    '/repositories/:repositoryId/investigations/:investigationId/evidence/edges',
    async (request, reply) => {
      const params = InvestigationScopedParamsSchema.parse(request.params);
      const query = ListEvidenceEdgesQuerySchema.parse(request.query ?? {});
      const result = await listInvestigationEvidenceEdges(prisma, {
        ...params,
        query,
      });
      const payload = ListEvidenceEdgesResponseSchema.parse(result);
      return reply.status(200).send(payload);
    },
  );

  app.get(
    '/repositories/:repositoryId/investigations/:investigationId/symptoms/:symptomId/evidence',
    async (request, reply) => {
      const params = SymptomScopedParamsSchema.parse(request.params);
      const query = ListSymptomEvidenceQuerySchema.parse(request.query ?? {});
      const result = await listSymptomEvidence(prisma, {
        ...params,
        query,
      });
      const payload = ListSymptomEvidenceResponseSchema.parse(result);
      return reply.status(200).send(payload);
    },
  );
}
