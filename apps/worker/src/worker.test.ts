import { describe, expect, it } from 'vitest';
import type { Job } from 'bullmq';
import { createLogger } from '@forgelens/logger';
import { processSystemPing, type SystemPingPayload } from './processors/system-ping.js';

describe('processSystemPing', () => {
  it('processes a system ping job and returns ok', async () => {
    const logger = createLogger({ service: 'worker-test', env: 'test' });
    const mockJob = {
      id: 'job-1',
      data: { requestedAt: new Date().toISOString() },
    } as Job<SystemPingPayload>;

    const result = await processSystemPing(mockJob, logger);
    expect(result.ok).toBe(true);
    expect(typeof result.processedAt).toBe('string');
  });
});
