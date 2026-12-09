import { PrismaClient } from '@prisma/client';

export type DatabaseHealthResult =
  { ok: true; latencyMs: number } | { ok: false; latencyMs: number; error: string };

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  if (databaseUrl) {
    return new PrismaClient({
      datasources: {
        db: { url: databaseUrl },
      },
    });
  }
  return new PrismaClient();
}

export async function checkDatabaseHealth(prisma: PrismaClient): Promise<DatabaseHealthResult> {
  const start = performance.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown database error';
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - start),
      error: message,
    };
  }
}

export { PrismaClient };
