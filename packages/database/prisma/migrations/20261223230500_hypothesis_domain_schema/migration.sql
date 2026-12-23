-- Stage 3.2B-1: Hypothesis Domain Schema and Database Invariants

-- Preflight: fail closed if investigation_evidence_edges has unexpected duplicate (investigation_id, id)
DO $$
DECLARE
  v_dup_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT "investigation_id", "id"
    FROM "investigation_evidence_edges"
    GROUP BY "investigation_id", "id"
    HAVING COUNT(*) > 1
  ) dup;
  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Preflight failed: % duplicate (investigation_id, id) pairs in investigation_evidence_edges', v_dup_count;
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "HypothesisRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED');
CREATE TYPE "HypothesisEvidenceStance" AS ENUM ('SUPPORTING', 'CONTRADICTING', 'CONTEXTUAL');
CREATE TYPE "HypothesisConfidenceLabel" AS ENUM ('HIGH', 'MEDIUM', 'LOW', 'SPECULATIVE');
CREATE TYPE "HypothesisGroundingStatus" AS ENUM ('WEAKLY_GROUNDED', 'PARTIALLY_GROUNDED', 'FULLY_GROUNDED');
CREATE TYPE "HypothesisSymptomAttributionKind" AS ENUM ('DIRECT_PROVENANCE', 'INDIRECT_EVIDENCE_SUPPORTED', 'MODEL_CLAIMED_UNVERIFIED');

-- Composite unique index on investigation_evidence_edges for investigation-scoped edge links
CREATE UNIQUE INDEX "investigation_evidence_edges_investigation_id_id_key" ON "investigation_evidence_edges"("investigation_id", "id");

-- CreateTable investigation_hypothesis_runs
CREATE TABLE "investigation_hypothesis_runs" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "run_digest" VARCHAR(64) NOT NULL,
    "evidence_build_digest" VARCHAR(64) NOT NULL,
    "status" "HypothesisRunStatus" NOT NULL DEFAULT 'QUEUED',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "provider_attempt_count" INTEGER NOT NULL DEFAULT 0,
    "shutdown_requeue_count" INTEGER NOT NULL DEFAULT 0,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "queued_outbox_event_id" TEXT,
    "error_code" TEXT,
    "error_message" TEXT,
    "model_provider" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "model_params_json" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "prompt_version" TEXT NOT NULL,
    "prompt_hash" VARCHAR(64) NOT NULL,
    "output_schema_version" TEXT NOT NULL,
    "provider_request_id" TEXT,
    "selection_digest" VARCHAR(64) NOT NULL,
    "validated_response_digest" VARCHAR(64),
    "validated_response_json" JSONB,
    "selection_truncated" BOOLEAN NOT NULL DEFAULT false,
    "snippet_truncated" BOOLEAN NOT NULL DEFAULT false,
    "selected_item_count" INTEGER NOT NULL DEFAULT 0,
    "selected_edge_count" INTEGER NOT NULL DEFAULT 0,
    "selected_snippet_count" INTEGER NOT NULL DEFAULT 0,
    "rejected_claim_count" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_runs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_runs_investigation_id_idempotency__key" ON "investigation_hypothesis_runs"("investigation_id", "idempotency_key");
CREATE UNIQUE INDEX "investigation_hypothesis_runs_id_investigation_id_index_id__key" ON "investigation_hypothesis_runs"("id", "investigation_id", "index_id", "generation");
CREATE INDEX "investigation_hypothesis_runs_investigation_id_created_at_idx" ON "investigation_hypothesis_runs"("investigation_id", "created_at");
CREATE INDEX "investigation_hypothesis_runs_status_lease_expires_at_idx" ON "investigation_hypothesis_runs"("status", "lease_expires_at");

