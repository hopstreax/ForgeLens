-- CreateEnum
CREATE TYPE "IndexSemanticStatus" AS ENUM ('FULL', 'DEGRADED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "IndexBatchStatus" AS ENUM ('COMPLETED');

-- CreateEnum
CREATE TYPE "IndexFileOutcomeStatus" AS ENUM ('INDEXED', 'ABORTED', 'SKIPPED_UNSUPPORTED', 'SKIPPED_ENCODING', 'FAILED_BLOB');

-- CreateEnum
CREATE TYPE "SupportedSourceLanguage" AS ENUM ('typescript', 'tsx', 'javascript', 'jsx');

-- CreateEnum
CREATE TYPE "SymbolKind" AS ENUM ('FUNCTION', 'CLASS', 'METHOD', 'INTERFACE', 'TYPE_ALIAS', 'ENUM', 'ENUM_MEMBER', 'VARIABLE', 'CONSTANT', 'NAMESPACE', 'PROPERTY');

-- CreateEnum
CREATE TYPE "SymbolVisibility" AS ENUM ('PUBLIC', 'PROTECTED', 'PRIVATE', 'INTERNAL');

-- CreateEnum
CREATE TYPE "SyntaxSource" AS ENUM ('TREE_SITTER');

-- CreateEnum
CREATE TYPE "SemanticSource" AS ENUM ('TS_COMPILER_API');

-- CreateEnum
CREATE TYPE "ModuleEdgeKind" AS ENUM ('STATIC_IMPORT', 'NAMED_IMPORT', 'DEFAULT_IMPORT', 'NAMESPACE_IMPORT', 'RE_EXPORT', 'EXPORT_DECLARATION', 'DYNAMIC_IMPORT', 'COMMONJS_REQUIRE');

-- CreateEnum
CREATE TYPE "ModuleResolutionStatus" AS ENUM ('RESOLVED_INTERNAL', 'EXTERNAL_PACKAGE', 'UNRESOLVED', 'DYNAMIC_EXPRESSION', 'NOT_APPLICABLE');

-- CreateEnum
CREATE TYPE "DiagnosticSeverity" AS ENUM ('ERROR', 'WARNING', 'INFO');

-- CreateEnum
CREATE TYPE "DiagnosticSource" AS ENUM ('TREE_SITTER', 'TS_COMPILER_API', 'READER');

-- AlterTable
ALTER TABLE "repository_indexes" ADD COLUMN     "aborted_file_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "attempt_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "claim_token" TEXT,
ADD COLUMN     "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "duration_ms" INTEGER,
ADD COLUMN     "edge_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "effective_version_hash" VARCHAR(64),
ADD COLUMN     "eligible_file_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "indexed_file_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "inventory_id" TEXT NOT NULL,
ADD COLUMN     "lease_expires_at" TIMESTAMP(3),
ADD COLUMN     "semantic_failure_reason" TEXT,
ADD COLUMN     "semantic_status" "IndexSemanticStatus",
ADD COLUMN     "skipped_file_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "symbol_count" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "repository_index_batches" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "batch_index" INTEGER NOT NULL,
    "batch_digest" VARCHAR(64) NOT NULL,
    "file_count" INTEGER NOT NULL DEFAULT 0,
    "symbol_count" INTEGER NOT NULL DEFAULT 0,
    "edge_count" INTEGER NOT NULL DEFAULT 0,
    "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
    "status" "IndexBatchStatus" NOT NULL DEFAULT 'COMPLETED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_index_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_symbols" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "symbol_id" VARCHAR(64) NOT NULL,
    "file_path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fully_qualified_name" TEXT,
    "kind" "SymbolKind" NOT NULL,
    "visibility" "SymbolVisibility",
    "is_exported" BOOLEAN NOT NULL DEFAULT false,
    "is_default_export" BOOLEAN NOT NULL DEFAULT false,
    "parent_symbol_id" VARCHAR(64),
    "overload_index" INTEGER NOT NULL,
    "signature" TEXT,
    "parameters_json" JSONB NOT NULL,
    "return_type" TEXT,
    "start_line" INTEGER NOT NULL,
    "start_column" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "end_column" INTEGER NOT NULL,
    "language" "SupportedSourceLanguage" NOT NULL,
    "syntax_source" "SyntaxSource" NOT NULL,
    "semantic_source" "SemanticSource",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_symbols_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_module_edges" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "edge_kind" "ModuleEdgeKind" NOT NULL,
    "source_path" TEXT NOT NULL,
    "raw_specifier" TEXT,
    "imported_names" TEXT[],
    "resolution_status" "ModuleResolutionStatus" NOT NULL,
    "resolved_target_path" TEXT,
    "start_line" INTEGER NOT NULL,
    "start_column" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "end_column" INTEGER NOT NULL,
    "syntax_source" "SyntaxSource" NOT NULL,
    "semantic_source" "SemanticSource",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_module_edges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_index_file_outcomes" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "path" TEXT NOT NULL,
    "object_sha" VARCHAR(64) NOT NULL,
    "language" "SupportedSourceLanguage",
    "status" "IndexFileOutcomeStatus" NOT NULL,
    "symbol_count" INTEGER NOT NULL DEFAULT 0,
    "edge_count" INTEGER NOT NULL DEFAULT 0,
    "diagnostic_count" INTEGER NOT NULL DEFAULT 0,
    "error_code" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_index_file_outcomes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_index_diagnostics" (
    "id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "file_path" TEXT NOT NULL,
    "severity" "DiagnosticSeverity" NOT NULL,
    "code" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "start_line" INTEGER,
    "start_column" INTEGER,
    "source" "DiagnosticSource" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_index_diagnostics_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "repository_index_batches_index_id_generation_idx" ON "repository_index_batches"("index_id", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "repository_index_batches_index_id_generation_batch_index_key" ON "repository_index_batches"("index_id", "generation", "batch_index");

-- CreateIndex
CREATE INDEX "repository_symbols_index_id_generation_file_path_idx" ON "repository_symbols"("index_id", "generation", "file_path");

-- CreateIndex
CREATE INDEX "repository_symbols_index_id_generation_name_idx" ON "repository_symbols"("index_id", "generation", "name");

-- CreateIndex
CREATE INDEX "repository_symbols_index_id_generation_parent_symbol_id_idx" ON "repository_symbols"("index_id", "generation", "parent_symbol_id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_symbols_index_id_generation_symbol_id_key" ON "repository_symbols"("index_id", "generation", "symbol_id");

-- CreateIndex
CREATE INDEX "repository_module_edges_index_id_generation_source_path_idx" ON "repository_module_edges"("index_id", "generation", "source_path");

-- CreateIndex
CREATE INDEX "repository_module_edges_index_id_generation_resolved_target_idx" ON "repository_module_edges"("index_id", "generation", "resolved_target_path");

-- CreateIndex
CREATE INDEX "repository_index_file_outcomes_index_id_generation_status_idx" ON "repository_index_file_outcomes"("index_id", "generation", "status");

-- CreateIndex
CREATE UNIQUE INDEX "repository_index_file_outcomes_index_id_generation_path_key" ON "repository_index_file_outcomes"("index_id", "generation", "path");

-- CreateIndex
CREATE INDEX "repository_index_diagnostics_index_id_generation_file_path_idx" ON "repository_index_diagnostics"("index_id", "generation", "file_path");

-- CreateIndex
CREATE INDEX "repository_indexes_status_lease_expires_at_idx" ON "repository_indexes"("status", "lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "repository_inventories_id_revision_id_key" ON "repository_inventories"("id", "revision_id");

-- AddForeignKey
ALTER TABLE "repository_indexes" ADD CONSTRAINT "repository_indexes_inventory_id_revision_id_fkey" FOREIGN KEY ("inventory_id", "revision_id") REFERENCES "repository_inventories"("id", "revision_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_index_batches" ADD CONSTRAINT "repository_index_batches_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_symbols" ADD CONSTRAINT "repository_symbols_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_symbols" ADD CONSTRAINT "repository_symbols_index_id_generation_parent_symbol_id_fkey" FOREIGN KEY ("index_id", "generation", "parent_symbol_id") REFERENCES "repository_symbols"("index_id", "generation", "symbol_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "repository_module_edges" ADD CONSTRAINT "repository_module_edges_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_index_file_outcomes" ADD CONSTRAINT "repository_index_file_outcomes_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_index_diagnostics" ADD CONSTRAINT "repository_index_diagnostics_index_id_fkey" FOREIGN KEY ("index_id") REFERENCES "repository_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
