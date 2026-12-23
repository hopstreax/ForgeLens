-- Stage 3.2B-1R: Validated response canonical byte-count invariant
-- Forward-only migration: enforces canonical UTF-8 <= 65,536 bytes via validated_response_bytes
-- while allowing JSONB text formatting overhead up to 81,920 bytes.

-- Preflight: fail closed if any existing run already has validated_response_json without validated_response_bytes
DO $$
DECLARE
  v_existing_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_existing_count
  FROM "investigation_hypothesis_runs"
  WHERE "validated_response_json" IS NOT NULL;
  IF v_existing_count > 0 THEN
    RAISE EXCEPTION 'Preflight failed: % existing hypothesis runs have validated_response_json without validated_response_bytes', v_existing_count;
  END IF;
END $$;

ALTER TABLE "investigation_hypothesis_runs"
    ADD COLUMN "validated_response_bytes" INTEGER;

ALTER TABLE "investigation_hypothesis_runs"
    DROP CONSTRAINT "chk_hyp_run_validated_resp_bounds",
    ADD CONSTRAINT "chk_hyp_run_validated_resp_bounds" CHECK (
      ("validated_response_json" IS NULL AND "validated_response_bytes" IS NULL AND "validated_response_digest" IS NULL)
      OR (
        "validated_response_json" IS NOT NULL
        AND "validated_response_bytes" IS NOT NULL
        AND "validated_response_digest" IS NOT NULL
        AND "validated_response_bytes" >= 2
        AND "validated_response_bytes" <= 65536
        AND jsonb_typeof("validated_response_json") = 'object'
        AND octet_length("validated_response_json"::text) <= 81920
      )
    );

