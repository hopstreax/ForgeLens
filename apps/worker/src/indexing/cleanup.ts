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
  generationDeleted: boolean;
}

export type DownstreamReferenceCheckFn = (
  tx: PrismaClient,
  indexId: string,
  generation: number,
) => Promise<boolean>;

/**
 * Revalidates under `FOR SHARE` on `repository_index_generations` that `(indexId, generation)`
 * is in `retention_status = 'PURGING'` and terminal before deleting child rows.
 */
async function isGenerationEligibleForChildCleanup(
  prisma: PrismaClient,
  indexId: string,
  generation: number,
  forDelete = false,
): Promise<boolean> {
  const rows = forDelete
    ? await prisma.$queryRaw<Array<{ status: string; retentionStatus: string }>>`
        SELECT status::text AS status, retention_status::text AS "retentionStatus"
        FROM repository_index_generations
        WHERE index_id = ${indexId}
          AND generation = ${generation}
        FOR UPDATE SKIP LOCKED
      `
    : await prisma.$queryRaw<Array<{ status: string; retentionStatus: string }>>`
        SELECT status::text AS status, retention_status::text AS "retentionStatus"
        FROM repository_index_generations
        WHERE index_id = ${indexId}
          AND generation = ${generation}
        FOR SHARE
      `;
  const row = rows[0];
  if (!row) {
    return false;
  }
  return (
    row.retentionStatus === 'PURGING' &&
    (row.status === 'COMPLETED' || row.status === 'FAILED' || row.status === 'CANCELLED')
  );
}

/**
 * Marks a terminal generation `RETAINED -> PURGING` under strict global lock order:
 * 1. Lock `repository_indexes` aggregate (`FOR UPDATE`).
 * 2. Lock `repository_index_generations` candidate (`FOR UPDATE SKIP LOCKED`).
 * 3. Execute a separate subsequent `READ COMMITTED` check for downstream investigation references.
 * 4. If `current_generation` points to the candidate, atomically repoint it to the highest
 *    remaining `COMPLETED` + `RETAINED` generation (or NULL if none remains).
 * 5. Transition `RETAINED -> PURGING` with `purge_started_at = NOW()` and commit.
 */
export async function markGenerationForPurge(
  prisma: PrismaClient,
  input: {
    indexId: string;
    generation: number;
    hasDownstreamReferences?: DownstreamReferenceCheckFn;
  },
): Promise<'marked' | 'already_purging' | 'blocked_by_reference' | 'not_eligible'> {
  return prisma.$transaction(async (tx) => {
    const aggRows = await tx.$queryRaw<Array<{ id: string; currentGeneration: number | null }>>`
      SELECT id, current_generation AS "currentGeneration"
      FROM repository_indexes
      WHERE id = ${input.indexId}
      FOR UPDATE
    `;
    const agg = aggRows[0];
    if (!agg) {
      return 'not_eligible';
    }

    const genRows = await tx.$queryRaw<
      Array<{ id: string; status: string; retentionStatus: string }>
    >`
      SELECT id, status::text AS status, retention_status::text AS "retentionStatus"
      FROM repository_index_generations
      WHERE index_id = ${input.indexId}
        AND generation = ${input.generation}
      FOR UPDATE SKIP LOCKED
    `;
    const gen = genRows[0];
    if (!gen) {
      return 'not_eligible';
    }

    if (gen.retentionStatus === 'PURGING') {
      return 'already_purging';
    }

    if (gen.status !== 'COMPLETED' && gen.status !== 'FAILED' && gen.status !== 'CANCELLED') {
      return 'not_eligible';
    }

    // Separate subsequent SQL statement under READ COMMITTED to observe any newly committed
    // investigation references that were waiting/committed prior to our generation lock.
    const referenced = input.hasDownstreamReferences
      ? await input.hasDownstreamReferences(
          tx as unknown as PrismaClient,
          input.indexId,
          input.generation,
        )
      : await tx.$queryRaw<Array<{ referenced: boolean }>>`
            SELECT EXISTS (
              SELECT 1
              FROM investigations
              WHERE generation_id = ${gen.id}
            ) AS referenced
          `.then((rows) => rows[0]?.referenced === true);
    if (referenced) {
      return 'blocked_by_reference';
    }

    if (agg.currentGeneration === input.generation) {
      const replacementRows = await tx.$queryRaw<Array<{ generation: number }>>`
        SELECT generation
        FROM repository_index_generations
        WHERE index_id = ${input.indexId}
          AND generation <> ${input.generation}
          AND status = 'COMPLETED'
          AND retention_status = 'RETAINED'
        ORDER BY generation DESC
        LIMIT 1
      `;
      const nextCurrent = replacementRows[0]?.generation ?? null;
      await tx.$executeRaw`
        UPDATE repository_indexes
        SET
          current_generation_index_id = ${nextCurrent === null ? null : input.indexId},
          current_generation = ${nextCurrent},
          updated_at = NOW()
        WHERE id = ${input.indexId}
      `;
    }

    const updated = await tx.$executeRaw`
      UPDATE repository_index_generations
      SET
        retention_status = 'PURGING',
        purge_started_at = COALESCE(purge_started_at, NOW()),
        updated_at = NOW()
      WHERE id = ${gen.id}
        AND retention_status = 'RETAINED'
    `;

    return Number(updated) === 1 ? 'marked' : 'not_eligible';
  });
}

