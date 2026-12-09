import { ApiEnvSchema, parseEnv } from '@forgelens/config';
import { createPrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const env = parseEnv(ApiEnvSchema);
  const logger = createLogger({
    service: 'api',
    level: env.LOG_LEVEL,
    env: env.NODE_ENV,
  });
  const prisma = createPrismaClient(env.DATABASE_URL);
  const app = buildApp({ logger, prisma });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down API server');
    try {
      await app.close();
      await prisma.$disconnect();
      logger.info('API server shut down cleanly');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during API shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ host: env.API_HOST, port: env.API_PORT });
    logger.info({ host: env.API_HOST, port: env.API_PORT }, 'API server listening');
  } catch (err) {
    logger.error({ err }, 'Failed to start API server');
    await prisma.$disconnect();
    process.exit(1);
  }
}

void main();
