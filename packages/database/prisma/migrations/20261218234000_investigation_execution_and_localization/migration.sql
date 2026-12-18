-- CreateEnum
CREATE TYPE "LocalizationMatchKind" AS ENUM ('FILE_LINE_HIT', 'EXACT_PATH', 'PATH_SUFFIX', 'QUALIFIED_NAME', 'EXACT_SYMBOL');

-- AlterTable
ALTER TABLE "investigations"
    ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "claim_token" TEXT,
    ADD COLUMN "lease_expires_at" TIMESTAMP(3),
    ADD COLUMN "queued_outbox_event_id" TEXT,
    ADD COLUMN "error_code" TEXT,
    ADD COLUMN "error_message" TEXT,
    ADD COLUMN "started_at" TIMESTAMP(3),
    ADD COLUMN "completed_at" TIMESTAMP(3),
    ADD COLUMN "duration_ms" INTEGER;

-- CreateTable
CREATE TABLE "investigation_localizations" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "symptom_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "symbol_id" VARCHAR(64),
    "localization_key" VARCHAR(64) NOT NULL,
    "file_path" TEXT NOT NULL,
    "start_line" INTEGER,
    "start_column" INTEGER,
    "match_kind" "LocalizationMatchKind" NOT NULL,
    "score" INTEGER NOT NULL,
    "matched_token" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_localizations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "investigations_id_index_id_generation_key" ON "investigations"("id", "index_id", "generation");
CREATE INDEX "investigations_status_lease_expires_at_idx" ON "investigations"("status", "lease_expires_at");
CREATE UNIQUE INDEX "investigation_symptoms_investigation_id_id_key" ON "investigation_symptoms"("investigation_id", "id");
CREATE UNIQUE INDEX "investigation_localizations_investigation_id_localization_key_key" ON "investigation_localizations"("investigation_id", "localization_key");
CREATE INDEX "investigation_localizations_investigation_id_score_idx" ON "investigation_localizations"("investigation_id", "score");
CREATE INDEX "investigation_localizations_symptom_id_score_idx" ON "investigation_localizations"("symptom_id", "score");
CREATE INDEX "investigation_localizations_index_id_generation_symbol_id_idx" ON "investigation_localizations"("index_id", "generation", "symbol_id");

