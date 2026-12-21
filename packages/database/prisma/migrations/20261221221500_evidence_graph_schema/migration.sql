-- Preflight: fail closed if any non-COMPLETED investigation has unexpected localization/evidence state
DO $$
DECLARE
  v_bad_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_bad_count
  FROM "investigations"
  WHERE "status" <> 'COMPLETED'
    AND ("localization_outcome" IS NOT NULL OR "localization_truncated" <> false);
  IF v_bad_count > 0 THEN
    RAISE EXCEPTION 'Preflight failed: % non-COMPLETED investigations have localization outcome/truncation set', v_bad_count;
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "EvidenceItemKind" AS ENUM ('SYMBOL', 'FILE', 'EXTERNAL_PACKAGE', 'UNRESOLVED_TARGET', 'DIAGNOSTIC', 'FILE_OUTCOME');
CREATE TYPE "RepositoryFactStatus" AS ENUM ('VERIFIED_PRESENT', 'EXTERNAL_TARGET', 'UNRESOLVED_TARGET', 'PARTIAL_ANALYSIS');
CREATE TYPE "SymptomAttributionCertainty" AS ENUM ('EXACT_SEED', 'FILE_SEED', 'AMBIGUOUS_SEED', 'TRAVERSAL_FROM_EXACT', 'TRAVERSAL_FROM_AMBIGUOUS', 'CONTEXT_ONLY');
CREATE TYPE "EvidenceRelationType" AS ENUM ('CALLS', 'REFERENCES', 'TYPE_REFERENCES', 'EXTENDS', 'IMPLEMENTS', 'IMPORTS_SYMBOL', 'RE_EXPORTS_SYMBOL', 'MODULE_DEPENDENCY', 'CONTAINED_IN_FILE', 'HAS_DIAGNOSTIC', 'HAS_FILE_OUTCOME');
CREATE TYPE "EvidenceDirection" AS ENUM ('INCOMING', 'OUTGOING', 'CONTEXT');
CREATE TYPE "EvidenceProvenanceRole" AS ENUM ('LOCALIZATION_SEED', 'GRAPH_NEIGHBOR', 'MODULE_DEPENDENCY', 'DIAGNOSTIC_CONTEXT', 'OUTCOME_CONTEXT');
CREATE TYPE "InvestigationEvidenceStatus" AS ENUM ('COMPLETE', 'PARTIAL', 'EMPTY');

-- Upstream composite unique constraints for generation-scoped evidence FKs
CREATE UNIQUE INDEX "repository_module_edges_index_id_generation_id_key" ON "repository_module_edges"("index_id", "generation", "id");
CREATE UNIQUE INDEX "repository_index_file_outcomes_index_id_generation_id_key" ON "repository_index_file_outcomes"("index_id", "generation", "id");
CREATE UNIQUE INDEX "repository_index_diagnostics_index_id_generation_id_key" ON "repository_index_diagnostics"("index_id", "generation", "id");
CREATE UNIQUE INDEX "investigation_localizations_investigation_id_symptom_id_id_key" ON "investigation_localizations"("investigation_id", "symptom_id", "id");

-- AlterTable investigations: evidence summary columns
ALTER TABLE "investigations"
    ADD COLUMN "evidence_status" "InvestigationEvidenceStatus",
    ADD COLUMN "evidence_truncated" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "evidence_exhausted_budgets_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN "evidence_build_digest" VARCHAR(64);

ALTER TABLE "investigations"
    ADD CONSTRAINT "chk_investigation_evidence_status_state" CHECK (
      ("status" = 'COMPLETED' AND (
        ("evidence_status" IS NULL AND "evidence_truncated" = false AND jsonb_array_length("evidence_exhausted_budgets_json") = 0 AND "evidence_build_digest" IS NULL)
        OR ("evidence_status" IS NOT NULL AND "evidence_build_digest" IS NOT NULL AND "evidence_build_digest" ~ '^[0-9a-f]{64}$')
      ))
      OR ("status" <> 'COMPLETED' AND "evidence_status" IS NULL AND "evidence_truncated" = false AND "evidence_build_digest" IS NULL)
    ),
    ADD CONSTRAINT "chk_investigation_evidence_truncated_partial" CHECK (
      "evidence_truncated" = false OR "evidence_status" = 'PARTIAL'
    ),
    ADD CONSTRAINT "chk_investigation_evidence_exhausted_budgets_array" CHECK (
      jsonb_typeof("evidence_exhausted_budgets_json") = 'array'
      AND (
        ("evidence_truncated" = false AND jsonb_array_length("evidence_exhausted_budgets_json") = 0)
        OR ("evidence_truncated" = true AND jsonb_array_length("evidence_exhausted_budgets_json") >= 1)
      )
    );

