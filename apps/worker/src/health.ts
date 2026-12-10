import http, { type Server } from 'node:http';
import type { Redis } from 'ioredis';
import { checkDatabaseHealth, type PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import type { OutboxDispatcherHealth } from './outbox/dispatcher.js';

export function createHealthServer(
  redis: Redis,
  prisma: PrismaClient,
  getOutboxHealth: () => OutboxDispatcherHealth,
  logger: Logger,
): Server {
  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'worker',
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    if (req.method === 'GET' && req.url === '/ready') {
      try {
        const [pong, dbCheck] = await Promise.all([redis.ping(), checkDatabaseHealth(prisma)]);
        const outbox = getOutboxHealth();
        const redisOk = pong === 'PONG';
        const outboxOk = outbox.running && outbox.consecutiveFailures < 5;
        const ready = redisOk && dbCheck.ok && outboxOk;

        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: ready ? 'ready' : 'not_ready',
            service: 'worker',
            checks: {
              redis: { status: redisOk ? 'ok' : 'error' },
              database: dbCheck.ok
                ? { status: 'ok', latencyMs: dbCheck.latencyMs }
                : { status: 'error', latencyMs: dbCheck.latencyMs, message: dbCheck.error },
              outboxDispatcher: {
                status: outboxOk ? 'ok' : 'error',
                running: outbox.running,
                consecutiveFailures: outbox.consecutiveFailures,
              },
            },
            timestamp: new Date().toISOString(),
          }),
        );
      } catch (err) {
        logger.warn({ err }, 'Worker readiness check failed');
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'not_ready',
            service: 'worker',
            checks: {
              redis: { status: 'error' },
              database: { status: 'error' },
              outboxDispatcher: { status: 'error' },
            },
            timestamp: new Date().toISOString(),
          }),
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });
}
