DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public'
      AND tablename = 'wombo_completion'
      AND indexname = 'wombo_completion_final_player_payload_uq'
      AND indexdef LIKE 'CREATE UNIQUE INDEX% (player_id, payload_digest) WHERE%core-001.wombo.v4%'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: missing final Wombo replay uniqueness';
  END IF;
END;
$verify$;

SELECT 'PASS';
