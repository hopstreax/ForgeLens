import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';

export interface CleanupResult {
  diagnosticsDeleted: number;
  symbolEdgesDeleted: number;
  semanticProjectsDeleted: number;
  edgesDeleted: number;
  fileOutcomesDeleted: number;
  symbolsDeleted: number;
  batchesDeleted: number;
}

/**
 * Revalidates parent index state/generation inside a transaction with row locking
 * (`FOR SHARE` so a concurrent retry/completion cannot advance the generation mid-check,
 * while multiple readers stay safe). Returns whether `(indexId, generation)` is eligible
 * for deletion:
 * - true if `generation !== parent.generation` (stale generation), OR
 * - true if `parent.status IN ('FAILED', 'CANCELLED')` (terminal non-visible run).
 * Never returns true for an active (`QUEUED`/`RUNNING`/`PENDING`) or `COMPLETED` current generation.
 */
async function isGenerationEligibleForCleanup(
  prisma: PrismaClient,
  indexId: string,
  generation: number,
): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ status: string; generation: number }>>`
    SELECT status::text AS status, generation
    FROM repository_indexes
    WHERE id = ${indexId}
    FOR SHARE
  `;
  const parent = rows[0];
  if (!parent) {
    return false;
  }
  if (parent.generation !== generation) {
    return true;
  }
  return parent.status === 'FAILED' || parent.status === 'CANCELLED';
}

/**
 * Deletes child rows for one `(indexId, generation)` in bounded, dependency-safe batches.
 * Symbols are deleted leaves-first so the composite self-referential FK
 * `(index_id, generation, parent_symbol_id) -> (index_id, generation, symbol_id)`
 * with ON DELETE NO ACTION is always satisfied.
 *
 * When `verifyParentEligibility` is true (default for the durable sweeper), each bounded
 * delete batch revalidates the parent row under `FOR SHARE` inside a transaction so a
 * concurrent retry advancing `generation` can never have its active rows deleted.
 */
