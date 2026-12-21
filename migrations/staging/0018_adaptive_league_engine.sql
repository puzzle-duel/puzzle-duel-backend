-- PZD-71: Adaptive League Engine schema.
-- Additive. Does not alter F2-B publication, F2-C FINAL snapshots, XP, or badges.
-- LIVE APPLY REQUIRES OWNER APPROVAL. Feature flag PZD_ADAPTIVE_LEAGUE_ENABLED
-- defaults OFF; schema presence alone does not activate league reads or settlement.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'ADAPTIVE_LEAGUE_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.league_policy_version (
  policy_id TEXT PRIMARY KEY,
  rule_version TEXT NOT NULL,
  open_main_leagues TEXT[] NOT NULL,
  subdivision_count INT NOT NULL CHECK (subdivision_count IN (1, 2, 4)),
  nothingness_open BOOLEAN NOT NULL,
  nothingness_quota INT NOT NULL CHECK (nothingness_quota >= 0),
  owner_approved BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_ms BIGINT NOT NULL,
  CONSTRAINT league_policy_rule_version_nonempty
    CHECK (char_length(rule_version) BETWEEN 1 AND 64)
);

CREATE TABLE IF NOT EXISTS public.league_season (
  season_id TEXT PRIMARY KEY,
  week_start DATE NOT NULL UNIQUE,
  policy_id TEXT NOT NULL REFERENCES public.league_policy_version (policy_id),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'FINALIZING', 'FINAL')),
  lottery_commitment TEXT NOT NULL,
  lottery_seed_hex TEXT,
  weekly_active_population INT,
  settlement_id UUID UNIQUE,
  created_at_ms BIGINT NOT NULL,
  finalized_at_ms BIGINT,
  CONSTRAINT league_season_commitment_hex
    CHECK (lottery_commitment ~ '^[a-f0-9]{64}$'),
  CONSTRAINT league_season_seed_hex
    CHECK (lottery_seed_hex IS NULL OR lottery_seed_hex ~ '^[a-f0-9]{64}$')
);

CREATE TABLE IF NOT EXISTS public.league_competition_group (
  season_id TEXT NOT NULL REFERENCES public.league_season (season_id),
  group_id TEXT NOT NULL,
  tier_index INT NOT NULL CHECK (tier_index >= 0),
  league_id TEXT NOT NULL,
  division INT NOT NULL CHECK (division >= 0),
  capacity INT NOT NULL CHECK (capacity BETWEEN 1 AND 20),
  PRIMARY KEY (season_id, group_id)
);

CREATE TABLE IF NOT EXISTS public.league_player_membership (
  season_id TEXT NOT NULL REFERENCES public.league_season (season_id),
  player_id TEXT NOT NULL,
  tier_index INT NOT NULL CHECK (tier_index >= 0),
  group_id TEXT NOT NULL,
  league_id TEXT NOT NULL,
  division INT NOT NULL CHECK (division >= 0),
  inactive_streak INT NOT NULL DEFAULT 0 CHECK (inactive_streak >= 0),
  assigned_at_ms BIGINT NOT NULL,
  PRIMARY KEY (season_id, player_id),
  FOREIGN KEY (season_id, group_id)
    REFERENCES public.league_competition_group (season_id, group_id)
);

CREATE TABLE IF NOT EXISTS public.league_verified_score_projection (
  series_id UUID PRIMARY KEY,
  player_id TEXT NOT NULL,
  original_utc_date DATE NOT NULL,
  week_start DATE NOT NULL,
  score_all BIGINT NOT NULL CHECK (score_all >= 0 AND score_all <= 9007199254740991),
  score_easy BIGINT NOT NULL CHECK (score_easy >= 0),
  score_medium BIGINT NOT NULL CHECK (score_medium >= 0),
  score_hard BIGINT NOT NULL CHECK (score_hard >= 0),
  on_time_awarded BOOLEAN NOT NULL,
  provenance_seal TEXT NOT NULL,
  projection_digest TEXT NOT NULL,
  written_at_ms BIGINT NOT NULL,
  UNIQUE (player_id, original_utc_date)
);

