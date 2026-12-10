import { Worker, type ConnectionOptions } from 'bullmq';
import { REPOSITORY_INGESTION_QUEUE, REPOSITORY_INVENTORY_QUEUE } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import {
  DEFAULT_INGESTION_WORKER_CONFIG,
  type IngestionWorkerConfig,
  processRepositoryIngestion,
} from '../processors/repository-ingestion.js';
import {
  DEFAULT_INVENTORY_WORKER_CONFIG,
  type InventoryWorkerConfig,
  processRepositoryInventory,
} from '../processors/repository-inventory.js';
import { processSystemPing, type SystemPingPayload } from '../processors/system-ping.js';

export const SYSTEM_PING_QUEUE = 'forgelens-system-ping';

export function registerWorkers(
  connection: ConnectionOptions,
  prisma: PrismaClient,
  logger: Logger,
  concurrency = 1,
  ingestionConfig: IngestionWorkerConfig = DEFAULT_INGESTION_WORKER_CONFIG,
  inventoryConfig: InventoryWorkerConfig = DEFAULT_INVENTORY_WORKER_CONFIG,
): Worker[] {
  const systemPingWorker = new Worker<SystemPingPayload>(
    SYSTEM_PING_QUEUE,
    async (job) => processSystemPing(job, logger),
    {
      connection,
      concurrency: 1,
    },
  );

  const ingestionWorker = new Worker(
    REPOSITORY_INGESTION_QUEUE,
    async (job) => processRepositoryIngestion(job, prisma, logger, { config: ingestionConfig }),
    {
      connection,
      concurrency,
    },
  );

  const inventoryWorker = new Worker(
    REPOSITORY_INVENTORY_QUEUE,
    async (job) => processRepositoryInventory(job, prisma, logger, { config: inventoryConfig }),
    {
      connection,
      concurrency,
    },
  );

  for (const [queueName, worker] of [
    [SYSTEM_PING_QUEUE, systemPingWorker],
    [REPOSITORY_INGESTION_QUEUE, ingestionWorker],
    [REPOSITORY_INVENTORY_QUEUE, inventoryWorker],
  ] as const) {
    worker.on('failed', (job, err) => {
      logger.error({ jobId: job?.id, queue: queueName, err: err.message }, 'Worker job failed');
    });

    worker.on('error', (err) => {
      logger.error({ queue: queueName, err: err.message }, 'BullMQ worker error');
    });
  }

  return [systemPingWorker, ingestionWorker, inventoryWorker];
}
