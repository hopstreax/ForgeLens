import { Redis } from 'ioredis';
import { WorkerEnvSchema, parseEnv } from '@forgelens/config';
import { createLogger } from '@forgelens/logger';
import { createHealthServer } from './health.js';
import { registerWorkers } from './queues/registry.js';

async function main(): Promise<void> {
  const env = parseEnv(WorkerEnvSchema);
  const logger = createLogger({
    service: 'worker',
    level: env.LOG_LEVEL,
    env: env.NODE_ENV,
  });

  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });

  redis.on('connect', () => {
    logger.info('Connected to Redis');
  });

  redis.on('error', (err) => {
    logger.error({ err }, 'Redis connection error');
  });

  const workers = registerWorkers(redis, logger);
  const healthServer = createHealthServer(redis, logger);

  await new Promise<void>((resolve) => {
    healthServer.listen(env.WORKER_HEALTH_PORT, () => {
      logger.info({ port: env.WORKER_HEALTH_PORT }, 'Worker health server listening');
      resolve();
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down worker');
    try {
      await Promise.all(workers.map((w) => w.close()));
      await new Promise<void>((resolve, reject) => {
        healthServer.close((err) => (err ? reject(err) : resolve()));
      });
      await redis.quit();
      logger.info('Worker shut down cleanly');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
