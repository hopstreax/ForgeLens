-- CreateEnum
CREATE TYPE "LocalizationOutcome" AS ENUM ('EXACT', 'AMBIGUOUS', 'FILE_ONLY', 'UNLOCALIZED');
CREATE TYPE "LocalizationCertainty" AS ENUM ('EXACT', 'AMBIGUOUS', 'FILE_ONLY');
CREATE TYPE "LocalizationAmbiguityReason" AS ENUM (
  'MULTIPLE_FILES_MATCH_SUFFIX',
  'MULTIPLE_SYMBOLS_MATCH_QUALIFIED_NAME',
  'MULTIPLE_SYMBOLS_MATCH_NAME',
  'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS',
  'RETRIEVAL_BUDGET_EXHAUSTED'
);

-- AlterTable investigations
ALTER TABLE "investigations"
    ADD COLUMN "localization_outcome" "LocalizationOutcome",
    ADD COLUMN "localization_truncated" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "localization_exhausted_budgets_json" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- AlterTable investigation_localizations
ALTER TABLE "investigation_localizations"
    ADD COLUMN "certainty" "LocalizationCertainty" NOT NULL DEFAULT 'EXACT',
    ADD COLUMN "ambiguity_reason" "LocalizationAmbiguityReason",
    ADD COLUMN "truncated" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "evidence_group_ids_json" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Remove temporary default on certainty (callers must supply explicit certainty)
ALTER TABLE "investigation_localizations"
    ALTER COLUMN "certainty" DROP DEFAULT;

-- Backfill any pre-existing COMPLETED investigations conservatively before adding CHECK constraints
UPDATE "investigations" i
SET "localization_outcome" = CASE
  WHEN EXISTS (
    SELECT 1 FROM "investigation_localizations" il WHERE il."investigation_id" = i."id"
  ) THEN 'AMBIGUOUS'::"LocalizationOutcome"
  ELSE 'UNLOCALIZED'::"LocalizationOutcome"
END
WHERE i."status" = 'COMPLETED' AND i."localization_outcome" IS NULL;

-- Backfill any pre-existing investigation_localizations rows with legacy provenance
UPDATE "investigation_localizations"
SET "evidence_group_ids_json" = jsonb_build_array("symptom_id" || '::LEGACY::' || "matched_token")
WHERE jsonb_array_length("evidence_group_ids_json") = 0;

-- CheckConstraints on investigations
ALTER TABLE "investigations"
    ADD CONSTRAINT "chk_investigation_completed_localization_outcome" CHECK (
      ("status" = 'COMPLETED' AND "localization_outcome" IS NOT NULL)
      OR ("status" <> 'COMPLETED' AND "localization_outcome" IS NULL AND "localization_truncated" = false)
    ),
    ADD CONSTRAINT "chk_investigation_exhausted_budgets_array" CHECK (
      jsonb_typeof("localization_exhausted_budgets_json") = 'array'
      AND (
        ("localization_truncated" = false AND jsonb_array_length("localization_exhausted_budgets_json") = 0)
        OR ("localization_truncated" = true AND jsonb_array_length("localization_exhausted_budgets_json") >= 1)
      )
    );

-- CheckConstraints on investigation_localizations
ALTER TABLE "investigation_localizations"
    ADD CONSTRAINT "chk_localization_certainty_ambiguity_reason" CHECK (
      ("certainty" = 'AMBIGUOUS' AND "ambiguity_reason" IS NOT NULL)
      OR ("certainty" <> 'AMBIGUOUS' AND "ambiguity_reason" IS NULL)
    ),
    ADD CONSTRAINT "chk_localization_evidence_group_ids_array" CHECK (
      jsonb_typeof("evidence_group_ids_json") = 'array'
      AND jsonb_array_length("evidence_group_ids_json") >= 1
    );

