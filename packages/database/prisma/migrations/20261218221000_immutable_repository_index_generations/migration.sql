-- Fail-closed preflight checks: never silently delete unrecoverable historical data.
DO $$
DECLARE
  v_orphaned_indexes INTEGER;
  v_stale_batches INTEGER;
  v_stale_symbols INTEGER;
  v_stale_symbol_edges INTEGER;
  v_stale_module_edges INTEGER;
  v_stale_file_outcomes INTEGER;
  v_stale_diagnostics INTEGER;
  v_stale_semantic_projects INTEGER;
BEGIN
  SELECT COUNT(*)::int INTO v_orphaned_indexes
  FROM repository_indexes ri
  LEFT JOIN repository_inventories inv
    ON inv.id = ri.inventory_id AND inv.revision_id = ri.revision_id
  WHERE inv.id IS NULL;

  IF v_orphaned_indexes > 0 THEN
    RAISE EXCEPTION 'Preflight failed: % orphaned repository_indexes rows lack matching (inventory_id, revision_id)', v_orphaned_indexes;
  END IF;

  SELECT COUNT(*)::int INTO v_stale_batches FROM repository_index_batches b JOIN repository_indexes ri ON ri.id = b.index_id WHERE b.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_symbols FROM repository_symbols s JOIN repository_indexes ri ON ri.id = s.index_id WHERE s.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_symbol_edges FROM repository_symbol_edges se JOIN repository_indexes ri ON ri.id = se.index_id WHERE se.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_module_edges FROM repository_module_edges me JOIN repository_indexes ri ON ri.id = me.index_id WHERE me.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_file_outcomes FROM repository_index_file_outcomes fo JOIN repository_indexes ri ON ri.id = fo.index_id WHERE fo.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_diagnostics FROM repository_index_diagnostics d JOIN repository_indexes ri ON ri.id = d.index_id WHERE d.generation <> ri.generation;
  SELECT COUNT(*)::int INTO v_stale_semantic_projects FROM repository_semantic_projects sp JOIN repository_indexes ri ON ri.id = sp.index_id WHERE sp.generation <> ri.generation;

  IF (v_stale_batches + v_stale_symbols + v_stale_symbol_edges + v_stale_module_edges + v_stale_file_outcomes + v_stale_diagnostics + v_stale_semantic_projects) > 0 THEN
    RAISE EXCEPTION
      'Preflight failed: unrecoverable non-current graph rows detected (batches=%, symbols=%, symbol_edges=%, module_edges=%, file_outcomes=%, diagnostics=%, semantic_projects=%). Back up and purge stale rows explicitly before migrating.',
      v_stale_batches, v_stale_symbols, v_stale_symbol_edges, v_stale_module_edges, v_stale_file_outcomes, v_stale_diagnostics, v_stale_semantic_projects;
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "GenerationRetentionStatus" AS ENUM ('RETAINED', 'PURGING');

-- CreateTable
CREATE TABLE "repository_index_generations" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "inventory_id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "status" "IndexingStatus" NOT NULL DEFAULT 'QUEUED',
    "retention_status" "GenerationRetentionStatus" NOT NULL DEFAULT 'RETAINED',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "queued_outbox_event_id" TEXT,
    "superseded_from_generation" INTEGER,
    "effective_version_hash" VARCHAR(64),
    "structural_version_hash" VARCHAR(64),
    "semantic_version_hash" VARCHAR(64),
    "semantic_status" "IndexSemanticStatus",
    "semantic_failure_reason" TEXT,
    "eligible_file_count" INTEGER NOT NULL DEFAULT 0,
    "indexed_file_count" INTEGER NOT NULL DEFAULT 0,
    "aborted_file_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_file_count" INTEGER NOT NULL DEFAULT 0,
    "symbol_count" INTEGER NOT NULL DEFAULT 0,
    "edge_count" INTEGER NOT NULL DEFAULT 0,
    "symbol_edge_count" INTEGER NOT NULL DEFAULT 0,
    "semantic_project_count" INTEGER NOT NULL DEFAULT 0,
    "semantic_failed_project_count" INTEGER NOT NULL DEFAULT 0,
    "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "purge_started_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_index_generations_pkey" PRIMARY KEY ("id")
);

