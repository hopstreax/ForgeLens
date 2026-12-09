import http, { type Server } from 'node:http';
import type { Redis } from 'ioredis';
import type { Logger } from '@forgelens/logger';

export function createHealthServer(redis: Redis, logger: Logger): Server {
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
        const pong = await redis.ping();
        const ready = pong === 'PONG';
        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: ready ? 'ready' : 'not_ready',
            service: 'worker',
            checks: { redis: { status: ready ? 'ok' : 'error' } },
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
            checks: { redis: { status: 'error' } },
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
