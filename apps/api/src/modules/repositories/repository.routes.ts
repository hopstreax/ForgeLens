import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  RegisterRepositoryRequestSchema,
  REPOSITORY_CONTRACT_VERSION,
  RepositoryListResponseSchema,
  RepositoryResponseSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { getRepositoryById, listRepositories, registerRepository } from './repository.service.js';

const RepositoryIdParamsSchema = z.object({
  id: z.string().uuid('Repository ID must be a valid UUID'),
});

const ListRepositoriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export function registerRepositoryRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  app.post('/repositories', async (request, reply) => {
    const body = RegisterRepositoryRequestSchema.parse(request.body);
    const result = await registerRepository(prisma, body);

    const payload = RepositoryResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      repository: result.repository,
    });

    return reply.status(result.created ? 201 : 200).send(payload);
  });

  app.get('/repositories/:id', async (request, reply) => {
    const params = RepositoryIdParamsSchema.parse(request.params);
    const repository = await getRepositoryById(prisma, params.id);

    const payload = RepositoryResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      repository,
    });

    return reply.status(200).send(payload);
  });

  app.get('/repositories', async (request, reply) => {
    const query = ListRepositoriesQuerySchema.parse(request.query ?? {});
    const result = await listRepositories(prisma, query);

    const payload = RepositoryListResponseSchema.parse({
      contractVersion: REPOSITORY_CONTRACT_VERSION,
      items: result.items,
      total: result.total,
    });

    return reply.status(200).send(payload);
  });
}