export async function cleanupGenerationChildRows(
  prisma: PrismaClient,
  options: {
    indexId: string;
    generation: number;
    batchSize?: number;
    verifyParentEligibility?: boolean;
  },
): Promise<CleanupResult> {
  const { indexId, generation } = options;
  const batchSize = Math.max(10, options.batchSize ?? 500);
  const verify = options.verifyParentEligibility ?? false;

  const result: CleanupResult = {
    diagnosticsDeleted: 0,
    symbolEdgesDeleted: 0,
    semanticProjectsDeleted: 0,
    edgesDeleted: 0,
    fileOutcomesDeleted: 0,
    symbolsDeleted: 0,
    batchesDeleted: 0,
  };

  const runBoundedDelete = async (
    deleteFn: (client: PrismaClient) => Promise<number>,
  ): Promise<number> => {
    if (!verify) {
      return deleteFn(prisma);
    }
    return prisma.$transaction(async (tx) => {
      const eligible = await isGenerationEligibleForCleanup(
        tx as unknown as PrismaClient,
        indexId,
        generation,
      );
      if (!eligible) {
        return 0;
      }
      return deleteFn(tx as unknown as PrismaClient);
    });
  };

  // 1. Diagnostics
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_index_diagnostics
        WHERE id IN (
          SELECT id FROM repository_index_diagnostics
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.diagnosticsDeleted += deleted;
    if (deleted < batchSize) break;
  }

  // 2. Semantic symbol edges (must be deleted before repository_symbols due to composite FKs)
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_symbol_edges
        WHERE id IN (
          SELECT id FROM repository_symbol_edges
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.symbolEdgesDeleted += deleted;
    if (deleted < batchSize) break;
  }

  // 3. Semantic project ledger
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_semantic_projects
        WHERE id IN (
          SELECT id FROM repository_semantic_projects
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.semanticProjectsDeleted += deleted;
    if (deleted < batchSize) break;
  }

  // 4. Module edges
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_module_edges
        WHERE id IN (
          SELECT id FROM repository_module_edges
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.edgesDeleted += deleted;
    if (deleted < batchSize) break;
  }

  // 5. File outcomes
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_index_file_outcomes
        WHERE id IN (
          SELECT id FROM repository_index_file_outcomes
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.fileOutcomesDeleted += deleted;
    if (deleted < batchSize) break;
  }

  // 6. Symbols: delete leaves first in bounded iterations
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_symbols
        WHERE id IN (
          SELECT s.id
          FROM repository_symbols s
          WHERE s.index_id = ${indexId}
            AND s.generation = ${generation}
            AND NOT EXISTS (
              SELECT 1
              FROM repository_symbols child
              WHERE child.index_id = s.index_id
                AND child.generation = s.generation
                AND child.parent_symbol_id = s.symbol_id
            )
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.symbolsDeleted += deleted;
    if (deleted === 0) break;
  }

  // 7. Batch ledger
  while (true) {
    const deleted = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_index_batches
        WHERE id IN (
          SELECT id FROM repository_index_batches
          WHERE index_id = ${indexId} AND generation = ${generation}
          LIMIT ${batchSize}
        )
      `;
      return Number(n);
    });
    result.batchesDeleted += deleted;
    if (deleted < batchSize) break;
  }

  return result;
}

export interface SweptIndexGeneration {
  indexId: string;
  generation: number;
  result: CleanupResult;
}

/**
 * Durable PostgreSQL-backed cleanup sweeper for orphaned indexing child records:
 * 1. Discovers any `(index_id, generation)` whose generation differs from the parent's
 *    current `generation` (stale generation after COMPLETED or recovery), OR
 * 2. Whose parent is in a terminal `FAILED` or `CANCELLED` status.
 * Revalidates parent eligibility under `FOR SHARE` before every bounded delete batch so
 * concurrent sweepers and concurrent retries advancing `generation` are strictly safe.
 */
export async function sweepStaleIndexGenerations(
  prisma: PrismaClient,
  logger: Logger,
  options: { maxTargets?: number; batchSize?: number } = {},
): Promise<SweptIndexGeneration[]> {
  const maxTargets = Math.max(1, options.maxTargets ?? 10);
  const batchSize = Math.max(10, options.batchSize ?? 500);

  const targets = await prisma.$queryRaw<Array<{ indexId: string; generation: number }>>`
    SELECT DISTINCT c.index_id AS "indexId", c.generation
    FROM (
      SELECT index_id, generation FROM repository_index_batches
      UNION
      SELECT index_id, generation FROM repository_semantic_projects
      UNION
      SELECT index_id, generation FROM repository_index_file_outcomes
      UNION
      SELECT index_id, generation FROM repository_symbols
      UNION
      SELECT index_id, generation FROM repository_symbol_edges
      UNION
      SELECT index_id, generation FROM repository_module_edges
      UNION
      SELECT index_id, generation FROM repository_index_diagnostics
    ) c
    INNER JOIN repository_indexes ri ON ri.id = c.index_id
    WHERE c.generation <> ri.generation
       OR ri.status IN ('FAILED', 'CANCELLED')
    ORDER BY c.index_id ASC, c.generation ASC
    LIMIT ${maxTargets}
  `;

  const swept: SweptIndexGeneration[] = [];
  for (const target of targets) {
    const result = await cleanupGenerationChildRows(prisma, {
      indexId: target.indexId,
      generation: target.generation,
      batchSize,
      verifyParentEligibility: true,
    });
    const totalDeleted =
      result.diagnosticsDeleted +
      result.symbolEdgesDeleted +
      result.semanticProjectsDeleted +
      result.edgesDeleted +
      result.fileOutcomesDeleted +
      result.symbolsDeleted +
      result.batchesDeleted;
    if (totalDeleted > 0) {
      logger.info(
        { indexId: target.indexId, generation: target.generation, ...result },
        'Swept stale or failed indexing generation rows',
      );
    }
    swept.push({ indexId: target.indexId, generation: target.generation, result });
  }

  return swept;
}

/**
 * Finds and removes stale generations for an index (everything except `keepGeneration`).
 * Safe and idempotent to run asynchronously or on retry.
 */
export async function cleanupOldGenerations(
  prisma: PrismaClient,
  logger: Logger,
  options: { indexId: string; keepGeneration: number; batchSize?: number },
): Promise<{ cleanedGenerations: number[] }> {
  const rows = await prisma.$queryRaw<Array<{ generation: number }>>`
    SELECT DISTINCT generation FROM (
      SELECT generation FROM repository_index_batches WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_semantic_projects WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_index_file_outcomes WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_symbols WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_symbol_edges WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_module_edges WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
      UNION
      SELECT generation FROM repository_index_diagnostics WHERE index_id = ${options.indexId} AND generation <> ${options.keepGeneration}
    ) stale
    ORDER BY generation ASC
  `;

  const cleanedGenerations: number[] = [];
  for (const row of rows) {
    const res = await cleanupGenerationChildRows(prisma, {
      indexId: options.indexId,
      generation: row.generation,
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
    });
    cleanedGenerations.push(row.generation);
    logger.info(
      { indexId: options.indexId, generation: row.generation, ...res },
      'Cleaned up stale indexing generation rows',
    );
  }

  return { cleanedGenerations };
}
