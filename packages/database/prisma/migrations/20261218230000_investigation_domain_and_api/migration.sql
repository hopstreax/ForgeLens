-- CreateEnum
CREATE TYPE "InvestigationStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "investigations" (
    "id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "revision_id" TEXT NOT NULL,
    "index_id" TEXT NOT NULL,
    "generation_id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_digest" VARCHAR(64) NOT NULL,
    "bug_report" TEXT NOT NULL,
    "status" "InvestigationStatus" NOT NULL DEFAULT 'QUEUED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "investigation_symptoms" (
    "id" TEXT NOT NULL,
    "investigation_id" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_symptoms_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (composite ownership targets on parent models)
CREATE UNIQUE INDEX "repository_revisions_id_repository_id_key" ON "repository_revisions"("id", "repository_id");
CREATE UNIQUE INDEX "repository_indexes_id_revision_id_key" ON "repository_indexes"("id", "revision_id");
CREATE UNIQUE INDEX "repository_index_generations_id_index_id_generation_revisio_key" ON "repository_index_generations"("id", "index_id", "generation", "revision_id");

-- CreateIndex (investigation indexes & repository-scoped idempotency)
CREATE UNIQUE INDEX "investigations_repository_id_idempotency_key_key" ON "investigations"("repository_id", "idempotency_key");
CREATE INDEX "investigations_generation_id_idx" ON "investigations"("generation_id");
CREATE INDEX "investigations_repository_id_created_at_idx" ON "investigations"("repository_id", "created_at");
CREATE UNIQUE INDEX "investigation_symptoms_investigation_id_ordinal_key" ON "investigation_symptoms"("investigation_id", "ordinal");

-- AddForeignKey
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_revision_id_repository_id_fkey" FOREIGN KEY ("revision_id", "repository_id") REFERENCES "repository_revisions"("id", "repository_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_index_id_revision_id_fkey" FOREIGN KEY ("index_id", "revision_id") REFERENCES "repository_indexes"("id", "revision_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_generation_id_index_id_generation_revision__fkey" FOREIGN KEY ("generation_id", "index_id", "generation", "revision_id") REFERENCES "repository_index_generations"("id", "index_id", "generation", "revision_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "investigation_symptoms" ADD CONSTRAINT "investigation_symptoms_investigation_id_fkey" FOREIGN KEY ("investigation_id") REFERENCES "investigations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CheckConstraints
ALTER TABLE "investigations"
    ADD CONSTRAINT "chk_investigation_generation_positive" CHECK ("generation" >= 1),
    ADD CONSTRAINT "chk_investigation_bug_report_nonempty" CHECK (btrim("bug_report") <> ''),
    ADD CONSTRAINT "chk_investigation_idempotency_key_nonempty" CHECK (btrim("idempotency_key") <> ''),
    ADD CONSTRAINT "chk_investigation_request_digest_hex" CHECK ("request_digest" ~ '^[0-9a-f]{64}$');

ALTER TABLE "investigation_symptoms"
    ADD CONSTRAINT "chk_investigation_symptom_ordinal_nonneg" CHECK ("ordinal" >= 0),
    ADD CONSTRAINT "chk_investigation_symptom_nonempty" CHECK (btrim("description") <> '');

-- Trigger: enforce at the database level that an Investigation may only pin a COMPLETED + RETAINED generation
CREATE OR REPLACE FUNCTION fn_enforce_investigation_pinned_generation()
RETURNS TRIGGER AS $$
DECLARE
  v_status "IndexingStatus";
  v_retention "GenerationRetentionStatus";
BEGIN
  SELECT "status", "retention_status"
  INTO v_status, v_retention
  FROM "repository_index_generations"
  WHERE "id" = NEW."generation_id";

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'RepositoryIndexGeneration % does not exist', NEW."generation_id";
  END IF;

  IF v_status <> 'COMPLETED' OR v_retention <> 'RETAINED' THEN
    RAISE EXCEPTION
      'Investigation cannot pin RepositoryIndexGeneration % (status=%, retention_status=%)',
      NEW."generation_id", v_status, v_retention;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "trg_investigations_require_completed_retained_generation"
BEFORE INSERT ON "investigations"
FOR EACH ROW
EXECUTE FUNCTION fn_enforce_investigation_pinned_generation();
