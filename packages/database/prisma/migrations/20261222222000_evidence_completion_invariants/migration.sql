-- Stage 3.1C-3: Stronger completion invariants for Investigation evidence summary
-- Preserves historical COMPLETED rows while requiring non-null evidence_status,
-- valid 64-hex SHA-256 evidence_build_digest, and validated evidence_exhausted_budgets_json
-- elements on every new transition to COMPLETED.

CREATE OR REPLACE FUNCTION fn_enforce_investigation_lifecycle()
RETURNS TRIGGER AS $$
DECLARE
  v_budget TEXT;
BEGIN
  IF NEW."attempt_count" < OLD."attempt_count" THEN
    RAISE EXCEPTION 'Investigation % attempt_count cannot decrease (% -> %)', OLD."id", OLD."attempt_count", NEW."attempt_count";
  END IF;

  IF NEW."shutdown_requeue_count" < OLD."shutdown_requeue_count" THEN
    RAISE EXCEPTION 'Investigation % shutdown_requeue_count cannot decrease (% -> %)', OLD."id", OLD."shutdown_requeue_count", NEW."shutdown_requeue_count";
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
      OR NEW."shutdown_requeue_count" IS DISTINCT FROM OLD."shutdown_requeue_count"
      OR NEW."claim_token" IS DISTINCT FROM OLD."claim_token"
      OR NEW."lease_expires_at" IS DISTINCT FROM OLD."lease_expires_at"
      OR NEW."queued_outbox_event_id" IS DISTINCT FROM OLD."queued_outbox_event_id"
      OR NEW."error_code" IS DISTINCT FROM OLD."error_code"
      OR NEW."error_message" IS DISTINCT FROM OLD."error_message"
      OR NEW."localization_outcome" IS DISTINCT FROM OLD."localization_outcome"
      OR NEW."localization_truncated" IS DISTINCT FROM OLD."localization_truncated"
      OR NEW."localization_exhausted_budgets_json" IS DISTINCT FROM OLD."localization_exhausted_budgets_json"
      OR NEW."evidence_status" IS DISTINCT FROM OLD."evidence_status"
      OR NEW."evidence_truncated" IS DISTINCT FROM OLD."evidence_truncated"
      OR NEW."evidence_exhausted_budgets_json" IS DISTINCT FROM OLD."evidence_exhausted_budgets_json"
      OR NEW."evidence_build_digest" IS DISTINCT FROM OLD."evidence_build_digest"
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
       OR NEW."localization_truncated" <> false
       OR NEW."evidence_status" IS NOT NULL
       OR NEW."evidence_truncated" <> false
       OR NEW."evidence_build_digest" IS NOT NULL THEN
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
       OR NEW."localization_truncated" <> false
       OR NEW."evidence_status" IS NOT NULL
       OR NEW."evidence_truncated" <> false
       OR NEW."evidence_build_digest" IS NOT NULL THEN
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

    IF OLD."status" <> 'COMPLETED' THEN
      IF NEW."evidence_status" IS NULL
         OR NEW."evidence_build_digest" IS NULL
         OR NEW."evidence_build_digest" !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Transition to COMPLETED requires evidence_status and valid evidence_build_digest for Investigation %', NEW."id";
      END IF;
    END IF;

    IF jsonb_typeof(NEW."localization_exhausted_budgets_json") <> 'array' THEN
      RAISE EXCEPTION 'Invalid localization_exhausted_budgets_json for Investigation %', NEW."id";
    END IF;
    FOR v_budget IN
      SELECT jsonb_array_elements_text(NEW."localization_exhausted_budgets_json")
    LOOP
      IF v_budget NOT IN (
        'GLOBAL_ROUND_TRIP_BUDGET',
        'GLOBAL_ROW_BUDGET',
        'PER_GROUP_ROW_CAP',
        'ANCESTOR_BUDGET_EXHAUSTED'
      ) THEN
        RAISE EXCEPTION 'Invalid exhausted budget value % for Investigation %', v_budget, NEW."id";
      END IF;
    END LOOP;

    IF jsonb_typeof(NEW."evidence_exhausted_budgets_json") <> 'array' THEN
      RAISE EXCEPTION 'Invalid evidence_exhausted_budgets_json for Investigation %', NEW."id";
    END IF;
    FOR v_budget IN
      SELECT jsonb_array_elements_text(NEW."evidence_exhausted_budgets_json")
    LOOP
      IF v_budget NOT IN (
        'MAX_SEEDS_CAP',
        'MAX_EVIDENCE_ITEMS',
        'MAX_EVIDENCE_EDGES',
        'MAX_AMBIGUOUS_SEED_EDGES',
        'MAX_MODULE_EDGES_PER_FILE',
        'MAX_DIAGNOSTICS_PER_FILE',
        'MAX_EVIDENCE_DB_ROUND_TRIPS',
        'MAX_EVIDENCE_PROVENANCE'
      ) THEN
        RAISE EXCEPTION 'Invalid evidence exhausted budget value % for Investigation %', v_budget, NEW."id";
      END IF;
    END LOOP;
  ELSIF NEW."status" IN ('FAILED', 'CANCELLED') THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."localization_outcome" IS NOT NULL
       OR NEW."localization_truncated" <> false
       OR NEW."evidence_status" IS NOT NULL
       OR NEW."evidence_truncated" <> false
       OR NEW."evidence_build_digest" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid terminal failure/cancellation invariants for Investigation %', NEW."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