-- AddForeignKey
ALTER TABLE "investigation_localizations" ADD CONSTRAINT "investigation_localizations_investigation_id_index_id_gene_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation") REFERENCES "investigations"("id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "investigation_localizations" ADD CONSTRAINT "investigation_localizations_investigation_id_symptom_id_fkey" FOREIGN KEY ("investigation_id", "symptom_id") REFERENCES "investigation_symptoms"("investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "investigation_localizations" ADD CONSTRAINT "investigation_localizations_index_id_generation_symbol_id_fkey" FOREIGN KEY ("index_id", "generation", "symbol_id") REFERENCES "repository_symbols"("index_id", "generation", "symbol_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Backfill queued_outbox_event_id for any existing QUEUED investigations, always ensuring a real OutboxEvent exists.
DO $$
DECLARE
  rec RECORD;
  v_event_id TEXT;
BEGIN
  FOR rec IN
    SELECT "id", "repository_id", "revision_id", "index_id", "generation_id", "generation"
    FROM "investigations"
    WHERE "status" = 'QUEUED'
  LOOP
    SELECT oe."id"
    INTO v_event_id
    FROM "outbox_events" oe
    WHERE oe."aggregate_type" = 'Investigation'
      AND oe."aggregate_id" = rec."id"
      AND oe."event_type" = 'investigation.requested.v1'
      AND oe."status" IN ('PENDING', 'PROCESSING')
    ORDER BY oe."created_at" DESC
    LIMIT 1;

    IF v_event_id IS NULL THEN
      v_event_id := gen_random_uuid()::text;
      INSERT INTO "outbox_events" (
        "id",
        "event_type",
        "aggregate_type",
        "aggregate_id",
        "payload",
        "status"
      ) VALUES (
        v_event_id,
        'investigation.requested.v1',
        'Investigation',
        rec."id",
        jsonb_build_object(
          'schemaVersion', 'v1',
          'investigationId', rec."id",
          'repositoryId', rec."repository_id",
          'revisionId', rec."revision_id",
          'indexId', rec."index_id",
          'generationId', rec."generation_id",
          'generation', rec."generation"
        ),
        'PENDING'
      );
    END IF;

    UPDATE "investigations"
    SET "queued_outbox_event_id" = v_event_id
    WHERE "id" = rec."id";
  END LOOP;
END $$;

-- CheckConstraints
ALTER TABLE "investigations"
    ADD CONSTRAINT "chk_investigation_attempt_count_nonneg" CHECK ("attempt_count" >= 0),
    ADD CONSTRAINT "chk_investigation_queued_outbox_event" CHECK (
      ("status" = 'QUEUED' AND "queued_outbox_event_id" IS NOT NULL)
      OR ("status" <> 'QUEUED' AND "queued_outbox_event_id" IS NULL)
    ),
    ADD CONSTRAINT "chk_investigation_running_claim" CHECK (
      ("status" = 'RUNNING' AND "claim_token" IS NOT NULL AND btrim("claim_token") <> '' AND "lease_expires_at" IS NOT NULL AND "attempt_count" >= 1 AND "started_at" IS NOT NULL AND "completed_at" IS NULL)
      OR ("status" <> 'RUNNING' AND "claim_token" IS NULL AND "lease_expires_at" IS NULL)
    ),
    ADD CONSTRAINT "chk_investigation_terminal_completed_at" CHECK (
      ("status" IN ('COMPLETED', 'FAILED', 'CANCELLED') AND "completed_at" IS NOT NULL)
      OR ("status" IN ('QUEUED', 'RUNNING') AND "completed_at" IS NULL)
    ),
    ADD CONSTRAINT "chk_investigation_completed_no_error" CHECK (
      "status" <> 'COMPLETED' OR ("error_code" IS NULL AND "error_message" IS NULL)
    );

ALTER TABLE "investigation_localizations"
    ADD CONSTRAINT "chk_localization_score_nonneg" CHECK ("score" >= 0),
    ADD CONSTRAINT "chk_localization_key_hex" CHECK ("localization_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_localization_file_path_nonempty" CHECK (btrim("file_path") <> ''),
    ADD CONSTRAINT "chk_localization_matched_token_nonempty" CHECK (btrim("matched_token") <> ''),
    ADD CONSTRAINT "chk_localization_start_line_pos" CHECK ("start_line" IS NULL OR "start_line" >= 1),
    ADD CONSTRAINT "chk_localization_start_col_pos" CHECK ("start_column" IS NULL OR "start_column" >= 1);

-- Lifecycle trigger enforcing state transitions, terminal immutability, and per-state invariants on investigations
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
       OR NEW."completed_at" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid QUEUED state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" = 'RUNNING' THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NULL
       OR btrim(NEW."claim_token") = ''
       OR NEW."lease_expires_at" IS NULL
       OR NEW."attempt_count" < 1
       OR NEW."started_at" IS NULL
       OR NEW."completed_at" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid RUNNING state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" = 'COMPLETED' THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."error_code" IS NOT NULL
       OR NEW."error_message" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid COMPLETED state invariants for Investigation %', NEW."id";
    END IF;
  ELSIF NEW."status" IN ('FAILED', 'CANCELLED') THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL THEN
      RAISE EXCEPTION 'Invalid terminal state invariants for Investigation % (status=%)', NEW."id", NEW."status";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "trg_investigations_lifecycle"
BEFORE UPDATE ON "investigations"
FOR EACH ROW
EXECUTE FUNCTION fn_enforce_investigation_lifecycle();
