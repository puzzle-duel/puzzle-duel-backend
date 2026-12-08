-- Verify twin for 0014_player_progression.sql (PZD-63).
DO $verify$
DECLARE
  pk_cols text;
BEGIN
  IF to_regclass('public.player_progression') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression missing';
  END IF;
  IF to_regclass('public.player_progression_award') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award missing';
  END IF;
  IF to_regclass('public.player_progression_live_recovery') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_live_recovery missing';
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

  -- Global PK must be exactly (source_type, source_id) — not player_id / rule_version.
  SELECT string_agg(column_name, ',' ORDER BY ordinal_position)
    INTO pk_cols
  FROM information_schema.key_column_usage
  WHERE table_schema = 'public'
    AND table_name = 'player_progression_award'
    AND constraint_name = 'player_progression_award_pkey';

  IF pk_cols IS DISTINCT FROM 'source_type,source_id' THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award PK must be (source_type, source_id), got %', pk_cols;
  END IF;

  -- Immutable receipt columns required (BIGINT SafeInteger-aligned).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'player_progression_award'
      AND column_name = 'previous_level' AND data_type = 'bigint'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'player_progression_award'
      AND column_name = 'awarded_total_xp' AND data_type = 'bigint'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'player_progression_award'
      AND column_name = 'awarded_revision' AND data_type = 'bigint'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: immutable receipt BIGINT columns missing';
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

  -- Append-only: runtime must NOT have UPDATE/DELETE on awards.
  IF has_table_privilege('pzd_app_runtime', 'public.player_progression_award', 'UPDATE')
     OR has_table_privilege('pzd_app_runtime', 'public.player_progression_award', 'DELETE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_award must be append-only for runtime';
  END IF;

  IF NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_live_recovery', 'SELECT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_live_recovery', 'INSERT')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_live_recovery', 'UPDATE')
     OR NOT has_table_privilege('pzd_app_runtime', 'public.player_progression_live_recovery', 'DELETE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_progression_live_recovery grants';
  END IF;
END;
$verify$;

-- Runner contract: stdout must be exactly PASS (see ops/staging/migrations/run.sh).
SELECT 'PASS';
