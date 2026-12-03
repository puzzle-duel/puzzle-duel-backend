-- PZD-61: public identity, badge showcase, block/report, avatar object keys.
-- Additive. No image bytes, no score copy, no badge prestige copy.
-- player_id matches player_personal_best / player_badge_award (text).
-- No FK: there is no single players table; identity is the verified subject.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'PLAYER_PUBLIC_PROFILE_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.player_public_profile (
  player_id text PRIMARY KEY,
  public_id uuid NOT NULL,
  nickname text NOT NULL,
  nickname_key text NOT NULL,
  nickname_changed_at timestamptz,
  nickname_change_count integer NOT NULL DEFAULT 0
    CHECK (nickname_change_count >= 0 AND nickname_change_count <= 10000),
  avatar_kind text NOT NULL DEFAULT 'bundled'
    CHECK (avatar_kind IN ('bundled', 'custom_pending')),
  avatar_key text NOT NULL,
  avatar_revision integer NOT NULL DEFAULT 0
    CHECK (avatar_revision >= 0),
  profile_revision integer NOT NULL DEFAULT 1
    CHECK (profile_revision >= 1),
  moderation_status text NOT NULL DEFAULT 'clear'
    CHECK (moderation_status IN ('clear', 'hidden')),
  terms_version text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT player_public_profile_public_id_key UNIQUE (public_id),
  CONSTRAINT player_public_profile_nickname_key_key UNIQUE (nickname_key),
  CONSTRAINT player_public_profile_avatar_kind_key_chk CHECK (
    (avatar_kind = 'bundled' AND avatar_key ~ '^avatar_(0[1-9]|1[0-2])$')
    OR (avatar_kind = 'custom_pending' AND char_length(avatar_key) BETWEEN 16 AND 128)
  )
);

CREATE TABLE IF NOT EXISTS public.player_badge_showcase (
  player_id text NOT NULL,
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 3),
  badge_key text NOT NULL
    CHECK (badge_key IN (
      'loyalty',
      'on_time',
      'practice_master',
      'tournament_guru',
      'champion',
      'rising_star',
      'unstoppable'
    )),
  PRIMARY KEY (player_id, slot),
  CONSTRAINT player_badge_showcase_player_badge_key UNIQUE (player_id, badge_key)
);

CREATE TABLE IF NOT EXISTS public.player_block (
  blocker_player_id text NOT NULL,
  blocked_player_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (blocker_player_id, blocked_player_id),
  CHECK (blocker_player_id <> blocked_player_id)
);

-- Reverse lookup for "they blocked me" on a bounded leaderboard page.
CREATE INDEX IF NOT EXISTS player_block_blocked_idx
  ON public.player_block (blocked_player_id, blocker_player_id);

CREATE TABLE IF NOT EXISTS public.player_report (
  report_id uuid PRIMARY KEY,
  reporter_player_id text NOT NULL,
  target_public_id uuid NOT NULL,
  reason_code text NOT NULL
    CHECK (reason_code IN (
      'harassment',
      'cheating',
      'inappropriate_image',
      'inappropriate_name',
      'other'
    )),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT player_report_dedupe UNIQUE (reporter_player_id, target_public_id, reason_code)
);

-- Object key only. Bytes stay outside PostgreSQL, in quarantine, unpublished.
CREATE TABLE IF NOT EXISTS public.player_avatar_object (
  player_id text PRIMARY KEY,
  object_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
  media_type text NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png', 'image/webp')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON public.player_public_profile FROM PUBLIC;
REVOKE ALL ON public.player_badge_showcase FROM PUBLIC;
REVOKE ALL ON public.player_block FROM PUBLIC;
REVOKE ALL ON public.player_report FROM PUBLIC;
REVOKE ALL ON public.player_avatar_object FROM PUBLIC;

REVOKE ALL ON public.player_public_profile FROM pzd_app_runtime;
REVOKE ALL ON public.player_badge_showcase FROM pzd_app_runtime;
REVOKE ALL ON public.player_block FROM pzd_app_runtime;
REVOKE ALL ON public.player_report FROM pzd_app_runtime;
REVOKE ALL ON public.player_avatar_object FROM pzd_app_runtime;

GRANT SELECT, INSERT, UPDATE ON public.player_public_profile TO pzd_app_runtime;
GRANT SELECT, INSERT, DELETE ON public.player_badge_showcase TO pzd_app_runtime;
GRANT SELECT, INSERT, DELETE ON public.player_block TO pzd_app_runtime;
GRANT SELECT, INSERT ON public.player_report TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_avatar_object TO pzd_app_runtime;