-- CreateTable investigation_evidence_items
CREATE TABLE "investigation_evidence_items" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "evidence_key" VARCHAR(64) NOT NULL,
    "item_kind" "EvidenceItemKind" NOT NULL,
    "fact_status" "RepositoryFactStatus" NOT NULL,
    "attribution_summary" "SymptomAttributionCertainty" NOT NULL,
    "hop_distance" INTEGER NOT NULL,
    "relevance_score" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "file_path" TEXT,
    "external_package" TEXT,
    "symbol_id" VARCHAR(64),
    "diagnostic_id" TEXT,
    "file_outcome_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_evidence_items_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_evidence_items_investigation_id_id_key" ON "investigation_evidence_items"("investigation_id", "id");
CREATE UNIQUE INDEX "investigation_evidence_items_investigation_id_index_id_gene_key" ON "investigation_evidence_items"("investigation_id", "index_id", "generation", "id");
CREATE UNIQUE INDEX "investigation_evidence_items_investigation_id_evidence_key_key" ON "investigation_evidence_items"("investigation_id", "evidence_key");
CREATE INDEX "investigation_evidence_items_investigation_id_hop_distance_re_idx" ON "investigation_evidence_items"("investigation_id", "hop_distance", "relevance_score");
CREATE INDEX "investigation_evidence_items_investigation_id_item_kind_fac_idx" ON "investigation_evidence_items"("investigation_id", "item_kind", "fact_status");
CREATE INDEX "investigation_evidence_items_index_id_generation_symbol_id_idx" ON "investigation_evidence_items"("index_id", "generation", "symbol_id");

