import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AnalyzerHealthResponseSchema,
  ApiHealthResponseSchema,
  ApiReadinessResponseSchema,
  INTERNAL_ANALYZER_CONTRACT_VERSION,
} from './health.js';

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/health');

describe('health contracts', () => {
  it('validates a valid API health response', () => {
    const payload = {
      status: 'ok' as const,
      service: 'api' as const,
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    };
    expect(ApiHealthResponseSchema.parse(payload)).toEqual(payload);
  });

  it('validates a valid API readiness response', () => {
    const payload = {
      status: 'ready' as const,
      service: 'api' as const,
      checks: {
        database: { status: 'ok' as const, latencyMs: 3 },
      },
      timestamp: new Date().toISOString(),
    };
    expect(ApiReadinessResponseSchema.parse(payload)).toEqual(payload);
  });

  it('validates a valid analyzer health response', () => {
    const payload = {
      status: 'ok' as const,
      service: 'analyzer' as const,
      contractVersion: INTERNAL_ANALYZER_CONTRACT_VERSION,
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    };
    expect(AnalyzerHealthResponseSchema.parse(payload)).toEqual(payload);
  });

  it('validates shared analyzer health JSON fixtures with Zod', () => {
    const validRaw = JSON.parse(
      readFileSync(resolve(fixturesDir, 'analyzer-health.valid.json'), 'utf8'),
    ) as unknown;
    const invalidRaw = JSON.parse(
      readFileSync(resolve(fixturesDir, 'analyzer-health.invalid.json'), 'utf8'),
    ) as unknown;

    expect(AnalyzerHealthResponseSchema.safeParse(validRaw).success).toBe(true);
    expect(AnalyzerHealthResponseSchema.safeParse(invalidRaw).success).toBe(false);
  });
});
