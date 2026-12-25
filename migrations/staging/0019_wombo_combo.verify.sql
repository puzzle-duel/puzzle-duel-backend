-- Verify twin for 0019_wombo_combo.sql.
DO $verify$
BEGIN
  IF to_regclass('public.wombo_combo_session') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_session missing';
  END IF;
  IF to_regclass('public.wombo_combo_result') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_result missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'wombo_combo_session_player_open'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_session_player_open missing';
  END IF;
  IF NOT has_table_privilege('pzd_app_runtime', 'public.wombo_combo_session', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.wombo_combo_session', 'INSERT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.wombo_combo_session', 'UPDATE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_session runtime grants missing';
  END IF;
  IF NOT has_table_privilege('pzd_app_runtime', 'public.wombo_combo_result', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.wombo_combo_result', 'INSERT')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_result runtime grants missing';
  END IF;
  IF has_table_privilege('pzd_app_runtime', 'public.wombo_combo_result', 'UPDATE')
     OR has_table_privilege('pzd_app_runtime', 'public.wombo_combo_result', 'DELETE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: wombo_combo_result must be append-only for runtime';
  END IF;
END;
$verify$;

-- Runner contract: stdout must be exactly PASS (see ops/staging/migrations/run.sh).
SELECT 'PASS';
