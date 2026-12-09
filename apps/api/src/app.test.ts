import { describe, expect, it } from 'vitest';
import { createLogger } from '@forgelens/logger';
import type { PrismaClient } from '@forgelens/database';
import { buildApp } from './app.js';

function createMockPrisma(shouldSucceed: boolean): PrismaClient {
  return {
    $queryRaw: async () => {
      if (!shouldSucceed) {
        throw new Error('Database unreachable');
      }
      return [{ '?column?': 1 }];
    },
  } as unknown as PrismaClient;
}

describe('API server', () => {
  it('GET /health returns 200 ok', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createMockPrisma(true),
    });

    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      service: 'api',
    });

    await app.close();
  });

  it('GET /ready returns 200 when database is reachable', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createMockPrisma(true),
    });

    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ready',
      checks: { database: { status: 'ok' } },
    });

    await app.close();
  });

  it('GET /ready returns 503 when database is unreachable', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createMockPrisma(false),
    });

    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'not_ready',
      checks: { database: { status: 'error', message: 'Database unreachable' } },
    });

    await app.close();
  });

  it('GET /api/v1 returns reserved prefix metadata', async () => {
    const app = buildApp({
      logger: createLogger({ service: 'api-test', env: 'test' }),
      prisma: createMockPrisma(true),
    });

    const response = await app.inject({ method: 'GET', url: '/api/v1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      api: 'forgelens',
      version: 'v1',
      status: 'reserved',
    });

    await app.close();
  });
});
