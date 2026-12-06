-- PZD-63: player XP projection + exactly-once award ledger (progression-001.v1).
-- Additive. Does not alter F2-B completion, scores, badges, or public profile tables.
-- LIVE APPLY REQUIRES OWNER APPROVAL. Feature flag PZD_PLAYER_PROGRESSION_ENABLED
-- defaults OFF; schema presence alone does not activate awards.
--
-- Exactly-once: PRIMARY KEY (source_type, source_id) is GLOBAL. The same canonical
-- official series cannot mint XP twice even if player_id or rule_version changes
-- (account link / identity remap / rule bump). Award recipient must match
-- tournament_daily_series_completion.player_id at grant time.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'PLAYER_PROGRESSION_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.player_progression (
  player_id TEXT PRIMARY KEY,
  xp BIGINT NOT NULL DEFAULT 0 CHECK (xp >= 0),
  rule_version TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 1),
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
  awarded_at_ms BIGINT NOT NULL,
  provenance TEXT NOT NULL
    CHECK (provenance IN ('server_award', 'reconcile', 'backfill')),
  -- Global uniqueness on canonical source identity (not player_id, not rule_version).
  PRIMARY KEY (source_type, source_id),
  CONSTRAINT player_progression_award_source_type_nonempty
    CHECK (char_length(source_type) BETWEEN 1 AND 64),
  CONSTRAINT player_progression_award_source_id_nonempty
    CHECK (char_length(source_id) BETWEEN 1 AND 128),
  CONSTRAINT player_progression_award_rule_version_nonempty
    CHECK (char_length(rule_version) BETWEEN 1 AND 64),
  CONSTRAINT player_progression_award_player_id_nonempty
    CHECK (char_length(player_id) BETWEEN 1 AND 128)
);

COMMENT ON TABLE public.player_progression_award IS
  'PZD-63 exactly-once XP ledger. PK (source_type, source_id) is global; official_series source_id = series_id UUID text.';

CREATE INDEX IF NOT EXISTS player_progression_award_player_awarded_idx
  ON public.player_progression_award (player_id, awarded_at_ms DESC);

CREATE INDEX IF NOT EXISTS player_progression_award_source_type_idx
  ON public.player_progression_award (source_type, awarded_at_ms DESC);

REVOKE ALL ON public.player_progression FROM PUBLIC;
REVOKE ALL ON public.player_progression_award FROM PUBLIC;

REVOKE ALL ON public.player_progression FROM pzd_app_runtime;
REVOKE ALL ON public.player_progression_award FROM pzd_app_runtime;

GRANT SELECT, INSERT, UPDATE ON public.player_progression TO pzd_app_runtime;
-- Awards are append-only; no UPDATE/DELETE for runtime.
GRANT SELECT, INSERT ON public.player_progression_award TO pzd_app_runtime;
