BEGIN READ ONLY;
-- Verify twin for PZD-79; run through the authorized staging migration runner.
DO $verify$
DECLARE
  pk_cols text;
BEGIN
  IF current_database() <> 'pzd_staging'
     OR to_regclass('public.wombo_completion') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_completion missing or wrong database';
  END IF;

  SELECT string_agg(column_name, ',' ORDER BY ordinal_position)
    INTO pk_cols
  FROM information_schema.key_column_usage
  WHERE table_schema = 'public' AND table_name = 'wombo_completion'
    AND constraint_name = 'wombo_completion_pkey';
  IF pk_cols IS DISTINCT FROM 'completion_id' THEN
    RAISE EXCEPTION 'VERIFY_FAIL: global completion PK';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
      AND tablename = 'wombo_completion' AND indexname = 'wombo_completion_shared_player_payload_uq'
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'wombo_completion_shared_player_payload_uq'
          AND i.indisunique AND i.indisvalid AND i.indisready
      )
      AND indexdef LIKE 'CREATE UNIQUE INDEX% (player_id, payload_digest) WHERE%core-001.wombo.v3%'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: missing shared Wombo replay uniqueness';
  END IF;

  IF NOT has_table_privilege('pzd_app_runtime', 'public.wombo_completion', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.wombo_completion', 'INSERT')
     OR has_table_privilege('pzd_app_runtime', 'public.wombo_completion', 'UPDATE')
     OR has_table_privilege('pzd_app_runtime', 'public.wombo_completion', 'DELETE')
     OR has_table_privilege('pzd_app_runtime', 'public.wombo_completion', 'TRUNCATE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_completion runtime append-only grants';
  END IF;
END;
$verify$;

SELECT 'PASS';
ROLLBACK;
