-- Serialize direct SQL INSERTs into investigations against concurrent cleanup transitions
-- while preserving the global lock order: 1. repository_indexes -> 2. repository_index_generations -> 3. investigations.
CREATE OR REPLACE FUNCTION fn_enforce_investigation_pinned_generation()
RETURNS TRIGGER AS $$
DECLARE
  v_index_id TEXT;
  v_status "IndexingStatus";
  v_retention "GenerationRetentionStatus";
BEGIN
  -- 1. Lock the parent RepositoryIndex aggregate first (global lock order step 1)
  PERFORM 1
  FROM "repository_indexes"
  WHERE "id" = NEW."index_id"
  FOR UPDATE;

  -- 2. Lock the selected RepositoryIndexGeneration row second (global lock order step 2)
  SELECT "index_id", "status", "retention_status"
  INTO v_index_id, v_status, v_retention
  FROM "repository_index_generations"
  WHERE "id" = NEW."generation_id"
  FOR SHARE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'RepositoryIndexGeneration % does not exist', NEW."generation_id";
  END IF;

  IF v_index_id <> NEW."index_id" THEN
    RAISE EXCEPTION
      'RepositoryIndexGeneration % belongs to index %, not %',
      NEW."generation_id", v_index_id, NEW."index_id";
  END IF;

  IF v_status <> 'COMPLETED' OR v_retention <> 'RETAINED' THEN
    RAISE EXCEPTION
      'Investigation cannot pin RepositoryIndexGeneration % (status=%, retention_status=%)',
      NEW."generation_id", v_status, v_retention;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
