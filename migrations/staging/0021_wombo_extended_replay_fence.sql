-- PZD-79 v5: additive replay uniqueness; preserve the v3/v4 indexes and legacy history.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'WOMBO_COMPLETION_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE UNIQUE INDEX IF NOT EXISTS wombo_completion_extended_player_payload_uq
  ON public.wombo_completion (player_id, payload_digest)
  WHERE ruleset_id = 'core-001.wombo.v5';
