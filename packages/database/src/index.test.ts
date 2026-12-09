import { describe, expect, it } from 'vitest';
import { checkDatabaseHealth } from './index.js';
import type { PrismaClient } from '@prisma/client';

describe('checkDatabaseHealth', () => {
  it('returns ok when query succeeds', async () => {
    const mockPrisma = {
      $queryRaw: async () => [{ '?column?': 1 }],
    } as unknown as PrismaClient;

    const result = await checkDatabaseHealth(mockPrisma);
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('returns ok: false with error message when query fails', async () => {
    const mockPrisma = {
      $queryRaw: async () => {
        throw new Error('Connection refused');
      },
    } as unknown as PrismaClient;

    const result = await checkDatabaseHealth(mockPrisma);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('Connection refused');
    }
  });
});