-- Update lifecycle trigger to protect localization outcome, truncation, and exhausted budgets
CREATE OR REPLACE FUNCTION fn_enforce_investigation_lifecycle()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."attempt_count" < OLD."attempt_count" THEN
    RAISE EXCEPTION 'Investigation % attempt_count cannot decrease (% -> %)', OLD."id", OLD."attempt_count", NEW."attempt_count";
  END IF;

  IF OLD."status" IN ('COMPLETED', 'FAILED', 'CANCELLED') THEN
    IF NEW."id" IS DISTINCT FROM OLD."id"
      OR NEW."repository_id" IS DISTINCT FROM OLD."repository_id"
      OR NEW."revision_id" IS DISTINCT FROM OLD."revision_id"
      OR NEW."index_id" IS DISTINCT FROM OLD."index_id"
      OR NEW."generation_id" IS DISTINCT FROM OLD."generation_id"
      OR NEW."generation" IS DISTINCT FROM OLD."generation"
      OR NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key"
      OR NEW."request_digest" IS DISTINCT FROM OLD."request_digest"
      OR NEW."bug_report" IS DISTINCT FROM OLD."bug_report"
      OR NEW."status" IS DISTINCT FROM OLD."status"
      OR NEW."attempt_count" IS DISTINCT FROM OLD."attempt_count"
      OR NEW."claim_token" IS DISTINCT FROM OLD."claim_token"
      OR NEW."lease_expires_at" IS DISTINCT FROM OLD."lease_expires_at"
      OR NEW."queued_outbox_event_id" IS DISTINCT FROM OLD."queued_outbox_event_id"
      OR NEW."error_code" IS DISTINCT FROM OLD."error_code"
      OR NEW."error_message" IS DISTINCT FROM OLD."error_message"
      OR NEW."localization_outcome" IS DISTINCT FROM OLD."localization_outcome"
      OR NEW."localization_truncated" IS DISTINCT FROM OLD."localization_truncated"
      OR NEW."localization_exhausted_budgets_json" IS DISTINCT FROM OLD."localization_exhausted_budgets_json"
      OR NEW."started_at" IS DISTINCT FROM OLD."started_at"
      OR NEW."completed_at" IS DISTINCT FROM OLD."completed_at"
      OR NEW."duration_ms" IS DISTINCT FROM OLD."duration_ms"
      OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
    THEN
      RAISE EXCEPTION 'Cannot mutate immutable terminal Investigation % (status=%)', OLD."id", OLD."status";
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."status" = 'QUEUED' AND NEW."status" NOT IN ('QUEUED', 'RUNNING', 'CANCELLED', 'FAILED') THEN
    RAISE EXCEPTION 'Invalid Investigation transition % -> %', OLD."status", NEW."status";
  ELSIF OLD."status" = 'RUNNING' AND NEW."status" NOT IN ('RUNNING', 'QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid Investigation transition % -> %', OLD."status", NEW."status";
  END IF;

  IF NEW."status" = 'QUEUED' THEN
    IF NEW."queued_outbox_event_id" IS NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NOT NULL
       OR NEW."localization_outcome" IS NOT NULL
       OR NEW."localization_truncated" <> false THEN
      RAISE EXCEPTION 'Invalid QUEUED state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" = 'RUNNING' THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NULL
       OR btrim(NEW."claim_token") = ''
       OR NEW."lease_expires_at" IS NULL
       OR NEW."attempt_count" < 1
       OR NEW."started_at" IS NULL
       OR NEW."completed_at" IS NOT NULL
       OR NEW."localization_outcome" IS NOT NULL
       OR NEW."localization_truncated" <> false THEN
      RAISE EXCEPTION 'Invalid RUNNING state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" = 'COMPLETED' THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."error_code" IS NOT NULL
       OR NEW."error_message" IS NOT NULL
       OR NEW."localization_outcome" IS NULL THEN
      RAISE EXCEPTION 'Invalid COMPLETED state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" IN ('FAILED', 'CANCELLED') THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."localization_outcome" IS NOT NULL
       OR NEW."localization_truncated" <> false THEN
      RAISE EXCEPTION 'Invalid terminal failure/cancellation invariants for Investigation %', NEW."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
