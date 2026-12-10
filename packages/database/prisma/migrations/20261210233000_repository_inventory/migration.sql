-- CreateEnum
CREATE TYPE "InventoryStatus" AS ENUM ('PENDING', 'QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "GitObjectType" AS ENUM ('BLOB', 'COMMIT');

-- CreateEnum
CREATE TYPE "InventoryFileCategory" AS ENUM ('SOURCE', 'TEST', 'CONFIG', 'DOCUMENTATION', 'BUILD_TOOLING', 'GENERATED', 'VENDORED', 'BINARY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "InventoryExclusionReason" AS ENUM ('SYMLINK', 'SUBMODULE', 'IGNORED_DIRECTORY', 'GENERATED_FILE', 'VENDORED_FILE', 'BINARY_FILE', 'OVERSIZED_FILE');

-- CreateTable
CREATE TABLE "repository_inventories" (
    "id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "inventory_version" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "InventoryStatus" NOT NULL DEFAULT 'QUEUED',
    "generation" INTEGER NOT NULL DEFAULT 1,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "discovered_count" INTEGER NOT NULL DEFAULT 0,
    "eligible_count" INTEGER NOT NULL DEFAULT 0,
    "excluded_count" INTEGER NOT NULL DEFAULT 0,
    "total_eligible_bytes" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER,
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repository_inventories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_inventory_files" (
    "id" TEXT NOT NULL,
    "inventory_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "path" TEXT NOT NULL,
    "object_sha" VARCHAR(64) NOT NULL,
    "object_type" "GitObjectType" NOT NULL,
    "file_mode" VARCHAR(16) NOT NULL,
    "size_bytes" INTEGER,
    "is_executable" BOOLEAN NOT NULL DEFAULT false,
    "language" TEXT,
    "category" "InventoryFileCategory" NOT NULL,
    "included" BOOLEAN NOT NULL,
    "exclusion_reason" "InventoryExclusionReason",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_inventory_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repository_inventories_idempotency_key_key" ON "repository_inventories"("idempotency_key");

-- CreateIndex
CREATE INDEX "repository_inventories_revision_id_status_idx" ON "repository_inventories"("revision_id", "status");

-- CreateIndex
CREATE INDEX "repository_inventories_status_lease_expires_at_idx" ON "repository_inventories"("status", "lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "repository_inventories_revision_id_inventory_version_key" ON "repository_inventories"("revision_id", "inventory_version");

-- CreateIndex
CREATE INDEX "repository_inventory_files_inventory_id_included_category_idx" ON "repository_inventory_files"("inventory_id", "included", "category");

-- CreateIndex
CREATE UNIQUE INDEX "repository_inventory_files_inventory_id_generation_path_key" ON "repository_inventory_files"("inventory_id", "generation", "path");

-- AddForeignKey
ALTER TABLE "repository_inventories" ADD CONSTRAINT "repository_inventories_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "repository_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_inventory_files" ADD CONSTRAINT "repository_inventory_files_inventory_id_fkey" FOREIGN KEY ("inventory_id") REFERENCES "repository_inventories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
