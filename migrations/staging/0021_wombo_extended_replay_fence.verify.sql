BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
      AND tablename = 'wombo_completion'
      AND indexname = 'wombo_completion_extended_player_payload_uq'
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'wombo_completion_extended_player_payload_uq'
          AND i.indisunique AND i.indisvalid AND i.indisready
      )
      AND indexdef LIKE 'CREATE UNIQUE INDEX% (player_id, payload_digest) WHERE%core-001.wombo.v5%'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: missing extended Wombo replay uniqueness';
  END IF;
END;
$verify$;

SELECT 'PASS';
ROLLBACK;
