-- Verify twin for 0014_player_progression.sql (PZD-63).
DO $verify$
BEGIN
  IF to_regclass('public.player_progression') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression missing';
  END IF;
  IF to_regclass('public.player_progression_award') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.table_constraints
    WHERE table_schema = 'public'
      AND table_name = 'player_progression_award'
      AND constraint_type = 'PRIMARY KEY'
      AND constraint_name = 'player_progression_award_pkey'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award PK missing';
  END IF;

  -- PK must be (player_id, source_type, source_id) — not including rule_version.
  IF (
    SELECT count(*)
    FROM information_schema.key_column_usage
    WHERE table_schema = 'public'
      AND table_name = 'player_progression_award'
      AND constraint_name = 'player_progression_award_pkey'
  ) <> 3 THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award PK column count != 3';
  END IF;

  IF NOT has_table_privilege('pzd_app_runtime', 'public.player_progression', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression', 'INSERT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression', 'UPDATE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression grants';
  END IF;

  IF NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_award', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_award', 'INSERT')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award grants';
  END IF;
END;
$verify$;
