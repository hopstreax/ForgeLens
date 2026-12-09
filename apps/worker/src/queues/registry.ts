import { Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from '@forgelens/logger';
import { processSystemPing, type SystemPingPayload } from '../processors/system-ping.js';

export const SYSTEM_PING_QUEUE = 'forgelens-system-ping';

export function registerWorkers(connection: ConnectionOptions, logger: Logger): Worker[] {
  const systemPingWorker = new Worker<SystemPingPayload>(
    SYSTEM_PING_QUEUE,
    async (job) => processSystemPing(job, logger),
    {
      connection,
      concurrency: 1,
    },
  );

  systemPingWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, queue: SYSTEM_PING_QUEUE, err }, 'Worker job failed');
  });

  systemPingWorker.on('error', (err) => {
    logger.error({ queue: SYSTEM_PING_QUEUE, err }, 'BullMQ worker error');
  });

  return [systemPingWorker];
}
