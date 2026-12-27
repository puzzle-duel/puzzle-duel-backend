-- PZD-79: verified Wombo completions. Additive. Does not alter tournament replay or XP rules.
-- LIVE APPLY REQUIRES OWNER APPROVAL.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'WOMBO_COMPLETION_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE TABLE IF NOT EXISTS public.wombo_completion (
  completion_id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score >= 0),
  bonus_moves INTEGER NOT NULL CHECK (bonus_moves >= 0),
  ruleset_id TEXT NOT NULL,
  generator_id TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  CONSTRAINT wombo_completion_id_len CHECK (char_length(completion_id) BETWEEN 8 AND 128),
  CONSTRAINT wombo_completion_player_len CHECK (char_length(player_id) BETWEEN 1 AND 128)
);

-- The same verified v3 replay cannot be re-labelled with a new completion ID
-- for additional XP. Historical v1 receipts retain their existing semantics.
CREATE UNIQUE INDEX IF NOT EXISTS wombo_completion_shared_player_payload_uq
  ON public.wombo_completion (player_id, payload_digest)
  WHERE ruleset_id = 'core-001.wombo.v3';

REVOKE ALL ON public.wombo_completion FROM PUBLIC;

-- The isolated app runtime may append/read verified completions, never mutate them.
REVOKE ALL ON public.wombo_completion FROM pzd_app_runtime;
GRANT SELECT, INSERT ON public.wombo_completion TO pzd_app_runtime;
