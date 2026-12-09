import type { Job } from 'bullmq';
import type { Logger } from '@forgelens/logger';

export interface SystemPingPayload {
  requestedAt: string;
}

export async function processSystemPing(
  job: Job<SystemPingPayload>,
  logger: Logger,
): Promise<{ ok: true; processedAt: string }> {
  logger.debug({ jobId: job.id, requestedAt: job.data.requestedAt }, 'Processed system ping job');
  return {
    ok: true,
    processedAt: new Date().toISOString(),
  };
}
