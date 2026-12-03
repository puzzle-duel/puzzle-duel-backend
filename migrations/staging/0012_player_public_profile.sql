-- PZD-61: public identity, badge showcase, block/report, avatar object keys.
-- Additive. No image bytes, no score copy, no badge prestige copy.
-- player_id matches player_personal_best / player_badge_award (text).
-- No FK to a global players table. Child rows reference this profile and cascade on purge.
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
    CHECK (avatar_kind IN ('bundled', 'custom')),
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
    avatar_kind IN ('bundled', 'custom')
    AND avatar_key ~ '^avatar_(0[1-9]|1[0-2])$'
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
    CHECK (status IN ('open', 'dismissed', 'actioned')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  review_due_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '24 hours',
  resolved_at timestamptz,
  CONSTRAINT player_report_dedupe UNIQUE (reporter_player_id, target_public_id, reason_code)
);

CREATE INDEX IF NOT EXISTS player_report_open_due_idx
  ON public.player_report (review_due_at)
  WHERE status = 'open';

-- Object key only. Bytes stay on the private directory. One pending and one approved row.
CREATE TABLE IF NOT EXISTS public.player_avatar_object (
  player_id text NOT NULL,
  object_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 81920),
  media_type text NOT NULL CHECK (media_type IN ('image/jpeg')),
  object_id uuid NOT NULL DEFAULT gen_random_uuid(),
  object_revision integer NOT NULL DEFAULT 1 CHECK (object_revision >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (player_id, status),
  CONSTRAINT player_avatar_object_id_key UNIQUE (object_id)
);

CREATE INDEX IF NOT EXISTS player_avatar_object_pending_idx
  ON public.player_avatar_object (created_at)
  WHERE status = 'pending';

-- Moderator action only. No image bytes, nickname, or report text.
CREATE TABLE IF NOT EXISTS public.player_avatar_moderation_audit (
  audit_id uuid PRIMARY KEY,
  object_id uuid NOT NULL,
  player_id text NOT NULL,
  object_revision integer NOT NULL,
  moderator_player_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('approve', 'reject')),
  acted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON public.player_public_profile FROM PUBLIC;
REVOKE ALL ON public.player_badge_showcase FROM PUBLIC;
REVOKE ALL ON public.player_block FROM PUBLIC;
REVOKE ALL ON public.player_report FROM PUBLIC;
REVOKE ALL ON public.player_avatar_object FROM PUBLIC;
REVOKE ALL ON public.player_avatar_moderation_audit FROM PUBLIC;

REVOKE ALL ON public.player_public_profile FROM pzd_app_runtime;
REVOKE ALL ON public.player_badge_showcase FROM pzd_app_runtime;
REVOKE ALL ON public.player_block FROM pzd_app_runtime;
REVOKE ALL ON public.player_report FROM pzd_app_runtime;
REVOKE ALL ON public.player_avatar_object FROM pzd_app_runtime;
REVOKE ALL ON public.player_avatar_moderation_audit FROM pzd_app_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_public_profile TO pzd_app_runtime;
GRANT SELECT, INSERT, DELETE ON public.player_badge_showcase TO pzd_app_runtime;
GRANT SELECT, INSERT, DELETE ON public.player_block TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_report TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_avatar_object TO pzd_app_runtime;
GRANT SELECT, INSERT, DELETE ON public.player_avatar_moderation_audit TO pzd_app_runtime;

-- Child rows follow the profile. Blocks and reports reference identities that
-- already exist; there is still no global players table to reference.
ALTER TABLE public.player_badge_showcase
  DROP CONSTRAINT IF EXISTS player_badge_showcase_player_fk;
ALTER TABLE public.player_badge_showcase
  ADD CONSTRAINT player_badge_showcase_player_fk
  FOREIGN KEY (player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_avatar_object
  DROP CONSTRAINT IF EXISTS player_avatar_object_player_fk;
ALTER TABLE public.player_avatar_object
  ADD CONSTRAINT player_avatar_object_player_fk
  FOREIGN KEY (player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_avatar_moderation_audit
  DROP CONSTRAINT IF EXISTS player_avatar_moderation_audit_player_fk;
ALTER TABLE public.player_avatar_moderation_audit
  ADD CONSTRAINT player_avatar_moderation_audit_player_fk
  FOREIGN KEY (player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_block
  DROP CONSTRAINT IF EXISTS player_block_blocker_fk;
ALTER TABLE public.player_block
  ADD CONSTRAINT player_block_blocker_fk
  FOREIGN KEY (blocker_player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_block
  DROP CONSTRAINT IF EXISTS player_block_blocked_fk;
ALTER TABLE public.player_block
  ADD CONSTRAINT player_block_blocked_fk
  FOREIGN KEY (blocked_player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_report
  DROP CONSTRAINT IF EXISTS player_report_reporter_fk;
ALTER TABLE public.player_report
  ADD CONSTRAINT player_report_reporter_fk
  FOREIGN KEY (reporter_player_id) REFERENCES public.player_public_profile (player_id)
  ON DELETE CASCADE;

ALTER TABLE public.player_report
  DROP CONSTRAINT IF EXISTS player_report_target_fk;
ALTER TABLE public.player_report
  ADD CONSTRAINT player_report_target_fk
  FOREIGN KEY (target_public_id) REFERENCES public.player_public_profile (public_id)
  ON DELETE CASCADE;