CREATE OR REPLACE FUNCTION fn_enforce_hypothesis_run_lifecycle()
RETURNS TRIGGER AS $$
DECLARE
  v_inv_status TEXT;
  v_inv_digest TEXT;
  v_hyp_count INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status"::text, "evidence_build_digest"
    INTO v_inv_status, v_inv_digest
    FROM "investigations"
    WHERE "id" = NEW."investigation_id";

    IF v_inv_status IS DISTINCT FROM 'COMPLETED' OR v_inv_digest IS DISTINCT FROM NEW."evidence_build_digest" THEN
      RAISE EXCEPTION 'HypothesisRun % requires COMPLETED Investigation % with matching evidence_build_digest', NEW."id", NEW."investigation_id";
    END IF;

    IF NEW."status" <> 'QUEUED' THEN
      RAISE EXCEPTION 'New HypothesisRun % must start in QUEUED status (got %)', NEW."id", NEW."status";
    END IF;

    IF NEW."queued_outbox_event_id" IS NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NOT NULL
       OR NEW."validated_response_digest" IS NOT NULL
       OR NEW."validated_response_bytes" IS NOT NULL
       OR NEW."validated_response_json" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid initial QUEUED state invariants for HypothesisRun %', NEW."id";
    END IF;

    RETURN NEW;
  END IF;

  IF NEW."attempt_count" < OLD."attempt_count" THEN
    RAISE EXCEPTION 'HypothesisRun % attempt_count cannot decrease (% -> %)', OLD."id", OLD."attempt_count", NEW."attempt_count";
  END IF;

  IF NEW."provider_attempt_count" < OLD."provider_attempt_count" THEN
    RAISE EXCEPTION 'HypothesisRun % provider_attempt_count cannot decrease (% -> %)', OLD."id", OLD."provider_attempt_count", NEW."provider_attempt_count";
  END IF;

  IF NEW."shutdown_requeue_count" < OLD."shutdown_requeue_count" THEN
    RAISE EXCEPTION 'HypothesisRun % shutdown_requeue_count cannot decrease (% -> %)', OLD."id", OLD."shutdown_requeue_count", NEW."shutdown_requeue_count";
  END IF;

  IF OLD."status" IN ('COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED') THEN
    IF NEW."id" IS DISTINCT FROM OLD."id"
      OR NEW."investigation_id" IS DISTINCT FROM OLD."investigation_id"
      OR NEW."index_id" IS DISTINCT FROM OLD."index_id"
      OR NEW."generation" IS DISTINCT FROM OLD."generation"
      OR NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key"
      OR NEW."run_digest" IS DISTINCT FROM OLD."run_digest"
      OR NEW."evidence_build_digest" IS DISTINCT FROM OLD."evidence_build_digest"
      OR NEW."status" IS DISTINCT FROM OLD."status"
      OR NEW."attempt_count" IS DISTINCT FROM OLD."attempt_count"
      OR NEW."provider_attempt_count" IS DISTINCT FROM OLD."provider_attempt_count"
      OR NEW."shutdown_requeue_count" IS DISTINCT FROM OLD."shutdown_requeue_count"
      OR NEW."claim_token" IS DISTINCT FROM OLD."claim_token"
      OR NEW."lease_expires_at" IS DISTINCT FROM OLD."lease_expires_at"
      OR NEW."queued_outbox_event_id" IS DISTINCT FROM OLD."queued_outbox_event_id"
      OR NEW."error_code" IS DISTINCT FROM OLD."error_code"
      OR NEW."error_message" IS DISTINCT FROM OLD."error_message"
      OR NEW."model_provider" IS DISTINCT FROM OLD."model_provider"
      OR NEW."model_id" IS DISTINCT FROM OLD."model_id"
      OR NEW."model_params_json" IS DISTINCT FROM OLD."model_params_json"
      OR NEW."prompt_version" IS DISTINCT FROM OLD."prompt_version"
      OR NEW."prompt_hash" IS DISTINCT FROM OLD."prompt_hash"
      OR NEW."output_schema_version" IS DISTINCT FROM OLD."output_schema_version"
      OR NEW."provider_request_id" IS DISTINCT FROM OLD."provider_request_id"
      OR NEW."selection_digest" IS DISTINCT FROM OLD."selection_digest"
      OR NEW."validated_response_digest" IS DISTINCT FROM OLD."validated_response_digest"
      OR NEW."validated_response_bytes" IS DISTINCT FROM OLD."validated_response_bytes"
      OR NEW."validated_response_json" IS DISTINCT FROM OLD."validated_response_json"
      OR NEW."selection_truncated" IS DISTINCT FROM OLD."selection_truncated"
      OR NEW."snippet_truncated" IS DISTINCT FROM OLD."snippet_truncated"
      OR NEW."selected_item_count" IS DISTINCT FROM OLD."selected_item_count"
      OR NEW."selected_edge_count" IS DISTINCT FROM OLD."selected_edge_count"
      OR NEW."selected_snippet_count" IS DISTINCT FROM OLD."selected_snippet_count"
      OR NEW."rejected_claim_count" IS DISTINCT FROM OLD."rejected_claim_count"
      OR NEW."started_at" IS DISTINCT FROM OLD."started_at"
      OR NEW."completed_at" IS DISTINCT FROM OLD."completed_at"
      OR NEW."duration_ms" IS DISTINCT FROM OLD."duration_ms"
      OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
    THEN
      RAISE EXCEPTION 'Cannot mutate immutable terminal HypothesisRun % (status=%)', OLD."id", OLD."status";
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."status" = 'QUEUED' AND NEW."status" NOT IN ('QUEUED', 'RUNNING', 'CANCELLED', 'FAILED') THEN
    RAISE EXCEPTION 'Invalid HypothesisRun transition % -> %', OLD."status", NEW."status";
  ELSIF OLD."status" = 'RUNNING' AND NEW."status" NOT IN ('RUNNING', 'QUEUED', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Invalid HypothesisRun transition % -> %', OLD."status", NEW."status";
  END IF;

  IF NEW."status" = 'QUEUED' THEN
    IF NEW."queued_outbox_event_id" IS NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NOT NULL
       OR NEW."validated_response_digest" IS NOT NULL
       OR NEW."validated_response_bytes" IS NOT NULL
       OR NEW."validated_response_json" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid QUEUED state invariants for HypothesisRun %', NEW."id";
    END IF;
  ELSIF NEW."status" = 'RUNNING' THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NULL
       OR btrim(NEW."claim_token") = ''
       OR NEW."lease_expires_at" IS NULL
       OR NEW."attempt_count" < 1
       OR NEW."started_at" IS NULL
       OR NEW."completed_at" IS NOT NULL
       OR NEW."validated_response_digest" IS NOT NULL
       OR NEW."validated_response_bytes" IS NOT NULL
       OR NEW."validated_response_json" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid RUNNING state invariants for HypothesisRun %', NEW."id";
    END IF;
  ELSIF NEW."status" IN ('COMPLETED', 'PARTIAL') THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."error_code" IS NOT NULL
       OR NEW."error_message" IS NOT NULL
       OR NEW."validated_response_digest" IS NULL
       OR NEW."validated_response_bytes" IS NULL
       OR NEW."validated_response_json" IS NULL THEN
      RAISE EXCEPTION 'Invalid % state invariants for HypothesisRun %', NEW."status", NEW."id";
    END IF;

    IF NEW."status" = 'COMPLETED' AND NEW."rejected_claim_count" > 0 THEN
      RAISE EXCEPTION 'COMPLETED HypothesisRun % cannot have rejected_claim_count > 0', NEW."id";
    END IF;

    SELECT COUNT(*) INTO v_hyp_count
    FROM "investigation_hypotheses"
    WHERE "hypothesis_run_id" = NEW."id";

    IF v_hyp_count < 1 THEN
      RAISE EXCEPTION '% HypothesisRun % requires at least one persisted InvestigationHypothesis', NEW."status", NEW."id";
    END IF;
  ELSIF NEW."status" IN ('FAILED', 'CANCELLED') THEN
    IF NEW."queued_outbox_event_id" IS NOT NULL
       OR NEW."claim_token" IS NOT NULL
       OR NEW."lease_expires_at" IS NOT NULL
       OR NEW."completed_at" IS NULL
       OR NEW."validated_response_digest" IS NOT NULL
       OR NEW."validated_response_bytes" IS NOT NULL
       OR NEW."validated_response_json" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid terminal failure/cancellation invariants for HypothesisRun %', NEW."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
