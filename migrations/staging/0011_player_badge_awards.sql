-- PZD-56: idempotent badge award evidence + optional threshold config.
-- Additive. Preserves existing tournament_on_time_badge history.
-- On-Time counts continue to derive from F2-B; other badges use this ledger.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'PLAYER_BADGE_AWARDS_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.player_badge_award (
  player_id text NOT NULL,
  badge_id text NOT NULL
    CHECK (badge_id IN (
      'loyalty',
      'on_time',
      'practice_master',
      'tournament_guru',
      'champion',
      'rising_star',
      'unstoppable'
    )),
  evidence_key text NOT NULL,
  awarded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provenance text NOT NULL
    CHECK (provenance IN (
      'server_award',
      'client_reported_guest_sync',
      'backfill'
    )),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (player_id, badge_id, evidence_key)
);

CREATE INDEX IF NOT EXISTS player_badge_award_player_badge_idx
  ON public.player_badge_award (player_id, badge_id);

CREATE INDEX IF NOT EXISTS player_badge_award_badge_awarded_idx
  ON public.player_badge_award (badge_id, awarded_at DESC);

CREATE TABLE IF NOT EXISTS public.badge_prestige_threshold (
  badge_id text PRIMARY KEY
    CHECK (badge_id IN (
      'loyalty',
      'on_time',
      'practice_master',
      'tournament_guru',
      'champion',
      'rising_star',
      'unstoppable'
    )),
  bronze integer NOT NULL CHECK (bronze > 0),
  silver integer NOT NULL,
  gold integer NOT NULL,
  platinum integer NOT NULL,
  diamond integer NOT NULL,
  mythic integer NOT NULL,
  CHECK (
    silver > bronze
    AND gold > silver
    AND platinum > gold
    AND diamond > platinum
    AND mythic > diamond
  ),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO public.badge_prestige_threshold (
  badge_id, bronze, silver, gold, platinum, diamond, mythic
) VALUES
  ('loyalty', 1, 10, 50, 100, 250, 1000),
  ('on_time', 1, 10, 50, 100, 250, 1000),
  ('practice_master', 1, 10, 50, 100, 250, 1000),
  ('tournament_guru', 1, 4, 12, 26, 52, 104),
  ('champion', 1, 3, 10, 25, 50, 100),
  ('rising_star', 1, 3, 5, 10, 20, 50),
  ('unstoppable', 1, 4, 12, 26, 52, 104)
ON CONFLICT (badge_id) DO NOTHING;

-- Durable practice completion ledger for Practice Master (not personal-best max).
CREATE TABLE IF NOT EXISTS public.player_practice_completion (
  player_id text NOT NULL,
  completion_id text NOT NULL,
  completed_at_ms bigint NOT NULL CHECK (completed_at_ms >= 0),
  utc_date date NOT NULL,
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  rules_version text NOT NULL,
  generator_version text NOT NULL,
  provenance text NOT NULL
    CHECK (provenance IN ('client_reported_practice')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (player_id, completion_id)
);

CREATE INDEX IF NOT EXISTS player_practice_completion_player_date_idx
  ON public.player_practice_completion (player_id, utc_date);

REVOKE ALL ON public.player_badge_award FROM PUBLIC;
REVOKE ALL ON public.badge_prestige_threshold FROM PUBLIC;
REVOKE ALL ON public.player_practice_completion FROM PUBLIC;

REVOKE ALL ON public.player_badge_award FROM pzd_app_runtime;
REVOKE ALL ON public.badge_prestige_threshold FROM pzd_app_runtime;
REVOKE ALL ON public.player_practice_completion FROM pzd_app_runtime;

GRANT SELECT, INSERT ON public.player_badge_award TO pzd_app_runtime;
-- No UPDATE/DELETE: award evidence is append-only / idempotent PK.

GRANT SELECT ON public.badge_prestige_threshold TO pzd_app_runtime;

GRANT SELECT, INSERT ON public.player_practice_completion TO pzd_app_runtime;
