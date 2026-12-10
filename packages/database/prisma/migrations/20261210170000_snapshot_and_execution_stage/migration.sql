-- CreateEnum
CREATE TYPE "IngestionExecutionStage" AS ENUM ('RESOLVING_REF', 'FETCHING', 'VERIFYING_SNAPSHOT');

-- CreateEnum
CREATE TYPE "SnapshotStatus" AS ENUM ('PENDING', 'FETCHING', 'VERIFIED', 'FAILED');

-- AlterTable
ALTER TABLE "repository_ingestions" ADD COLUMN "execution_stage" "IngestionExecutionStage";

-- CreateTable
CREATE TABLE "repository_snapshots" (
    "id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "status" "SnapshotStatus" NOT NULL DEFAULT 'PENDING',
    "storage_key" TEXT NOT NULL,
    "object_format" TEXT NOT NULL DEFAULT 'sha1',
    "verified_at" TIMESTAMP(3),
    "error_code" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repository_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repository_snapshots_revision_id_key" ON "repository_snapshots"("revision_id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_snapshots_storage_key_key" ON "repository_snapshots"("storage_key");

-- CreateIndex
CREATE INDEX "repository_snapshots_status_idx" ON "repository_snapshots"("status");

-- AddForeignKey
ALTER TABLE "repository_snapshots" ADD CONSTRAINT "repository_snapshots_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "repository_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
