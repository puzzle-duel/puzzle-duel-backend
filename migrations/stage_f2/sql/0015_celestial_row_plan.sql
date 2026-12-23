-- pzd-migration: 0015_celestial_row_plan
-- pzd-requires: 0012_utc_daily_manifest
-- pzd-transactional: true
-- pzd-reversible: false
-- pzd-expands: private immutable ranked Celestial Flow row plans
-- pzd-contracts: PZD-64

CREATE TABLE public.tournament_celestial_row_plan (
  manifest_digest CHAR(64) NOT NULL REFERENCES public.tournament_utc_daily_manifest(manifest_digest),
  subgame_ordinal SMALLINT NOT NULL,
  row_plan_version TEXT NOT NULL,
  manifest_id TEXT NOT NULL,
  board_size SMALLINT NOT NULL,
  move_limit SMALLINT NOT NULL,
  row_capacity INTEGER NOT NULL,
  row_payload BYTEA NOT NULL,
  row_plan_digest CHAR(64) NOT NULL,
  PRIMARY KEY (manifest_digest, subgame_ordinal),
  CONSTRAINT celestial_row_plan_digest_hex CHECK (row_plan_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT celestial_row_plan_version CHECK (row_plan_version = 'celestial-flow.row-plan.private.v1'),
  CONSTRAINT celestial_row_plan_manifest_id CHECK (length(manifest_id) BETWEEN 1 AND 256),
  CONSTRAINT celestial_row_plan_ordinal_balance CHECK (
    (subgame_ordinal BETWEEN 1 AND 3 AND board_size = 7 AND move_limit = 21) OR
    (subgame_ordinal BETWEEN 4 AND 5 AND board_size = 6 AND move_limit = 18) OR
    (subgame_ordinal = 6 AND board_size = 5 AND move_limit = 15)
  ),
  CONSTRAINT celestial_row_plan_capacity CHECK (row_capacity = move_limit * 64 + 4),
  CONSTRAINT celestial_row_plan_payload_length CHECK (octet_length(row_payload) = row_capacity * board_size)
);

CREATE FUNCTION public.pzd_reject_celestial_row_plan_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_CELESTIAL_ROW_PLAN'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER trg_pzd_celestial_row_plan_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.tournament_celestial_row_plan
  FOR EACH STATEMENT EXECUTE FUNCTION public.pzd_reject_celestial_row_plan_mutation();

ALTER TABLE public.tournament_celestial_row_plan OWNER TO pzd_migration_owner;
ALTER FUNCTION public.pzd_reject_celestial_row_plan_mutation() OWNER TO pzd_migration_owner;
REVOKE ALL ON public.tournament_celestial_row_plan FROM PUBLIC, pzd_app_runtime, pzd_leaderboard_reader, pzd_settlement_worker, pzd_audit_admin;
GRANT SELECT, INSERT ON public.tournament_celestial_row_plan TO pzd_app_runtime;
GRANT SELECT ON public.tournament_celestial_row_plan TO pzd_settlement_worker;
REVOKE ALL ON FUNCTION public.pzd_reject_celestial_row_plan_mutation() FROM PUBLIC;
