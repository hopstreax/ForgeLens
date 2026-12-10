-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "RepositoryProvider" AS ENUM ('GITHUB', 'GITLAB', 'BITBUCKET', 'GENERIC_GIT');

-- CreateEnum
CREATE TYPE "RepositoryStatus" AS ENUM ('ACTIVE', 'ARCHIVED', 'ERROR');

-- CreateEnum
CREATE TYPE "IngestionStatus" AS ENUM ('PENDING', 'QUEUED', 'PROCESSING', 'FETCHING', 'SNAPSHOTTING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "IndexingStatus" AS ENUM ('PENDING', 'QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "system_metadata" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_metadata_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "repositories" (
    "id" TEXT NOT NULL,
    "canonical_url" TEXT NOT NULL,
    "provider" "RepositoryProvider" NOT NULL,
    "owner" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "default_branch" TEXT,
    "status" "RepositoryStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_revisions" (
    "id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "commit_sha" VARCHAR(40) NOT NULL,
    "requested_ref" TEXT NOT NULL,
    "commit_message" TEXT,
    "author_name" TEXT,
    "author_email" TEXT,
    "committed_at" TIMESTAMP(3),
    "snapshot_status" "IngestionStatus" NOT NULL DEFAULT 'PENDING',
    "snapshot_error" TEXT,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repository_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_ingestions" (
    "id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "revision_id" TEXT,
    "requested_ref" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "status" "IngestionStatus" NOT NULL DEFAULT 'QUEUED',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "error_code" TEXT,
    "error_message" TEXT,
    "placeholder_result" JSONB,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repository_ingestions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMP(3) NOT NULL DEFAULT NOW(),
    "published_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),
    "claimed_by" TEXT,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repository_indexes" (
    "id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "analyzer_version" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "IndexingStatus" NOT NULL DEFAULT 'PENDING',
    "error_code" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repository_indexes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "repositories_canonical_url_key" ON "repositories"("canonical_url");

-- CreateIndex
CREATE INDEX "repositories_status_idx" ON "repositories"("status");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_provider_owner_name_key" ON "repositories"("provider", "owner", "name");

-- CreateIndex
CREATE INDEX "repository_revisions_repository_id_snapshot_status_idx" ON "repository_revisions"("repository_id", "snapshot_status");

-- CreateIndex
CREATE INDEX "repository_revisions_snapshot_status_idx" ON "repository_revisions"("snapshot_status");

-- CreateIndex
CREATE UNIQUE INDEX "repository_revisions_repository_id_commit_sha_key" ON "repository_revisions"("repository_id", "commit_sha");

-- CreateIndex
CREATE INDEX "repository_ingestions_repository_id_requested_ref_status_idx" ON "repository_ingestions"("repository_id", "requested_ref", "status");

-- CreateIndex
CREATE INDEX "repository_ingestions_status_updated_at_idx" ON "repository_ingestions"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "repository_ingestions_repository_id_idempotency_key_key" ON "repository_ingestions"("repository_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "outbox_events_status_available_at_created_at_idx" ON "outbox_events"("status", "available_at", "created_at");

-- CreateIndex
CREATE INDEX "outbox_events_aggregate_type_aggregate_id_idx" ON "outbox_events"("aggregate_type", "aggregate_id");

-- CreateIndex
CREATE UNIQUE INDEX "repository_indexes_idempotency_key_key" ON "repository_indexes"("idempotency_key");

-- CreateIndex
CREATE INDEX "repository_indexes_revision_id_status_idx" ON "repository_indexes"("revision_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "repository_indexes_revision_id_analyzer_version_key" ON "repository_indexes"("revision_id", "analyzer_version");

-- AddForeignKey
ALTER TABLE "repository_revisions" ADD CONSTRAINT "repository_revisions_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_ingestions" ADD CONSTRAINT "repository_ingestions_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_ingestions" ADD CONSTRAINT "repository_ingestions_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "repository_revisions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repository_indexes" ADD CONSTRAINT "repository_indexes_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "repository_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
