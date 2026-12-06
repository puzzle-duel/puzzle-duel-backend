-- Verify additive provider_photo_url without image bytes or forbidden PII columns.
DO $verify$
BEGIN
  IF to_regclass('public.player_public_profile') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_public_profile missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'player_public_profile'
      AND column_name = 'provider_photo_url'
      AND data_type = 'text'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: provider_photo_url missing or not nullable text';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'player_public_profile'
      AND (
        udt_name = 'bytea'
        OR column_name IN ('email', 'provider_subject', 'photo', 'image_bytes')
      )
  ) THEN
    RAISE EXCEPTION 'VERIFY_FAIL: forbidden column on player_public_profile';
  END IF;
  -- Migration 0012 objects must still exist unchanged.
  IF to_regclass('public.player_avatar_object') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_avatar_object missing (0012 must remain)';
  END IF;
  IF to_regclass('public.player_badge_showcase') IS NULL THEN
    RAISE EXCEPTION 'VERIFY_FAIL: player_badge_showcase missing (0012 must remain)';
  END IF;
END;
$verify$;

SELECT 'PASS';
