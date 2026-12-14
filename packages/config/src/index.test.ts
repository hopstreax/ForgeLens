import { describe, expect, it } from 'vitest';
import { ApiEnvSchema, WorkerEnvSchema, parseEnv } from './index.js';

describe('config', () => {
  it('parses valid API environment with defaults', () => {
    const parsed = parseEnv(ApiEnvSchema, {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/forgelens',
    });
    expect(parsed.NODE_ENV).toBe('development');
    expect(parsed.API_PORT).toBe(3001);
    expect(parsed.LOG_LEVEL).toBe('info');
  });

  it('parses valid Worker environment with defaults', () => {
    const parsed = parseEnv(WorkerEnvSchema, {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/forgelens',
    });
    expect(parsed.REDIS_URL).toBe('redis://localhost:6379');
    expect(parsed.WORKER_HEALTH_PORT).toBe(3002);
    expect(parsed.WORKER_CONCURRENCY).toBe(1);
    expect(parsed.INVENTORY_VERSION).toBe('1.1.0');
  });

  it('throws a clear error when required env vars are missing', () => {
    expect(() => parseEnv(ApiEnvSchema, {})).toThrow(/Invalid environment configuration/);
  });
});