/**
 * Deletes child rows for one `(indexId, generation)` in bounded, dependency-safe batches,
 * then deletes the `PURGING` `repository_index_generations` row once all child tables are empty.
 * Symbols are deleted leaves-first so the composite self-referential FK is always satisfied.
 */
export async function cleanupGenerationChildRows(
  prisma: PrismaClient,
  options: {
    indexId: string;
    generation: number;
    batchSize?: number;
    verifyParentEligibility?: boolean;
    deleteGenerationRecord?: boolean;
  },
): Promise<CleanupResult> {
  const { indexId, generation } = options;
  const batchSize = Math.max(10, options.batchSize ?? 500);
  const verify = options.verifyParentEligibility ?? false;
  const deleteGenerationRecord = options.deleteGenerationRecord ?? false;

  const result: CleanupResult = {
    diagnosticsDeleted: 0,
    symbolEdgesDeleted: 0,
    semanticProjectsDeleted: 0,
    edgesDeleted: 0,
    fileOutcomesDeleted: 0,
    symbolsDeleted: 0,
    batchesDeleted: 0,
    generationDeleted: false,
  };

  const runBoundedDelete = async (
    deleteFn: (client: PrismaClient) => Promise<number>,
    forDelete = false,
  ): Promise<number> => {
    if (!verify) {
      return deleteFn(prisma);
    }
    return prisma.$transaction(async (tx) => {
      const eligible = await isGenerationEligibleForChildCleanup(
        tx as unknown as PrismaClient,
        indexId,
        generation,
        forDelete,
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

  // 8. Final generation row deletion (protected by ON DELETE RESTRICT on all 7 child tables + investigations)
  if (deleteGenerationRecord) {
    const deletedGen = await runBoundedDelete(async (client) => {
      const n = await client.$executeRaw`
        DELETE FROM repository_index_generations
        WHERE index_id = ${indexId}
          AND generation = ${generation}
          AND retention_status = 'PURGING'
      `;
      return Number(n);
    }, true);
    result.generationDeleted = deletedGen === 1;
  }

  return result;
}

export interface SweptIndexGeneration {
  indexId: string;
  generation: number;
  result: CleanupResult;
}

/**
 * Durable PostgreSQL-backed cleanup sweeper for terminal/superseded generations:
 * 1. Discovers any `PURGING` generation, OR any terminal `FAILED`/`CANCELLED` generation,
 *    OR any superseded `COMPLETED` generation (`generation <> current_generation`).
 * 2. Transitions `RETAINED -> PURGING` under strict aggregate-then-generation locking.
 * 3. Deletes all 7 child tables in FK-safe order and removes the `PURGING` generation row.
 */
export async function sweepStaleIndexGenerations(
  prisma: PrismaClient,
  logger: Logger,
  options: {
    maxTargets?: number;
    batchSize?: number;
    hasDownstreamReferences?: DownstreamReferenceCheckFn;
  } = {},
): Promise<SweptIndexGeneration[]> {
  const maxTargets = Math.max(1, options.maxTargets ?? 10);
  const batchSize = Math.max(10, options.batchSize ?? 500);

  const targets = await prisma.$queryRaw<Array<{ indexId: string; generation: number }>>`
    SELECT rig.index_id AS "indexId", rig.generation
    FROM repository_index_generations rig
    INNER JOIN repository_indexes ri ON ri.id = rig.index_id
    WHERE rig.retention_status = 'PURGING'
       OR rig.status IN ('FAILED', 'CANCELLED')
       OR (
         rig.status = 'COMPLETED'
         AND ri.current_generation IS NOT NULL
         AND rig.generation <> ri.current_generation
       )
    ORDER BY rig.index_id ASC, rig.generation ASC
    LIMIT ${maxTargets}
  `;

  const swept: SweptIndexGeneration[] = [];
  for (const target of targets) {
    const markStatus = await markGenerationForPurge(prisma, {
      indexId: target.indexId,
      generation: target.generation,
      ...(options.hasDownstreamReferences
        ? { hasDownstreamReferences: options.hasDownstreamReferences }
        : {}),
    });
    if (markStatus !== 'marked' && markStatus !== 'already_purging') {
      continue;
    }

    const result = await cleanupGenerationChildRows(prisma, {
      indexId: target.indexId,
      generation: target.generation,
      batchSize,
      verifyParentEligibility: true,
      deleteGenerationRecord: true,
    });
    const totalDeleted =
      result.diagnosticsDeleted +
      result.symbolEdgesDeleted +
      result.semanticProjectsDeleted +
      result.edgesDeleted +
      result.fileOutcomesDeleted +
      result.symbolsDeleted +
      result.batchesDeleted +
      (result.generationDeleted ? 1 : 0);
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
 * Finds and removes stale terminal generations for an index (everything except `keepGeneration`).
 * Safe and idempotent to run asynchronously or on retry.
 */
export async function cleanupOldGenerations(
  prisma: PrismaClient,
  logger: Logger,
  options: {
    indexId: string;
    keepGeneration: number;
    batchSize?: number;
    hasDownstreamReferences?: DownstreamReferenceCheckFn;
  },
): Promise<{ cleanedGenerations: number[] }> {
  const rows = await prisma.$queryRaw<Array<{ generation: number }>>`
    SELECT generation
    FROM repository_index_generations
    WHERE index_id = ${options.indexId}
      AND generation <> ${options.keepGeneration}
      AND (
        retention_status = 'PURGING'
        OR status IN ('COMPLETED', 'FAILED', 'CANCELLED')
      )
    ORDER BY generation ASC
  `;

  const cleanedGenerations: number[] = [];
  for (const row of rows) {
    const markStatus = await markGenerationForPurge(prisma, {
      indexId: options.indexId,
      generation: row.generation,
      ...(options.hasDownstreamReferences
        ? { hasDownstreamReferences: options.hasDownstreamReferences }
        : {}),
    });
    if (markStatus !== 'marked' && markStatus !== 'already_purging') {
      continue;
    }

    const res = await cleanupGenerationChildRows(prisma, {
      indexId: options.indexId,
      generation: row.generation,
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
      verifyParentEligibility: true,
      deleteGenerationRecord: true,
    });
    cleanedGenerations.push(row.generation);
    logger.info(
      { indexId: options.indexId, generation: row.generation, ...res },
      'Cleaned up stale indexing generation rows',
    );
  }

  return { cleanedGenerations };
}
