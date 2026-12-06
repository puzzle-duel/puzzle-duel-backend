-- PZD-63: player XP projection + exactly-once award ledger (progression-001.v1).
-- Additive. Does not alter F2-B completion, scores, badges, or public profile tables.
-- LIVE APPLY REQUIRES OWNER APPROVAL. Feature flag PZD_PLAYER_PROGRESSION_ENABLED
-- defaults OFF; schema presence alone does not activate awards.
--
-- Exactly-once: PRIMARY KEY (source_type, source_id) is GLOBAL. The same canonical
-- official series cannot mint XP twice even if player_id or rule_version changes
-- (account link / identity remap / rule bump). Award recipient must match
-- trusted F2-B publication ownership at grant time.
--
-- Immutable receipt columns capture level/XP/revision at grant time so historical
-- results GET payloads never recompute from later cumulative XP.
--
-- Live recovery queue is separate from historical backfill: crash/failure after
-- F2-B commit enqueues here; a bounded runtime loop drains it with backoff.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'PLAYER_PROGRESSION_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.player_progression (
  player_id TEXT PRIMARY KEY,
  -- SafeInteger-aligned upper bound (Number.MAX_SAFE_INTEGER).
  xp BIGINT NOT NULL DEFAULT 0
    CHECK (xp >= 0 AND xp <= 9007199254740991),
  rule_version TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1
    CHECK (revision >= 1 AND revision <= 9007199254740991),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  CONSTRAINT player_progression_rule_version_nonempty
    CHECK (char_length(rule_version) BETWEEN 1 AND 64)
);

COMMENT ON TABLE public.player_progression IS
  'PZD-63 XP projection. Level/frame are derived via progression-001.v1 pure math.';

CREATE TABLE IF NOT EXISTS public.player_progression_award (
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  xp_delta INTEGER NOT NULL CHECK (xp_delta > 0 AND xp_delta <= 100000),
  -- Immutable historical receipt. Levels use BIGINT to stay consistent with
  -- uncapped progression + SafeInteger transport bounds (not INT4-limited).
  previous_level BIGINT NOT NULL
    CHECK (previous_level >= 1 AND previous_level <= 9007199254740991),
  awarded_level BIGINT NOT NULL
    CHECK (awarded_level >= 1 AND awarded_level <= 9007199254740991),
  levels_gained BIGINT NOT NULL
    CHECK (levels_gained >= 0 AND levels_gained <= 9007199254740991),
  awarded_total_xp BIGINT NOT NULL
    CHECK (awarded_total_xp >= 0 AND awarded_total_xp <= 9007199254740991),
  awarded_revision BIGINT NOT NULL
    CHECK (awarded_revision >= 1 AND awarded_revision <= 9007199254740991),
  frame_tier TEXT NOT NULL,
  awarded_at_ms BIGINT NOT NULL,
  provenance TEXT NOT NULL
    CHECK (provenance IN ('server_award', 'reconcile', 'backfill', 'live_recovery')),
  -- Global uniqueness on canonical source identity (not player_id, not rule_version).
  PRIMARY KEY (source_type, source_id),
  CONSTRAINT player_progression_award_source_type_nonempty
    CHECK (char_length(source_type) BETWEEN 1 AND 64),
  CONSTRAINT player_progression_award_source_id_nonempty
    CHECK (char_length(source_id) BETWEEN 1 AND 128),
  CONSTRAINT player_progression_award_rule_version_nonempty
    CHECK (char_length(rule_version) BETWEEN 1 AND 64),
  CONSTRAINT player_progression_award_player_id_nonempty
    CHECK (char_length(player_id) BETWEEN 1 AND 128),
  CONSTRAINT player_progression_award_frame_tier_nonempty
    CHECK (char_length(frame_tier) BETWEEN 1 AND 32),
  CONSTRAINT player_progression_award_level_order
    CHECK (awarded_level >= previous_level),
  CONSTRAINT player_progression_award_levels_gained_match
    CHECK (levels_gained = awarded_level - previous_level)
);

COMMENT ON TABLE public.player_progression_award IS
  'PZD-63 exactly-once XP ledger. PK (source_type, source_id) is global; official_series source_id = canonical lowercase series UUID. Receipt fields are immutable.';

CREATE INDEX IF NOT EXISTS player_progression_award_player_awarded_idx
  ON public.player_progression_award (player_id, awarded_at_ms DESC);

CREATE INDEX IF NOT EXISTS player_progression_award_source_type_idx
  ON public.player_progression_award (source_type, awarded_at_ms DESC);

-- Durable live recovery queue (not historical backfill).
CREATE TABLE IF NOT EXISTS public.player_progression_live_recovery (
  series_id UUID PRIMARY KEY,
  player_id TEXT NOT NULL,
  completed_at_ms BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at_ms BIGINT NOT NULL,
  last_outcome TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  CONSTRAINT player_progression_live_recovery_player_nonempty
    CHECK (char_length(player_id) BETWEEN 1 AND 128),
  CONSTRAINT player_progression_live_recovery_outcome_len
    CHECK (last_outcome IS NULL OR char_length(last_outcome) BETWEEN 1 AND 64)
);

COMMENT ON TABLE public.player_progression_live_recovery IS
  'PZD-63 bounded live XP recovery after F2-B commit crash/failure. Distinct from historical backfill.';

CREATE INDEX IF NOT EXISTS player_progression_live_recovery_due_idx
  ON public.player_progression_live_recovery (next_attempt_at_ms ASC, attempts ASC);

REVOKE ALL ON public.player_progression FROM PUBLIC;
REVOKE ALL ON public.player_progression_award FROM PUBLIC;
REVOKE ALL ON public.player_progression_live_recovery FROM PUBLIC;

REVOKE ALL ON public.player_progression FROM pzd_app_runtime;
REVOKE ALL ON public.player_progression_award FROM pzd_app_runtime;
REVOKE ALL ON public.player_progression_live_recovery FROM pzd_app_runtime;

GRANT SELECT, INSERT, UPDATE ON public.player_progression TO pzd_app_runtime;
-- Awards are append-only; no UPDATE/DELETE for runtime.
GRANT SELECT, INSERT ON public.player_progression_award TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.player_progression_live_recovery TO pzd_app_runtime;