-- AlterTable: add aggregate counter & current-generation pointer columns
ALTER TABLE "repository_indexes"
    ADD COLUMN "generation_counter" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "current_generation_index_id" TEXT,
    ADD COLUMN "current_generation" INTEGER;

-- Deterministic 1:1 backfill from current repository_indexes rows
INSERT INTO "repository_index_generations" (
    "id",
    "index_id",
    "generation",
    "inventory_id",
    "revision_id",
    "status",
    "retention_status",
    "attempt_count",
    "claim_token",
    "lease_expires_at",
    "queued_outbox_event_id",
    "effective_version_hash",
    "structural_version_hash",
    "semantic_version_hash",
    "semantic_status",
    "semantic_failure_reason",
    "eligible_file_count",
    "indexed_file_count",
    "aborted_file_count",
    "skipped_file_count",
    "symbol_count",
    "edge_count",
    "symbol_edge_count",
    "semantic_project_count",
    "semantic_failed_project_count",
    "diagnostic_count",
    "duration_ms",
    "error_code",
    "error_message",
    "started_at",
    "completed_at",
    "created_at",
    "updated_at"
)
SELECT
    gen_random_uuid()::text,
    ri."id",
    ri."generation",
    ri."inventory_id",
    ri."revision_id",
    ri."status",
    'RETAINED'::"GenerationRetentionStatus",
    ri."attempt_count",
    ri."claim_token",
    ri."lease_expires_at",
    CASE
      WHEN ri."status" = 'QUEUED' THEN COALESCE(
        (
          SELECT oe."id"
          FROM "outbox_events" oe
          WHERE oe."aggregate_type" = 'RepositoryIndex'
            AND oe."aggregate_id" = ri."id"
          ORDER BY oe."created_at" DESC
          LIMIT 1
        ),
        gen_random_uuid()::text
      )
      ELSE NULL
    END,
    ri."effective_version_hash",
    ri."structural_version_hash",
    ri."semantic_version_hash",
    ri."semantic_status",
    ri."semantic_failure_reason",
    ri."eligible_file_count",
    ri."indexed_file_count",
    ri."aborted_file_count",
    ri."skipped_file_count",
    ri."symbol_count",
    ri."edge_count",
    ri."symbol_edge_count",
    ri."semantic_project_count",
    ri."semantic_failed_project_count",
    ri."diagnostic_count",
    ri."duration_ms",
    ri."error_code",
    ri."error_message",
    ri."started_at",
    ri."completed_at",
    ri."created_at",
    ri."updated_at"
FROM "repository_indexes" ri;

UPDATE "repository_indexes"
SET
    "generation_counter" = "generation",
    "current_generation_index_id" = CASE WHEN "status" = 'COMPLETED' THEN "id" ELSE NULL END,
    "current_generation" = CASE WHEN "status" = 'COMPLETED' THEN "generation" ELSE NULL END;

-- CreateIndex on repository_index_generations
CREATE UNIQUE INDEX "repository_index_generations_index_id_generation_key" ON "repository_index_generations"("index_id", "generation");
CREATE INDEX "repository_index_generations_index_id_status_idx" ON "repository_index_generations"("index_id", "status");
CREATE INDEX "repository_index_generations_status_lease_expires_at_idx" ON "repository_index_generations"("status", "lease_expires_at");
CREATE INDEX "repository_index_generations_retention_status_status_complete_idx" ON "repository_index_generations"("retention_status", "status", "completed_at");
CREATE INDEX "repository_index_generations_inventory_id_idx" ON "repository_index_generations"("inventory_id");
CREATE UNIQUE INDEX "uq_active_index_generation" ON "repository_index_generations"("index_id") WHERE "status" IN ('PENDING', 'QUEUED', 'RUNNING');

