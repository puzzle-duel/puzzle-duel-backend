-- PZD-64 staging wrapper. The approved runner owns the transaction and its
-- staging checksum record. Never run this SQL independently.
-- The exact canonical F2 DDL and its own checksum are recorded atomically.
SELECT pg_advisory_xact_lock(-1499745247,424404725);
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::integer NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner' THEN
    RAISE EXCEPTION 'CELESTIAL_STAGING_IDENTITY_REQUIRED';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('0000_schema_history','aa72b442480fc5513d4ef095b65224e117002a5b05fe92b2aa522d41586bc8d9'),
      ('0001_stage_e_gameplay','768c14e050ce58e8765957d4821a9e18fe9e566ae43f500108b72daf97a3d731'),
      ('0002_stage_f1_claim','89760d2335f56b82ab5d4d812588ca1a0650844b975e1fe4384bff9e9381948a'),
      ('0003_f2a_claim_identity','65ebbd53c1fc732b80a46b50aeae3a98573cada75428ab165c50e27f3454a57d'),
      ('0004_f2a_publication','5d24e2f0e1f7b46da6c3108019fcc659af1ff9562c455f026e21ac966972667e'),
      ('0005_f2a_publication_upgrade','29156e4b51c15c8328e32fbbaf08e19da123bfeba5ae7189408804d57d5a9d63'),
      ('0006_f2a_structural_view','3f1ec8b593368ea0cdf0cb341d305db4b32aa852d96e5445c02f4fd41fc24994'),
      ('0007_f2b_immutability','86804353b67c4ab1e7d64a797d52fabcb9f22b4eaf1a847e4736538faac3371b'),
      ('0008_journal_db_receipt','8cc51e67b439988061437c0b355917c218deab9f81cfb5a9d4be9017007ff221'),
      ('0009_f2c_final','c99605e44e9f5e3a1a5ba746b86922c85614e6b6e63725720f8e0e3771e8dd00'),
      ('0010_f2_privileges','150a6631d599f2297f373e5ef7f4d8bd2ff091f7cfbda94d2ec57ffb54d94fd6'),
      ('0011_journal_receipt_immutable','c21df7a167147c999bdced1e1df74efca9e647d26a175118b9933515a3dfb5d8'),
      ('0012_utc_daily_manifest','de8dfe0e30116faa7765cfc717d8dd3fc1efa1aed7170d58be2b65c77b7c951d')
    ) AS expected(migration_id,checksum)
    FULL OUTER JOIN public.pzd_schema_migration actual USING (migration_id)
    WHERE expected.checksum IS DISTINCT FROM actual.checksum
       OR actual.reversible IS DISTINCT FROM false
  ) THEN RAISE EXCEPTION 'CELESTIAL_F2_HISTORY_CONFLICT'; END IF;
END;
$guard$;

-- BEGIN CANONICAL F2 0015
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
-- END CANONICAL F2 0015

INSERT INTO public.pzd_schema_migration(migration_id,checksum,reversible)
VALUES ('0015_celestial_row_plan','1a14abd68e59af00179d264a9c766e2e9241e7c6b54cbeb42917fb6384c5e91f',false);
DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE t.tgrelid='public.tournament_celestial_row_plan'::regclass
      AND t.tgname='trg_pzd_celestial_row_plan_immutable'
      AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal
      AND t.tgtype=58
      AND NOT p.prosecdef AND 'search_path=pg_catalog'=ANY(p.proconfig)
  ) THEN RAISE EXCEPTION 'CELESTIAL_TRIGGER_INVALID'; END IF;
  IF (SELECT relowner FROM pg_class WHERE oid='public.tournament_celestial_row_plan'::regclass)
      <> 'pzd_migration_owner'::regrole
     OR NOT has_table_privilege('pzd_app_runtime','public.tournament_celestial_row_plan','SELECT')
     OR NOT has_table_privilege('pzd_app_runtime','public.tournament_celestial_row_plan','INSERT')
     OR NOT has_table_privilege('pzd_settlement_worker','public.tournament_celestial_row_plan','SELECT')
     OR has_table_privilege('pzd_app_runtime','public.tournament_celestial_row_plan','UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('pzd_settlement_worker','public.tournament_celestial_row_plan','INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('pzd_leaderboard_reader','public.tournament_celestial_row_plan','SELECT')
     OR has_table_privilege('pzd_audit_admin','public.tournament_celestial_row_plan','SELECT')
  THEN RAISE EXCEPTION 'CELESTIAL_PRIVILEGES_INVALID'; END IF;
END;
$verify$;