CREATE TABLE IF NOT EXISTS public.league_weekly_score_projection (
  season_id TEXT NOT NULL REFERENCES public.league_season (season_id),
  player_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  total_score BIGINT NOT NULL CHECK (total_score >= 0 AND total_score <= 9007199254740991),
  series_count INT NOT NULL CHECK (series_count >= 0 AND series_count <= 7),
  projection_digest TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (season_id, player_id)
);

CREATE TABLE IF NOT EXISTS public.league_score_projection_outbox (
  series_id UUID PRIMARY KEY,
  player_id TEXT NOT NULL,
  enqueued_at_ms BIGINT NOT NULL,
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_outcome TEXT
);

CREATE TABLE IF NOT EXISTS public.league_season_result (
  season_id TEXT NOT NULL REFERENCES public.league_season (season_id),
  player_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  weekly_score BIGINT NOT NULL CHECK (weekly_score >= 0),
  competition_rank INT NOT NULL CHECK (competition_rank >= 1),
  zone TEXT NOT NULL CHECK (zone IN ('promote', 'stay', 'relegate', 'inactive')),
  from_tier_index INT NOT NULL,
  to_tier_index INT NOT NULL,
  movement_kind TEXT NOT NULL,
  PRIMARY KEY (season_id, player_id)
);

CREATE TABLE IF NOT EXISTS public.league_movement_journal (
  season_id TEXT NOT NULL REFERENCES public.league_season (season_id),
  player_id TEXT NOT NULL,
  from_tier_index INT NOT NULL,
  to_tier_index INT NOT NULL,
  movement_kind TEXT NOT NULL,
  recorded_at_ms BIGINT NOT NULL,
  PRIMARY KEY (season_id, player_id)
);

CREATE INDEX IF NOT EXISTS league_group_rank_idx
  ON public.league_player_membership (season_id, group_id, player_id);

CREATE INDEX IF NOT EXISTS league_projection_week_player_idx
  ON public.league_verified_score_projection (week_start, player_id);

CREATE INDEX IF NOT EXISTS league_weekly_group_score_idx
  ON public.league_weekly_score_projection (season_id, group_id, total_score DESC, player_id);

CREATE TABLE IF NOT EXISTS public.league_summit_tier (
  season_id TEXT PRIMARY KEY REFERENCES public.league_season (season_id),
  tier_index INT NOT NULL CHECK (tier_index >= 0),
  league_id TEXT NOT NULL,
  division INT NOT NULL CHECK (division >= 0),
  eligible_count INT NOT NULL CHECK (eligible_count >= 0),
  revision BIGINT NOT NULL CHECK (revision >= 1),
  updated_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS league_membership_tier_idx
  ON public.league_player_membership (season_id, tier_index, player_id);

COMMENT ON TABLE public.league_verified_score_projection IS
  'PZD-71 verified weekly score projection. Written only after trusted F2-B publication. League GET never replays gameplay.';

REVOKE ALL ON public.league_policy_version FROM PUBLIC;
REVOKE ALL ON public.league_season FROM PUBLIC;
REVOKE ALL ON public.league_competition_group FROM PUBLIC;
REVOKE ALL ON public.league_player_membership FROM PUBLIC;
REVOKE ALL ON public.league_verified_score_projection FROM PUBLIC;
REVOKE ALL ON public.league_weekly_score_projection FROM PUBLIC;
REVOKE ALL ON public.league_score_projection_outbox FROM PUBLIC;
REVOKE ALL ON public.league_season_result FROM PUBLIC;
REVOKE ALL ON public.league_movement_journal FROM PUBLIC;
REVOKE ALL ON public.league_summit_tier FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON public.league_policy_version TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public.league_season TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.league_competition_group TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.league_player_membership TO pzd_app_runtime;
GRANT SELECT, INSERT ON public.league_verified_score_projection TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public.league_weekly_score_projection TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.league_score_projection_outbox TO pzd_app_runtime;
GRANT SELECT, INSERT ON public.league_season_result TO pzd_app_runtime;
GRANT SELECT, INSERT ON public.league_movement_journal TO pzd_app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.league_summit_tier TO pzd_app_runtime;
