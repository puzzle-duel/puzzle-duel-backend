-- PZD-79 v4: additive replay uniqueness; preserve the v3 index and legacy history.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' THEN
    RAISE EXCEPTION 'WOMBO_COMPLETION_STAGING_ONLY';
  END IF;
END;
$guard$;

CREATE UNIQUE INDEX IF NOT EXISTS wombo_completion_final_player_payload_uq
  ON public.wombo_completion (player_id, payload_digest)
  WHERE ruleset_id = 'core-001.wombo.v4';