ALTER TABLE "investigation_evidence_items"
    ADD CONSTRAINT "investigation_evidence_items_investigation_id_index_id_gen_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation") REFERENCES "investigations"("id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "investigation_evidence_items_index_id_generation_symbol_id_fkey" FOREIGN KEY ("index_id", "generation", "symbol_id") REFERENCES "repository_symbols"("index_id", "generation", "symbol_id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    ADD CONSTRAINT "investigation_evidence_items_index_id_generation_diagnostic_fkey" FOREIGN KEY ("index_id", "generation", "diagnostic_id") REFERENCES "repository_index_diagnostics"("index_id", "generation", "id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    ADD CONSTRAINT "investigation_evidence_items_index_id_generation_file_outco_fkey" FOREIGN KEY ("index_id", "generation", "file_outcome_id") REFERENCES "repository_index_file_outcomes"("index_id", "generation", "id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    ADD CONSTRAINT "chk_evidence_item_key_hex" CHECK ("evidence_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_evidence_item_hop_nonneg" CHECK ("hop_distance" >= 0),
    ADD CONSTRAINT "chk_evidence_item_score_nonneg" CHECK ("relevance_score" >= 0),
    ADD CONSTRAINT "chk_evidence_item_label_nonempty" CHECK (btrim("label") <> ''),
    ADD CONSTRAINT "chk_evidence_item_kind_refs" CHECK (
      ("item_kind" = 'SYMBOL' AND "symbol_id" IS NOT NULL AND "diagnostic_id" IS NULL AND "file_outcome_id" IS NULL AND "external_package" IS NULL)
      OR ("item_kind" = 'FILE' AND "file_path" IS NOT NULL AND btrim("file_path") <> '' AND "symbol_id" IS NULL AND "diagnostic_id" IS NULL AND "file_outcome_id" IS NULL AND "external_package" IS NULL)
      OR ("item_kind" = 'DIAGNOSTIC' AND "diagnostic_id" IS NOT NULL AND "symbol_id" IS NULL AND "file_outcome_id" IS NULL AND "external_package" IS NULL)
      OR ("item_kind" = 'FILE_OUTCOME' AND "file_outcome_id" IS NOT NULL AND "symbol_id" IS NULL AND "diagnostic_id" IS NULL AND "external_package" IS NULL)
      OR ("item_kind" = 'EXTERNAL_PACKAGE' AND "external_package" IS NOT NULL AND btrim("external_package") <> '' AND "symbol_id" IS NULL AND "diagnostic_id" IS NULL AND "file_outcome_id" IS NULL)
      OR ("item_kind" = 'UNRESOLVED_TARGET' AND "symbol_id" IS NULL AND "diagnostic_id" IS NULL AND "file_outcome_id" IS NULL)
    );

-- CreateTable investigation_evidence_edges
CREATE TABLE "investigation_evidence_edges" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "edge_key" VARCHAR(64) NOT NULL,
    "source_item_id" TEXT NOT NULL,
    "target_item_id" TEXT NOT NULL,
    "relation_type" "EvidenceRelationType" NOT NULL,
    "fact_status" "RepositoryFactStatus" NOT NULL,
    "direction_from_seed" "EvidenceDirection" NOT NULL,
    "resolution_status" TEXT,
    "resolution_reason" TEXT,
    "hop_distance" INTEGER NOT NULL,
    "symbol_edge_id" VARCHAR(64),
    "module_edge_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_evidence_edges_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_evidence_edges_investigation_id_edge_key_key" ON "investigation_evidence_edges"("investigation_id", "edge_key");
CREATE INDEX "investigation_evidence_edges_investigation_id_relation_type_idx" ON "investigation_evidence_edges"("investigation_id", "relation_type");
CREATE INDEX "investigation_evidence_edges_investigation_id_source_item_i_idx" ON "investigation_evidence_edges"("investigation_id", "source_item_id");
CREATE INDEX "investigation_evidence_edges_investigation_id_target_item_i_idx" ON "investigation_evidence_edges"("investigation_id", "target_item_id");
CREATE INDEX "investigation_evidence_edges_index_id_generation_symbol_edg_idx" ON "investigation_evidence_edges"("index_id", "generation", "symbol_edge_id");
CREATE INDEX "investigation_evidence_edges_index_id_generation_module_edg_idx" ON "investigation_evidence_edges"("index_id", "generation", "module_edge_id");

ALTER TABLE "investigation_evidence_edges"
    ADD CONSTRAINT "investigation_evidence_edges_investigation_id_index_id_gen_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation") REFERENCES "investigations"("id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "investigation_evidence_edges_investigation_id_index_id_src_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation", "source_item_id") REFERENCES "investigation_evidence_items"("investigation_id", "index_id", "generation", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    ADD CONSTRAINT "investigation_evidence_edges_investigation_id_index_id_tgt_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation", "target_item_id") REFERENCES "investigation_evidence_items"("investigation_id", "index_id", "generation", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    ADD CONSTRAINT "investigation_evidence_edges_index_id_generation_symbol_ed_fkey" FOREIGN KEY ("index_id", "generation", "symbol_edge_id") REFERENCES "repository_symbol_edges"("index_id", "generation", "edge_id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    ADD CONSTRAINT "investigation_evidence_edges_index_id_generation_module_ed_fkey" FOREIGN KEY ("index_id", "generation", "module_edge_id") REFERENCES "repository_module_edges"("index_id", "generation", "id") ON DELETE NO ACTION ON UPDATE NO ACTION,
    ADD CONSTRAINT "chk_evidence_edge_key_hex" CHECK ("edge_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_evidence_edge_hop_nonneg" CHECK ("hop_distance" >= 0),
    ADD CONSTRAINT "chk_evidence_edge_single_canonical_ref" CHECK (NOT ("symbol_edge_id" IS NOT NULL AND "module_edge_id" IS NOT NULL)),
    ADD CONSTRAINT "chk_evidence_edge_relation_ref_kind" CHECK (
      ("relation_type" IN ('CONTAINED_IN_FILE', 'HAS_DIAGNOSTIC', 'HAS_FILE_OUTCOME') AND "symbol_edge_id" IS NULL AND "module_edge_id" IS NULL AND "resolution_status" IS NULL)
      OR ("relation_type" = 'MODULE_DEPENDENCY' AND "module_edge_id" IS NOT NULL AND "symbol_edge_id" IS NULL AND "resolution_status" IS NOT NULL)
      OR ("relation_type" IN ('CALLS', 'REFERENCES', 'TYPE_REFERENCES', 'EXTENDS', 'IMPLEMENTS', 'IMPORTS_SYMBOL', 'RE_EXPORTS_SYMBOL') AND "symbol_edge_id" IS NOT NULL AND "module_edge_id" IS NULL AND "resolution_status" IS NOT NULL)
    );

-- CreateTable investigation_evidence_provenance
CREATE TABLE "investigation_evidence_provenance" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "evidence_item_id" TEXT NOT NULL,
    "symptom_id" TEXT NOT NULL,
    "localization_id" TEXT,
    "provenance_key" VARCHAR(64) NOT NULL,
    "role" "EvidenceProvenanceRole" NOT NULL,
    "attribution_certainty" "SymptomAttributionCertainty" NOT NULL,
    "hop_distance" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_evidence_provenance_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "investigation_evidence_provenance_investigation_id_provenance_key" ON "investigation_evidence_provenance"("investigation_id", "provenance_key");
CREATE INDEX "investigation_evidence_provenance_investigation_id_symptom__idx" ON "investigation_evidence_provenance"("investigation_id", "symptom_id");
CREATE INDEX "investigation_evidence_provenance_evidence_item_id_idx" ON "investigation_evidence_provenance"("evidence_item_id");

ALTER TABLE "investigation_evidence_provenance"
    ADD CONSTRAINT "investigation_evidence_provenance_investigation_id_index_i_fkey" FOREIGN KEY ("investigation_id", "index_id", "generation") REFERENCES "investigations"("id", "index_id", "generation") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "investigation_evidence_provenance_investigation_id_evidence__fkey" FOREIGN KEY ("investigation_id", "evidence_item_id") REFERENCES "investigation_evidence_items"("investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "investigation_evidence_provenance_investigation_id_symptom_i_fkey" FOREIGN KEY ("investigation_id", "symptom_id") REFERENCES "investigation_symptoms"("investigation_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "investigation_evidence_provenance_investigation_id_symptom_l_fkey" FOREIGN KEY ("investigation_id", "symptom_id", "localization_id") REFERENCES "investigation_localizations"("investigation_id", "symptom_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "chk_evidence_prov_key_hex" CHECK ("provenance_key" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "chk_evidence_prov_hop_nonneg" CHECK ("hop_distance" >= 0),
    ADD CONSTRAINT "chk_evidence_prov_seed_loc" CHECK ("role" <> 'LOCALIZATION_SEED' OR "localization_id" IS NOT NULL);

-- Trigger validating canonical RepositorySymbolEdge / RepositoryModuleEdge kind & resolution_status
CREATE OR REPLACE FUNCTION fn_enforce_investigation_evidence_edge()
RETURNS TRIGGER AS $$
DECLARE
  v_sym_kind TEXT;
  v_sym_status TEXT;
  v_mod_status TEXT;
BEGIN
  IF NEW."symbol_edge_id" IS NOT NULL THEN
    SELECT "edge_kind"::text, "resolution_status"::text
    INTO v_sym_kind, v_sym_status
    FROM "repository_symbol_edges"
    WHERE "index_id" = NEW."index_id"
      AND "generation" = NEW."generation"
      AND "edge_id" = NEW."symbol_edge_id";

    IF v_sym_kind IS NULL THEN
      RAISE EXCEPTION 'Canonical RepositorySymbolEdge % not found in (index=%, gen=%)',
        NEW."symbol_edge_id", NEW."index_id", NEW."generation";
    END IF;

    IF NEW."relation_type"::text <> v_sym_kind THEN
      RAISE EXCEPTION 'Evidence edge relation_type % does not match canonical RepositorySymbolEdge edge_kind %',
        NEW."relation_type", v_sym_kind;
    END IF;

    IF NEW."resolution_status" IS DISTINCT FROM v_sym_status THEN
      RAISE EXCEPTION 'Evidence edge resolution_status % does not match canonical RepositorySymbolEdge resolution_status %',
        NEW."resolution_status", v_sym_status;
    END IF;
  ELSIF NEW."module_edge_id" IS NOT NULL THEN
    SELECT "resolution_status"::text
    INTO v_mod_status
    FROM "repository_module_edges"
    WHERE "index_id" = NEW."index_id"
      AND "generation" = NEW."generation"
      AND "id" = NEW."module_edge_id";

    IF v_mod_status IS NULL THEN
      RAISE EXCEPTION 'Canonical RepositoryModuleEdge % not found in (index=%, gen=%)',
        NEW."module_edge_id", NEW."index_id", NEW."generation";
    END IF;

    IF NEW."relation_type"::text <> 'MODULE_DEPENDENCY' THEN
      RAISE EXCEPTION 'Module evidence edge must have relation_type MODULE_DEPENDENCY, got %',
        NEW."relation_type";
    END IF;

    IF NEW."resolution_status" IS DISTINCT FROM v_mod_status THEN
      RAISE EXCEPTION 'Evidence edge resolution_status % does not match canonical RepositoryModuleEdge resolution_status %',
        NEW."resolution_status", v_mod_status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_enforce_investigation_evidence_edge
BEFORE INSERT OR UPDATE ON "investigation_evidence_edges"
FOR EACH ROW
EXECUTE FUNCTION fn_enforce_investigation_evidence_edge();

-- Update lifecycle trigger to protect evidence summary columns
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
