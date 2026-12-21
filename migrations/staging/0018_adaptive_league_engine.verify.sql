-- Verify twin for 0018_adaptive_league_engine.sql (PZD-71).
DO $verify$
BEGIN
  IF to_regclass('public.league_policy_version') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_policy_version missing';
  END IF;
  IF to_regclass('public.league_season') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_season missing';
  END IF;
  IF to_regclass('public.league_player_membership') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_player_membership missing';
  END IF;
  IF to_regclass('public.league_competition_group') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_competition_group missing';
  END IF;
  IF to_regclass('public.league_verified_score_projection') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_verified_score_projection missing';
  END IF;
  IF to_regclass('public.league_weekly_score_projection') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_weekly_score_projection missing';
  END IF;
  IF to_regclass('public.league_score_projection_outbox') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_score_projection_outbox missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'league_weekly_group_score_idx'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_weekly_group_score_idx missing';
  END IF;
  IF to_regclass('public.league_season_result') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_season_result missing';
  END IF;
  IF to_regclass('public.league_movement_journal') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_movement_journal missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'league_group_rank_idx'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_group_rank_idx missing';
  END IF;
  IF to_regclass('public.league_summit_tier') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_summit_tier missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'league_membership_tier_idx'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_membership_tier_idx missing';
  END IF;
  IF has_table_privilege('pzd_app_runtime', 'public.league_verified_score_projection', 'UPDATE')
     OR has_table_privilege('pzd_app_runtime', 'public.league_verified_score_projection', 'DELETE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league_verified_score_projection must be append-only for runtime';
  END IF;
  IF has_table_privilege('pzd_app_runtime', 'public.league_season_result', 'UPDATE')
     OR has_table_privilege('pzd_app_runtime', 'public.league_movement_journal', 'UPDATE')
  THEN
    RAISE EXCEPTION 'VERIFY_FAIL: league FINAL journals must be append-only for runtime';
  END IF;
END;
$verify$;

-- Runner contract: stdout must be exactly PASS (see ops/staging/migrations/run.sh).
SELECT 'PASS';
