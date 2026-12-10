-- Enforce at most one active ingestion per (repository_id, requested_ref)
-- regardless of whether the client provides an idempotency_key.
-- Terminal states (COMPLETED, FAILED, CANCELLED) do not block new requests.
CREATE UNIQUE INDEX IF NOT EXISTS "repository_ingestions_active_repo_ref_key"
ON "repository_ingestions" ("repository_id", "requested_ref")
WHERE "status" IN ('PENDING', 'QUEUED', 'PROCESSING', 'FETCHING', 'SNAPSHOTTING');
