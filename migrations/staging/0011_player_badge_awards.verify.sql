-- Verify PZD-56 badge award tables exist with expected constraints.
DO $verify$
BEGIN
  IF to_regclass('public.player_badge_award') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_badge_award missing';
  END IF;
  IF to_regclass('public.badge_prestige_threshold') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: badge_prestige_threshold missing';
  END IF;
  IF to_regclass('public.player_practice_completion') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_practice_completion missing';
  END IF;
  IF (SELECT count(*) FROM public.badge_prestige_threshold) < 7 THEN
    RAISE EXCEPTION 'VERIFY_FAIL: expected 7 badge threshold rows';
  END IF;
END;
$verify$;

SELECT 'PASS';
