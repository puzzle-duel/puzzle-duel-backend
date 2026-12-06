-- PZD-61: additive nullable Google provider photo URL on public profile.
-- Does NOT rewrite migration 0012. No image bytes. No identity_links mutation.
-- Owner must authorize plan/apply/verify separately — this file is prepared only.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'PROVIDER_PHOTO_URL_STAGING_ONLY';
  END IF;
END;
$guard$;

ALTER TABLE public.player_public_profile
  ADD COLUMN IF NOT EXISTS provider_photo_url text
    CONSTRAINT player_public_profile_provider_photo_url_len_chk
      CHECK (
        provider_photo_url IS NULL
        OR (
          char_length(provider_photo_url) >= 12
          AND char_length(provider_photo_url) <= 2048
          AND provider_photo_url LIKE 'https://%'
        )
      );

COMMENT ON COLUMN public.player_public_profile.provider_photo_url IS
  'Verified Google OIDC picture URL only. Never user-supplied. Null for Apple-only or invalid/missing claims.';
