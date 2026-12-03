-- Verify PZD-61 public profile tables, uniqueness, and the absence of image bytes.
DO $verify$
BEGIN
  IF to_regclass('public.player_public_profile') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_public_profile missing';
  END IF;
  IF to_regclass('public.player_badge_showcase') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_badge_showcase missing';
  END IF;
  IF to_regclass('public.player_block') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_block missing';
  END IF;
  IF to_regclass('public.player_report') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_report missing';
  END IF;
  IF to_regclass('public.player_avatar_object') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_avatar_object missing';
  END IF;
  IF to_regclass('public.player_avatar_moderation_audit') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_avatar_moderation_audit missing';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN (
        'player_public_profile',
        'player_badge_showcase',
        'player_block',
        'player_report',
        'player_avatar_object'
      )
      AND (udt_name = 'bytea' OR column_name IN ('email', 'provider_subject', 'photo', 'image_bytes'))
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: forbidden column on public profile tables';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'player_public_profile_nickname_key_key'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: nickname_key unique missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE indexname = 'player_block_blocked_idx'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_block_blocked_idx missing';
  END IF;
END;
$verify$;

SELECT 'PASS';
