import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { WorkerEnvSchema, parseEnv } from '@forgelens/config';
import { REPOSITORY_INGESTION_QUEUE, REPOSITORY_INVENTORY_QUEUE } from '@forgelens/contracts';
import { createPrismaClient } from '@forgelens/database';
import { createLogger } from '@forgelens/logger';
import { createHealthServer } from './health.js';
import { createPrismaOutboxStore, OutboxDispatcher } from './outbox/dispatcher.js';
import { LeaseRecoverySweeper } from './outbox/recovery.js';
import { registerWorkers } from './queues/registry.js';

async function main(): Promise<void> {
  const env = parseEnv(WorkerEnvSchema);
  const logger = createLogger({
    service: 'worker',
    level: env.LOG_LEVEL,
    env: env.NODE_ENV,
  });

  const prisma = createPrismaClient(env.DATABASE_URL);
  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });

  redis.on('connect', () => {
    logger.info('Connected to Redis');
  });

  redis.on('error', (err) => {
    logger.error({ err }, 'Redis connection error');
  });

  const ingestionQueue = new Queue(REPOSITORY_INGESTION_QUEUE, {
    connection: redis,
  });
  const inventoryQueue = new Queue(REPOSITORY_INVENTORY_QUEUE, {
    connection: redis,
  });

  const outboxDispatcher = new OutboxDispatcher({
    store: createPrismaOutboxStore(prisma),
    queue: { ingestion: ingestionQueue, inventory: inventoryQueue },
    logger,
    pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
    batchSize: env.OUTBOX_BATCH_SIZE,
  });

  const workers = registerWorkers(
    redis,
    prisma,
    logger,
    env.WORKER_CONCURRENCY,
    {
      snapshotStorageDir: env.SNAPSHOT_STORAGE_DIR,
      gitFetchTimeoutMs: env.GIT_FETCH_TIMEOUT_MS,
      gitMaxOutputBytes: env.GIT_MAX_OUTPUT_BYTES,
      gitMaxSnapshotBytes: env.GIT_MAX_SNAPSHOT_BYTES,
      leaseMs: env.WORKER_LEASE_MS,
      inventoryVersion: env.INVENTORY_VERSION,
    },
    {
      snapshotStorageDir: env.SNAPSHOT_STORAGE_DIR,
      inventoryMaxFiles: env.INVENTORY_MAX_FILES,
      inventoryMaxFileBytes: env.INVENTORY_MAX_FILE_BYTES,
      inventoryMaxTotalEligibleBytes: env.INVENTORY_MAX_TOTAL_ELIGIBLE_BYTES,
      inventoryMaxTreeOutputBytes: env.INVENTORY_MAX_TREE_OUTPUT_BYTES,
      inventoryTimeoutMs: env.INVENTORY_TIMEOUT_MS,
      gitMaxSnapshotBytes: env.GIT_MAX_SNAPSHOT_BYTES,
      leaseMs: env.WORKER_LEASE_MS,
      batchSize: 500,
    },
  );
  outboxDispatcher.start();

  const leaseRecoverySweeper = new LeaseRecoverySweeper({
    prisma,
    logger,
    pollIntervalMs: env.RECOVERY_POLL_INTERVAL_MS,
    batchSize: env.OUTBOX_BATCH_SIZE,
  });
  leaseRecoverySweeper.start();

  const healthServer = createHealthServer(
    redis,
    prisma,
    () => outboxDispatcher.getHealth(),
    logger,
  );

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
      await leaseRecoverySweeper.stop();
      await outboxDispatcher.stop();
      await Promise.all(workers.map((w) => w.close()));
      await ingestionQueue.close();
      await inventoryQueue.close();
      await new Promise<void>((resolve, reject) => {
        healthServer.close((err) => (err ? reject(err) : resolve()));
      });
      await prisma.$disconnect();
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