-- CreateIndex on repository_indexes
CREATE UNIQUE INDEX "repository_indexes_current_generation_index_id_current_gene_key" ON "repository_indexes"("current_generation_index_id", "current_generation");

-- AddForeignKey on repository_index_generations
ALTER TABLE "repository_index_generations" ADD CONSTRAINT "repository_index_generations_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "repository_index_generations" ADD CONSTRAINT "repository_index_generations_inventory_id_revision_id_fkey" FOREIGN KEY ("inventory_id", "revision_id") REFERENCES "repository_inventories"("id", "revision_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey on repository_indexes current-generation pointer
ALTER TABLE "repository_indexes" ADD CONSTRAINT "repository_indexes_current_generation_index_id_current_gen_fkey" FOREIGN KEY ("current_generation_index_id", "current_generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Re-anchor all 7 child tables from repository_indexes(id) to repository_index_generations(index_id, generation) ON DELETE RESTRICT
ALTER TABLE "repository_index_batches" DROP CONSTRAINT "repository_index_batches_index_id_fkey";
ALTER TABLE "repository_index_batches" ADD CONSTRAINT "repository_index_batches_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_symbols" DROP CONSTRAINT "repository_symbols_index_id_fkey";
ALTER TABLE "repository_symbols" ADD CONSTRAINT "repository_symbols_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_module_edges" DROP CONSTRAINT "repository_module_edges_index_id_fkey";
ALTER TABLE "repository_module_edges" ADD CONSTRAINT "repository_module_edges_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_semantic_projects" DROP CONSTRAINT "repository_semantic_projects_index_id_fkey";
ALTER TABLE "repository_semantic_projects" ADD CONSTRAINT "repository_semantic_projects_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_symbol_edges" DROP CONSTRAINT "repository_symbol_edges_index_id_fkey";
ALTER TABLE "repository_symbol_edges" ADD CONSTRAINT "repository_symbol_edges_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_index_file_outcomes" DROP CONSTRAINT "repository_index_file_outcomes_index_id_fkey";
ALTER TABLE "repository_index_file_outcomes" ADD CONSTRAINT "repository_index_file_outcomes_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "repository_index_diagnostics" DROP CONSTRAINT "repository_index_diagnostics_index_id_fkey";
ALTER TABLE "repository_index_diagnostics" ADD CONSTRAINT "repository_index_diagnostics_index_id_generation_fkey" FOREIGN KEY ("index_id", "generation") REFERENCES "repository_index_generations"("index_id", "generation") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Drop obsolete constraints, indexes, and migrated columns on repository_indexes
ALTER TABLE "repository_indexes" DROP CONSTRAINT "repository_indexes_inventory_id_revision_id_fkey";
ALTER TABLE "repository_indexes" DROP CONSTRAINT IF EXISTS "chk_repository_index_semantic_counts_non_negative";
DROP INDEX IF EXISTS "repository_indexes_revision_id_status_idx";
DROP INDEX IF EXISTS "repository_indexes_status_lease_expires_at_idx";

ALTER TABLE "repository_indexes"
    DROP COLUMN "inventory_id",
    DROP COLUMN "status",
    DROP COLUMN "generation",
    DROP COLUMN "attempt_count",
    DROP COLUMN "claim_token",
    DROP COLUMN "lease_expires_at",
    DROP COLUMN "effective_version_hash",
    DROP COLUMN "structural_version_hash",
    DROP COLUMN "semantic_version_hash",
    DROP COLUMN "semantic_status",
    DROP COLUMN "semantic_failure_reason",
    DROP COLUMN "eligible_file_count",
    DROP COLUMN "indexed_file_count",
    DROP COLUMN "aborted_file_count",
    DROP COLUMN "skipped_file_count",
    DROP COLUMN "symbol_count",
    DROP COLUMN "edge_count",
    DROP COLUMN "symbol_edge_count",
    DROP COLUMN "semantic_project_count",
    DROP COLUMN "semantic_failed_project_count",
    DROP COLUMN "diagnostic_count",
    DROP COLUMN "duration_ms",
    DROP COLUMN "error_code",
    DROP COLUMN "error_message",
    DROP COLUMN "started_at",
    DROP COLUMN "completed_at";

-- CheckConstraints
ALTER TABLE "repository_indexes"
    ADD CONSTRAINT "chk_repository_index_gen_counter" CHECK ("generation_counter" >= 0),
    ADD CONSTRAINT "chk_repository_index_current_gen" CHECK (
      ("current_generation_index_id" IS NULL AND "current_generation" IS NULL)
      OR ("current_generation_index_id" = "id" AND "current_generation" IS NOT NULL)
    );

ALTER TABLE "repository_index_generations"
    ADD CONSTRAINT "chk_gen_number_positive" CHECK ("generation" >= 1),
    ADD CONSTRAINT "chk_gen_queued_outbox_event" CHECK (
      ("status" = 'QUEUED' AND "queued_outbox_event_id" IS NOT NULL)
      OR ("status" <> 'QUEUED' AND "queued_outbox_event_id" IS NULL)
    ),
    ADD CONSTRAINT "chk_gen_purge_started_at" CHECK (
      ("retention_status" = 'RETAINED' AND "purge_started_at" IS NULL)
      OR ("retention_status" = 'PURGING' AND "purge_started_at" IS NOT NULL AND "status" IN ('COMPLETED', 'FAILED', 'CANCELLED'))
    ),
    ADD CONSTRAINT "chk_gen_semantic_counts_non_negative" CHECK (
      "eligible_file_count" >= 0
      AND "indexed_file_count" >= 0
      AND "aborted_file_count" >= 0
      AND "skipped_file_count" >= 0
      AND "symbol_count" >= 0
      AND "edge_count" >= 0
      AND "symbol_edge_count" >= 0
      AND "semantic_project_count" >= 0
      AND "semantic_failed_project_count" >= 0
      AND "diagnostic_count" >= 0
    );

-- Terminal immutability & retention transition trigger
CREATE OR REPLACE FUNCTION fn_enforce_repository_index_generation_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."retention_status" = 'PURGING' AND NEW."retention_status" <> 'PURGING' THEN
    RAISE EXCEPTION 'Cannot transition RepositoryIndexGeneration % from PURGING to %', OLD."id", NEW."retention_status";
  END IF;

  IF OLD."retention_status" = 'PURGING' AND NEW."purge_started_at" IS DISTINCT FROM OLD."purge_started_at" THEN
    RAISE EXCEPTION 'Cannot modify purge_started_at once RepositoryIndexGeneration % is PURGING', OLD."id";
  END IF;

  IF OLD."status" IN ('COMPLETED', 'FAILED', 'CANCELLED') THEN
    IF NEW."id" IS DISTINCT FROM OLD."id"
      OR NEW."index_id" IS DISTINCT FROM OLD."index_id"
      OR NEW."generation" IS DISTINCT FROM OLD."generation"
      OR NEW."inventory_id" IS DISTINCT FROM OLD."inventory_id"
      OR NEW."revision_id" IS DISTINCT FROM OLD."revision_id"
      OR NEW."status" IS DISTINCT FROM OLD."status"
      OR NEW."attempt_count" IS DISTINCT FROM OLD."attempt_count"
      OR NEW."claim_token" IS DISTINCT FROM OLD."claim_token"
      OR NEW."lease_expires_at" IS DISTINCT FROM OLD."lease_expires_at"
      OR NEW."queued_outbox_event_id" IS DISTINCT FROM OLD."queued_outbox_event_id"
      OR NEW."superseded_from_generation" IS DISTINCT FROM OLD."superseded_from_generation"
      OR NEW."effective_version_hash" IS DISTINCT FROM OLD."effective_version_hash"
      OR NEW."structural_version_hash" IS DISTINCT FROM OLD."structural_version_hash"
      OR NEW."semantic_version_hash" IS DISTINCT FROM OLD."semantic_version_hash"
      OR NEW."semantic_status" IS DISTINCT FROM OLD."semantic_status"
      OR NEW."semantic_failure_reason" IS DISTINCT FROM OLD."semantic_failure_reason"
      OR NEW."eligible_file_count" IS DISTINCT FROM OLD."eligible_file_count"
      OR NEW."indexed_file_count" IS DISTINCT FROM OLD."indexed_file_count"
      OR NEW."aborted_file_count" IS DISTINCT FROM OLD."aborted_file_count"
      OR NEW."skipped_file_count" IS DISTINCT FROM OLD."skipped_file_count"
      OR NEW."symbol_count" IS DISTINCT FROM OLD."symbol_count"
      OR NEW."edge_count" IS DISTINCT FROM OLD."edge_count"
      OR NEW."symbol_edge_count" IS DISTINCT FROM OLD."symbol_edge_count"
      OR NEW."semantic_project_count" IS DISTINCT FROM OLD."semantic_project_count"
      OR NEW."semantic_failed_project_count" IS DISTINCT FROM OLD."semantic_failed_project_count"
      OR NEW."diagnostic_count" IS DISTINCT FROM OLD."diagnostic_count"
      OR NEW."duration_ms" IS DISTINCT FROM OLD."duration_ms"
      OR NEW."error_code" IS DISTINCT FROM OLD."error_code"
      OR NEW."error_message" IS DISTINCT FROM OLD."error_message"
      OR NEW."started_at" IS DISTINCT FROM OLD."started_at"
      OR NEW."completed_at" IS DISTINCT FROM OLD."completed_at"
      OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
    THEN
      RAISE EXCEPTION 'Cannot mutate immutable terminal RepositoryIndexGeneration % (status=%)', OLD."id", OLD."status";
    END IF;
    RETURN NEW;
  END IF;

  -- Non-terminal state machine enforcement
  IF OLD."status" = 'PENDING' AND NEW."status" NOT IN ('PENDING', 'QUEUED', 'CANCELLED', 'FAILED') THEN
    RAISE EXCEPTION 'Invalid RepositoryIndexGeneration transition % -> %', OLD."status", NEW."status";
  ELSIF OLD."status" = 'QUEUED' AND NEW."status" NOT IN ('QUEUED', 'RUNNING', 'CANCELLED', 'FAILED') THEN
    RAISE EXCEPTION 'Invalid RepositoryIndexGeneration transition % -> %', OLD."status", NEW."status";
  ELSIF OLD."status" = 'RUNNING' AND NEW."status" NOT IN ('RUNNING', 'QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid RepositoryIndexGeneration transition % -> %', OLD."status", NEW."status";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "trg_repository_index_generations_immutable"
BEFORE UPDATE ON "repository_index_generations"
FOR EACH ROW
EXECUTE FUNCTION fn_enforce_repository_index_generation_immutability();

CREATE OR REPLACE FUNCTION fn_guard_repository_index_generation_delete()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."retention_status" <> 'PURGING'
     AND EXISTS (SELECT 1 FROM "repository_indexes" ri WHERE ri."id" = OLD."index_id") THEN
    RAISE EXCEPTION 'Cannot delete RETAINED RepositoryIndexGeneration % directly; transition to PURGING first', OLD."id";
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "trg_repository_index_generations_delete_guard"
BEFORE DELETE ON "repository_index_generations"
FOR EACH ROW
EXECUTE FUNCTION fn_guard_repository_index_generation_delete();
