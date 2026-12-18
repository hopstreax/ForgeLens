import Fastify from 'fastify';
import { ZodError } from 'zod';
import {
  ApiErrorResponseSchema,
  ApiHealthResponseSchema,
  ApiReadinessResponseSchema,
} from '@forgelens/contracts';
import { checkDatabaseHealth, type PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { AppError } from './errors.js';
import { registerGraphRoutes } from './modules/graph/graph.routes.js';
import { registerIngestionRoutes } from './modules/ingestions/ingestion.routes.js';
import { registerInvestigationRoutes } from './modules/investigations/investigation.routes.js';
import { registerRepositoryRoutes } from './modules/repositories/repository.routes.js';

export { AppError };

export interface BuildAppOptions {
  logger: Logger;
  prisma: PrismaClient;
  version?: string;
}

export function buildApp(options: BuildAppOptions) {
  const version = options.version ?? '0.1.0';

  const app = Fastify({
    loggerInstance: options.logger,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      const payload = ApiErrorResponseSchema.parse({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          requestId: request.id,
          details: error.issues,
        },
      });
      return reply.status(400).send(payload);
    }

    if (error instanceof AppError) {
      const payload = ApiErrorResponseSchema.parse({
        error: {
          code: error.code,
          message: error.message,
          requestId: request.id,
          details: error.details,
        },
      });
      return reply.status(error.statusCode).send(payload);
    }

    request.log.error({ err: error }, 'Unhandled API error');
    const payload = ApiErrorResponseSchema.parse({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal error occurred',
        requestId: request.id,
      },
    });
    return reply.status(500).send(payload);
  });

  app.get('/health', async (_request, reply) => {
    const body = ApiHealthResponseSchema.parse({
      status: 'ok',
      service: 'api',
      version,
      timestamp: new Date().toISOString(),
    });
    return reply.status(200).send(body);
  });

  app.get('/ready', async (_request, reply) => {
    const dbCheck = await checkDatabaseHealth(options.prisma);
    const isReady = dbCheck.ok;

    const body = ApiReadinessResponseSchema.parse({
      status: isReady ? 'ready' : 'not_ready',
      service: 'api',
      checks: {
        database: dbCheck.ok
          ? { status: 'ok', latencyMs: dbCheck.latencyMs }
          : { status: 'error', latencyMs: dbCheck.latencyMs, message: dbCheck.error },
      },
      timestamp: new Date().toISOString(),
    });

    return reply.status(isReady ? 200 : 503).send(body);
  });

  // Milestone 1+ domain modules
  app.register(
    async (v1) => {
      v1.get('/', async (_request, reply) => {
        return reply.status(200).send({
          api: 'forgelens',
          version: 'v1',
          status: 'reserved',
        });
      });

      registerRepositoryRoutes(v1, options.prisma);
      registerIngestionRoutes(v1, options.prisma, options.logger);
      registerGraphRoutes(v1, options.prisma);
      registerInvestigationRoutes(v1, options.prisma, options.logger);
    },
    { prefix: '/api/v1' },
  );

  return app;
}