ALTER TABLE "investigation_hypothesis_runs"
    ADD CONSTRAINT "investigation_hypothesis_runs_investigation_id_index_id_ge_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation") REFERENCES "investigations"("id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "chk_hyp_run_idempotency_nonempty" CHECK (btrim("idempotency_key") <> ''),
    ADD CONSTRAINT "chk_hyp_run_digest_hex" CHECK ("run_digest" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_run_ev_digest_hex" CHECK ("evidence_build_digest" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_run_prompt_hash_hex" CHECK ("prompt_hash" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_run_selection_digest_hex" CHECK ("selection_digest" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_run_resp_digest_hex" CHECK ("validated_response_digest" IS NULL OR "validated_response_digest" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_run_model_nonempty" CHECK (btrim("model_provider") <> '' AND btrim("model_id") <> '' AND btrim("prompt_version") <> '' AND btrim("output_schema_version") <> ''),
    ADD CONSTRAINT "chk_hyp_run_counters_bounds" CHECK ("attempt_count" >= 0 AND "attempt_count" <= 3 AND "provider_attempt_count" >= 0 AND "shutdown_requeue_count" >= 0 AND "shutdown_requeue_count" <= 3),
    ADD CONSTRAINT "chk_hyp_run_counts_nonneg" CHECK ("selected_item_count" >= 0 AND "selected_edge_count" >= 0 AND "selected_snippet_count" >= 0 AND "rejected_claim_count" >= 0),
    ADD CONSTRAINT "chk_hyp_run_model_params_obj" CHECK (jsonb_typeof("model_params_json") = 'object'),
    ADD CONSTRAINT "chk_hyp_run_validated_resp_bounds" CHECK ("validated_response_json" IS NULL OR (jsonb_typeof("validated_response_json") = 'object' AND octet_length("validated_response_json"::text) <= 65536));

-- CreateTable investigation_hypothesis_snippets
CREATE TABLE "investigation_hypothesis_snippets" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "snippet_key" VARCHAR(64) NOT NULL,
    "alias" VARCHAR(16) NOT NULL,
    "file_path" TEXT NOT NULL,
    "object_sha" VARCHAR(64) NOT NULL,
    "commit_sha" VARCHAR(40) NOT NULL,
    "start_line" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "snippet_sha256" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_snippets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_snippets_hypothesis_run_id_snippet_key" ON "investigation_hypothesis_snippets"("hypothesis_run_id", "snippet_key");
CREATE UNIQUE INDEX "investigation_hypothesis_snippets_hypothesis_run_id_alias_key" ON "investigation_hypothesis_snippets"("hypothesis_run_id", "alias");
CREATE UNIQUE INDEX "investigation_hypothesis_snippets_hypothesis_run_id_investiga_key" ON "investigation_hypothesis_snippets"("hypothesis_run_id", "investigation_id", "id");

ALTER TABLE "investigation_hypothesis_snippets"
    ADD CONSTRAINT "fk_inv_hyp_snip_run" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "index_id", "generation") REFERENCES "investigation_hypothesis_runs"("id", "investigation_id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "chk_hyp_snip_key_hex" CHECK ("snippet_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_snip_alias_fmt" CHECK ("alias" ~ '^S[1-9][0-9]*$'),
    ADD CONSTRAINT "chk_hyp_snip_filepath_nonempty" CHECK (btrim("file_path") <> ''),
    ADD CONSTRAINT "chk_hyp_snip_obj_sha_hex" CHECK ("object_sha" ~ '^[0-9a-f]{40,64}$'),
    ADD CONSTRAINT "chk_hyp_snip_commit_sha_hex" CHECK ("commit_sha" ~ '^[0-9a-f]{40}$'),
    ADD CONSTRAINT "chk_hyp_snip_lines_valid" CHECK ("start_line" >= 1 AND "end_line" >= "start_line"),
    ADD CONSTRAINT "chk_hyp_snip_sha256_hex" CHECK ("snippet_sha256" ~ '^[0-9a-f]{64}$');

-- CreateTable investigation_hypotheses
CREATE TABLE "investigation_hypotheses" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "hypothesis_key" VARCHAR(64) NOT NULL,
    "causal_claim_fingerprint" VARCHAR(64) NOT NULL,
    "rank" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "mechanism" TEXT NOT NULL,
    "ranking_score" INTEGER NOT NULL,
    "model_confidence" "HypothesisConfidenceLabel" NOT NULL,
    "grounding_status" "HypothesisGroundingStatus" NOT NULL,
    "rejected_ref_count" INTEGER NOT NULL DEFAULT 0,
    "missing_evidence_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "ambiguities_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypotheses_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypotheses_hypothesis_run_id_hypothesis_key_key" ON "investigation_hypotheses"("hypothesis_run_id", "hypothesis_key");
CREATE UNIQUE INDEX "investigation_hypotheses_hypothesis_run_id_rank_key" ON "investigation_hypotheses"("hypothesis_run_id", "rank");
CREATE UNIQUE INDEX "investigation_hypotheses_hypothesis_run_id_investigation_id_key" ON "investigation_hypotheses"("hypothesis_run_id", "investigation_id", "id");

ALTER TABLE "investigation_hypotheses"
    ADD CONSTRAINT "fk_inv_hyp_run" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "index_id", "generation") REFERENCES "investigation_hypothesis_runs"("id", "investigation_id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "chk_hyp_key_hex" CHECK ("hypothesis_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_causal_fp_hex" CHECK ("causal_claim_fingerprint" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_hyp_rank_pos" CHECK ("rank" >= 1),
    ADD CONSTRAINT "chk_hyp_ranking_score_range" CHECK ("ranking_score" >= 0 AND "ranking_score" <= 1000),
    ADD CONSTRAINT "chk_hyp_rejected_ref_nonneg" CHECK ("rejected_ref_count" >= 0),
    ADD CONSTRAINT "chk_hyp_text_nonempty" CHECK (btrim("title") <> '' AND btrim("summary") <> '' AND btrim("mechanism") <> ''),
    ADD CONSTRAINT "chk_hyp_arrays_valid" CHECK (jsonb_typeof("missing_evidence_json") = 'array' AND jsonb_typeof("ambiguities_json") = 'array');

-- CreateTable investigation_hypothesis_evidence_links
CREATE TABLE "investigation_hypothesis_evidence_links" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "hypothesis_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "evidence_item_id" TEXT NOT NULL,
    "stance" "HypothesisEvidenceStance" NOT NULL,
    "rationale" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_evidence_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_evidence_links_hypothesis_id_evide_key" ON "investigation_hypothesis_evidence_links"("hypothesis_id", "evidence_item_id", "stance");
CREATE INDEX "investigation_hypothesis_evidence_links_hypothesis_run_id_h_idx" ON "investigation_hypothesis_evidence_links"("hypothesis_run_id", "hypothesis_id");
CREATE INDEX "investigation_hypothesis_evidence_links_investigation_id_ev_idx" ON "investigation_hypothesis_evidence_links"("investigation_id", "evidence_item_id");

ALTER TABLE "investigation_hypothesis_evidence_links"
    ADD CONSTRAINT "fk_inv_hyp_ev_link_hyp" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "hypothesis_id") REFERENCES "investigation_hypotheses"("hypothesis_run_id", "investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "fk_inv_hyp_ev_link_item" FOREIGN KEY ("investigation_id", "evidence_item_id") REFERENCES "investigation_evidence_items"("investigation_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    ADD CONSTRAINT "chk_hyp_ev_link_rationale_nonempty" CHECK (btrim("rationale") <> '');

-- CreateTable investigation_hypothesis_edge_links
CREATE TABLE "investigation_hypothesis_edge_links" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "hypothesis_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "evidence_edge_id" TEXT NOT NULL,
    "stance" "HypothesisEvidenceStance" NOT NULL,
    "rationale" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_edge_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_edge_links_hypothesis_id_evidence__key" ON "investigation_hypothesis_edge_links"("hypothesis_id", "evidence_edge_id", "stance");
CREATE INDEX "investigation_hypothesis_edge_links_hypothesis_run_id_hypot_idx" ON "investigation_hypothesis_edge_links"("hypothesis_run_id", "hypothesis_id");
CREATE INDEX "investigation_hypothesis_edge_links_investigation_id_eviden_idx" ON "investigation_hypothesis_edge_links"("investigation_id", "evidence_edge_id");

ALTER TABLE "investigation_hypothesis_edge_links"
    ADD CONSTRAINT "fk_inv_hyp_edge_link_hyp" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "hypothesis_id") REFERENCES "investigation_hypotheses"("hypothesis_run_id", "investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "fk_inv_hyp_edge_link_edge" FOREIGN KEY ("investigation_id", "evidence_edge_id") REFERENCES "investigation_evidence_edges"("investigation_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    ADD CONSTRAINT "chk_hyp_edge_link_rationale_nonempty" CHECK (btrim("rationale") <> '');

-- CreateTable investigation_hypothesis_snippet_links
CREATE TABLE "investigation_hypothesis_snippet_links" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "hypothesis_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "snippet_id" TEXT NOT NULL,
    "stance" "HypothesisEvidenceStance" NOT NULL,
    "rationale" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_snippet_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_snippet_links_hypothesis_id_snippet__key" ON "investigation_hypothesis_snippet_links"("hypothesis_id", "snippet_id", "stance");
CREATE INDEX "investigation_hypothesis_snippet_links_hypothesis_run_id_hy_idx" ON "investigation_hypothesis_snippet_links"("hypothesis_run_id", "hypothesis_id");

ALTER TABLE "investigation_hypothesis_snippet_links"
    ADD CONSTRAINT "fk_inv_hyp_snip_link_hyp" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "hypothesis_id") REFERENCES "investigation_hypotheses"("hypothesis_run_id", "investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "fk_inv_hyp_snip_link_snip" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "snippet_id") REFERENCES "investigation_hypothesis_snippets"("hypothesis_run_id", "investigation_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    ADD CONSTRAINT "chk_hyp_snip_link_rationale_nonempty" CHECK (btrim("rationale") <> '');

-- CreateTable investigation_hypothesis_symptom_links
CREATE TABLE "investigation_hypothesis_symptom_links" (
    "id" TEXT NOT NULL,
    "hypothesis_run_id" TEXT NOT NULL,
    "hypothesis_id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "symptom_id" TEXT NOT NULL,
    "claimed_by_model" BOOLEAN NOT NULL DEFAULT true,
    "attribution_kind" "HypothesisSymptomAttributionKind" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_hypothesis_symptom_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_hypothesis_symptom_links_hypothesis_id_sympto_key" ON "investigation_hypothesis_symptom_links"("hypothesis_id", "symptom_id");
CREATE INDEX "investigation_hypothesis_symptom_links_investigation_id_sympt_idx" ON "investigation_hypothesis_symptom_links"("investigation_id", "symptom_id");

ALTER TABLE "investigation_hypothesis_symptom_links"
    ADD CONSTRAINT "fk_inv_hyp_sym_link_hyp" FOREIGN KEY ("hypothesis_run_id", "investigation_id", "hypothesis_id") REFERENCES "investigation_hypotheses"("hypothesis_run_id", "investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "fk_inv_hyp_sym_link_sym" FOREIGN KEY ("investigation_id", "symptom_id") REFERENCES "investigation_symptoms"("investigation_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Lifecycle trigger for investigation_hypothesis_runs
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
       OR NEW."validated_response_json" IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid terminal failure/cancellation invariants for HypothesisRun %', NEW."id";
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_enforce_hypothesis_run_lifecycle
BEFORE INSERT OR UPDATE ON "investigation_hypothesis_runs"
FOR EACH ROW
EXECUTE FUNCTION fn_enforce_hypothesis_run_lifecycle();
