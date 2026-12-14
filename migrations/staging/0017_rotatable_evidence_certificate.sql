-- Candidate staging wrapper: NOT in staging runner discovery. No standalone execution.
SELECT pg_advisory_xact_lock(-1499745247,424404725);
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::integer NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner' THEN
    RAISE EXCEPTION 'CERTIFICATE_STAGING_IDENTITY_REQUIRED';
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
      ('0012_utc_daily_manifest','de8dfe0e30116faa7765cfc717d8dd3fc1efa1aed7170d58be2b65c77b7c951d'),
      ('0015_celestial_row_plan','1a14abd68e59af00179d264a9c766e2e9241e7c6b54cbeb42917fb6384c5e91f'),
      ('0016_verified_evidence_certificate','674092ddb0f29c5057d2f39c18b4e39bd8f6820d868892d4c1c8353d3bdf130a')
    ) AS expected(migration_id,checksum)
    FULL OUTER JOIN public.pzd_schema_migration actual USING (migration_id)
    WHERE expected.checksum IS DISTINCT FROM actual.checksum
       OR actual.reversible IS DISTINCT FROM false
  ) THEN RAISE EXCEPTION 'CERTIFICATE_F2_HISTORY_CONFLICT'; END IF;
END;
$guard$;

DO $verify$
DECLARE checked record;
BEGIN
  SELECT * INTO checked FROM (
SELECT
      EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.tournament_verified_evidence_certificate'::regclass
          AND t.tgname='trg_pzd_verified_evidence_certificate_immutable'
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=58
          AND p.oid='public.pzd_reject_verified_evidence_certificate_mutation()'::regprocedure
          AND NOT p.prosecdef AND 'search_path=pg_catalog'=ANY(p.proconfig)
          AND p.proowner='pzd_migration_owner'::regrole) AS trigger_ok,
      ((SELECT relowner FROM pg_class WHERE oid='public.tournament_verified_evidence_certificate'::regclass)='pzd_migration_owner'::regrole
        AND has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','SELECT')
        AND has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','INSERT')
        AND has_table_privilege('pzd_settlement_worker','public.tournament_verified_evidence_certificate','SELECT')
        AND NOT has_table_privilege('pzd_app_runtime','public.tournament_verified_evidence_certificate','UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_settlement_worker','public.tournament_verified_evidence_certificate','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_leaderboard_reader','public.tournament_verified_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_audit_admin','public.tournament_verified_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
          WHERE c.oid='public.tournament_verified_evidence_certificate'::regclass AND acl.grantee=0)
      ) AS privileges_ok
  ) AS security;
  IF checked.trigger_ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'CERTIFICATE_TRIGGER_INVALID'; END IF;
  IF checked.privileges_ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'CERTIFICATE_PRIVILEGES_INVALID'; END IF;
END;
$verify$;


-- BEGIN CANONICAL CANDIDATE F2 0017
-- pzd-migration: 0017_rotatable_evidence_certificate
-- pzd-requires: 0016_verified_evidence_certificate
-- pzd-transactional: true
-- pzd-reversible: false
-- pzd-contracts: PZD-66
-- PROPOSAL ONLY: outside the canonical migration directory. Not deployable.
-- Preserve 0016 and its immutable prototype rows. Independent v3 key epochs.
CREATE TABLE public.tournament_rotatable_evidence_certificate (
  series_id UUID NOT NULL,
  revision BIGINT NOT NULL CHECK (revision = 1),
  certificate_version INTEGER NOT NULL CHECK (certificate_version = 3),
  key_id TEXT NOT NULL CHECK (key_id ~ '^cert-v[1-9][0-9]{0,8}$'),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  result_json JSONB NOT NULL CHECK (jsonb_typeof(result_json) = 'object'),
  certificate_seal TEXT NOT NULL CHECK (certificate_seal ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (series_id,key_id),
  FOREIGN KEY (series_id,revision)
    REFERENCES public.tournament_f2b_trusted_provenance(series_id,revision)
);
CREATE TRIGGER trg_pzd_rotatable_evidence_certificate_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.tournament_rotatable_evidence_certificate
  FOR EACH STATEMENT EXECUTE FUNCTION public.pzd_reject_verified_evidence_certificate_mutation();
ALTER TABLE public.tournament_rotatable_evidence_certificate OWNER TO pzd_migration_owner;
REVOKE ALL ON public.tournament_rotatable_evidence_certificate FROM PUBLIC, pzd_app_runtime, pzd_leaderboard_reader, pzd_settlement_worker, pzd_audit_admin;
GRANT SELECT, INSERT ON public.tournament_rotatable_evidence_certificate TO pzd_app_runtime;
GRANT SELECT ON public.tournament_rotatable_evidence_certificate TO pzd_settlement_worker;
-- END CANONICAL CANDIDATE F2 0017

INSERT INTO public.pzd_schema_migration(migration_id,checksum,reversible)
VALUES ('0017_rotatable_evidence_certificate','c3e89b85f20b77aa572c68158746acf4a3e3ee570c9465356a56bbc995bc1761',false);
DO $verify$
DECLARE checked record;
BEGIN
  SELECT * INTO checked FROM (
SELECT
      EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid='public.tournament_rotatable_evidence_certificate'::regclass
          AND t.tgname='trg_pzd_rotatable_evidence_certificate_immutable'
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=58
          AND p.oid='public.pzd_reject_verified_evidence_certificate_mutation()'::regprocedure
          AND NOT p.prosecdef AND 'search_path=pg_catalog'=ANY(p.proconfig)
          AND p.proowner='pzd_migration_owner'::regrole) AS trigger_ok,
      ((SELECT relowner FROM pg_class WHERE oid='public.tournament_rotatable_evidence_certificate'::regclass)='pzd_migration_owner'::regrole
        AND has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','SELECT')
        AND has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','INSERT')
        AND has_table_privilege('pzd_settlement_worker','public.tournament_rotatable_evidence_certificate','SELECT')
        AND NOT has_table_privilege('pzd_app_runtime','public.tournament_rotatable_evidence_certificate','UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_settlement_worker','public.tournament_rotatable_evidence_certificate','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_leaderboard_reader','public.tournament_rotatable_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT has_table_privilege('pzd_audit_admin','public.tournament_rotatable_evidence_certificate','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        AND NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
          WHERE c.oid='public.tournament_rotatable_evidence_certificate'::regclass AND acl.grantee=0)
      ) AS privileges_ok
  ) AS security;
  IF checked.trigger_ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'CERTIFICATE_TRIGGER_INVALID'; END IF;
  IF checked.privileges_ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'CERTIFICATE_PRIVILEGES_INVALID'; END IF;
END;
$verify$;

