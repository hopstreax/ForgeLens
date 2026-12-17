import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  GRAPH_CONTRACT_VERSION,
  GraphCallTraversalQuerySchema,
  GraphCallTraversalResponseSchema,
  GraphIndexQuerySchema,
  GraphIndexResponseSchema,
  GraphModuleDependenciesQuerySchema,
  GraphModuleDependenciesResponseSchema,
  GraphRelationshipsQuerySchema,
  GraphRelationshipsResponseSchema,
  GraphSymbolDetailResponseSchema,
  GraphSymbolsQuerySchema,
  GraphSymbolsResponseSchema,
  SymbolIdSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import {
  getGraphIndexSummary,
  getGraphSymbolDetail,
  listGraphRelationships,
  listGraphSymbols,
  listModuleDependencies,
  traverseCallGraph,
} from './graph.service.js';

const RevisionScopedParamsSchema = z.object({
  repositoryId: z.string().uuid('Repository ID must be a valid UUID'),
  revisionId: z.string().uuid('Revision ID must be a valid UUID'),
});

const SymbolScopedParamsSchema = RevisionScopedParamsSchema.extend({
  symbolId: SymbolIdSchema,
});

export function registerGraphRoutes(app: FastifyInstance, prisma: PrismaClient): void {
  const basePrefix = '/repositories/:repositoryId/revisions/:revisionId';

  app.get(`${basePrefix}/index`, async (request, reply) => {
    const params = RevisionScopedParamsSchema.parse(request.params);
    const query = GraphIndexQuerySchema.parse(request.query ?? {});
    const result = await getGraphIndexSummary(prisma, {
      ...params,
      analyzerVersion: query.analyzerVersion,
    });

    const payload = GraphIndexResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      index: result.index,
      semanticProjects: result.semanticProjects,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/symbols`, async (request, reply) => {
    const params = RevisionScopedParamsSchema.parse(request.params);
    const query = GraphSymbolsQuerySchema.parse(request.query ?? {});
    const result = await listGraphSymbols(prisma, {
      ...params,
      query,
    });

    const payload = GraphSymbolsResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/symbols/:symbolId`, async (request, reply) => {
    const params = SymbolScopedParamsSchema.parse(request.params);
    const query = GraphIndexQuerySchema.parse(request.query ?? {});
    const result = await getGraphSymbolDetail(prisma, {
      ...params,
      analyzerVersion: query.analyzerVersion,
    });

    const payload = GraphSymbolDetailResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/symbols/:symbolId/callers`, async (request, reply) => {
    const params = SymbolScopedParamsSchema.parse(request.params);
    const query = GraphCallTraversalQuerySchema.parse(request.query ?? {});
    const result = await traverseCallGraph(prisma, {
      ...params,
      direction: 'callers',
      query,
    });

    const payload = GraphCallTraversalResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/symbols/:symbolId/callees`, async (request, reply) => {
    const params = SymbolScopedParamsSchema.parse(request.params);
    const query = GraphCallTraversalQuerySchema.parse(request.query ?? {});
    const result = await traverseCallGraph(prisma, {
      ...params,
      direction: 'callees',
      query,
    });

    const payload = GraphCallTraversalResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/modules/dependencies`, async (request, reply) => {
    const params = RevisionScopedParamsSchema.parse(request.params);
    const query = GraphModuleDependenciesQuerySchema.parse(request.query ?? {});
    const result = await listModuleDependencies(prisma, {
      ...params,
      query,
    });

    const payload = GraphModuleDependenciesResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });

  app.get(`${basePrefix}/relationships`, async (request, reply) => {
    const params = RevisionScopedParamsSchema.parse(request.params);
    const query = GraphRelationshipsQuerySchema.parse(request.query ?? {});
    const result = await listGraphRelationships(prisma, {
      ...params,
      query,
    });

    const payload = GraphRelationshipsResponseSchema.parse({
      contractVersion: GRAPH_CONTRACT_VERSION,
      ...result,
    });
    return reply.status(200).send(payload);
  });
}
