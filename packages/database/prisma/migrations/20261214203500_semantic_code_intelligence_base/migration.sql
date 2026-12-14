-- CreateEnum
CREATE TYPE "SemanticResolutionStatus" AS ENUM ('RESOLVED_INTERNAL', 'RESOLVED_EXTERNAL', 'UNRESOLVED', 'AMBIGUOUS', 'DYNAMIC', 'UNSUPPORTED');

-- CreateEnum
CREATE TYPE "SymbolEdgeKind" AS ENUM ('IMPORTS_SYMBOL', 'RE_EXPORTS_SYMBOL', 'CALLS', 'REFERENCES', 'TYPE_REFERENCES', 'EXTENDS', 'IMPLEMENTS');

-- AlterTable
ALTER TABLE "repository_indexes" ADD COLUMN     "semantic_failed_project_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "semantic_project_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "semantic_version_hash" VARCHAR(64),
ADD COLUMN     "structural_version_hash" VARCHAR(64),
ADD COLUMN     "symbol_edge_count" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "repository_semantic_projects" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "project_key" TEXT NOT NULL,
    "config_path" TEXT,
    "semantic_version_hash" VARCHAR(64) NOT NULL,
    "input_digest" VARCHAR(64) NOT NULL,
    "output_digest" VARCHAR(64) NOT NULL,
    "status" "IndexSemanticStatus" NOT NULL,
    "failure_reason" TEXT,
    "file_count" INTEGER NOT NULL DEFAULT 0,
    "edge_count" INTEGER NOT NULL DEFAULT 0,
    "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_semantic_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_symbol_edges" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "edge_id" VARCHAR(64) NOT NULL,
    "edge_kind" "SymbolEdgeKind" NOT NULL,
    "source_file_path" TEXT NOT NULL,
    "source_symbol_id" VARCHAR(64),
    "target_file_path" TEXT,
    "target_symbol_id" VARCHAR(64),
    "external_package" TEXT,
    "raw_name" TEXT NOT NULL,
    "resolution_status" "SemanticResolutionStatus" NOT NULL,
    "resolution_reason" TEXT,
    "start_line" INTEGER NOT NULL,
    "start_column" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "end_column" INTEGER NOT NULL,
    "semantic_source" "SemanticSource" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_symbol_edges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "repository_semantic_projects_index_id_generation_status_idx" ON "repository_semantic_projects"("index_id", "generation", "status");

-- CreateIndex
CREATE UNIQUE INDEX "repository_semantic_projects_index_id_generation_project_ke_key" ON "repository_semantic_projects"("index_id", "generation", "project_key");

-- CreateIndex
CREATE INDEX "repository_symbol_edges_index_id_generation_source_symbol_i_idx" ON "repository_symbol_edges"("index_id", "generation", "source_symbol_id", "edge_kind");

-- CreateIndex
CREATE INDEX "repository_symbol_edges_index_id_generation_target_symbol_i_idx" ON "repository_symbol_edges"("index_id", "generation", "target_symbol_id", "edge_kind");

-- CreateIndex
CREATE INDEX "repository_symbol_edges_index_id_generation_source_file_pat_idx" ON "repository_symbol_edges"("index_id", "generation", "source_file_path");

-- CreateIndex
CREATE INDEX "repository_symbol_edges_index_id_generation_resolution_stat_idx" ON "repository_symbol_edges"("index_id", "generation", "resolution_status");

-- CreateIndex
CREATE UNIQUE INDEX "repository_symbol_edges_index_id_generation_edge_id_key" ON "repository_symbol_edges"("index_id", "generation", "edge_id");

-- AddForeignKey
ALTER TABLE "repository_semantic_projects" ADD CONSTRAINT "repository_semantic_projects_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_symbol_edges" ADD CONSTRAINT "repository_symbol_edges_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_symbol_edges" ADD CONSTRAINT "repository_symbol_edges_index_id_generation_source_symbol__fkey" FOREIGN KEY ("index_id", "generation", "source_symbol_id") REFERENCES "repository_symbols"("index_id", "generation", "symbol_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "repository_symbol_edges" ADD CONSTRAINT "repository_symbol_edges_index_id_generation_target_symbol__fkey" FOREIGN KEY ("index_id", "generation", "target_symbol_id") REFERENCES "repository_symbols"("index_id", "generation", "symbol_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- CheckConstraints
ALTER TABLE "repository_indexes"
  ADD CONSTRAINT "chk_repository_index_semantic_counts_non_negative"
    CHECK (
      "symbol_edge_count" >= 0
      AND "semantic_project_count" >= 0
      AND "semantic_failed_project_count" >= 0
    );

ALTER TABLE "repository_semantic_projects"
  ADD CONSTRAINT "chk_semantic_project_counts_non_negative"
    CHECK (
      "file_count" >= 0
      AND "edge_count" >= 0
      AND "diagnostic_count" >= 0
      AND "duration_ms" >= 0
    ),
  ADD CONSTRAINT "chk_semantic_project_status_reason"
    CHECK (
      ("status" = 'DEGRADED' AND "failure_reason" IS NOT NULL AND length(btrim("failure_reason")) > 0)
      OR ("status" IN ('FULL', 'SKIPPED') AND "failure_reason" IS NULL)
    );

ALTER TABLE "repository_symbol_edges"
  ADD CONSTRAINT "chk_symbol_edge_internal_target"
    CHECK (
      ("resolution_status" = 'RESOLVED_INTERNAL' AND "target_file_path" IS NOT NULL AND "target_symbol_id" IS NOT NULL)
      OR ("resolution_status" <> 'RESOLVED_INTERNAL' AND "target_file_path" IS NULL AND "target_symbol_id" IS NULL)
    ),
  ADD CONSTRAINT "chk_symbol_edge_external_pkg"
    CHECK (
      ("resolution_status" = 'RESOLVED_EXTERNAL' AND "external_package" IS NOT NULL AND length(btrim("external_package")) > 0)
      OR ("resolution_status" <> 'RESOLVED_EXTERNAL' AND "external_package" IS NULL)
    ),
  ADD CONSTRAINT "chk_symbol_edge_span"
    CHECK (
      "start_line" >= 1
      AND "start_column" >= 1
      AND "end_line" >= 1
      AND "end_column" >= 1
      AND ("end_line" > "start_line" OR ("end_line" = "start_line" AND "end_column" > "start_column"))
    );
