-- pzd-migration: 0016_verified_evidence_certificate
-- pzd-requires: 0015_celestial_row_plan
-- pzd-transactional: true
-- pzd-reversible: false
-- pzd-contracts: PZD-66
-- Forward-only schema expansion. Runtime certificate authority remains dormant.
-- Live application requires the approved staging wrapper and operator gate.
CREATE TABLE public.tournament_verified_evidence_certificate (
  series_id UUID PRIMARY KEY,
  revision BIGINT NOT NULL CHECK (revision = 1),
  certificate_version INTEGER NOT NULL CHECK (certificate_version = 2),
  key_id TEXT NOT NULL CHECK (key_id = 'prototype-v1'),
  evidence_digest TEXT NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  result_json JSONB NOT NULL CHECK (jsonb_typeof(result_json) = 'object'),
  certificate_seal TEXT NOT NULL CHECK (certificate_seal ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY (series_id, revision)
    REFERENCES public.tournament_f2b_trusted_provenance(series_id, revision)
);
CREATE FUNCTION public.pzd_reject_verified_evidence_certificate_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_VERIFIED_EVIDENCE_CERTIFICATE'
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
CREATE TRIGGER trg_pzd_verified_evidence_certificate_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.tournament_verified_evidence_certificate
  FOR EACH STATEMENT EXECUTE FUNCTION public.pzd_reject_verified_evidence_certificate_mutation();
ALTER TABLE public.tournament_verified_evidence_certificate OWNER TO pzd_migration_owner;
ALTER FUNCTION public.pzd_reject_verified_evidence_certificate_mutation() OWNER TO pzd_migration_owner;
REVOKE ALL ON public.tournament_verified_evidence_certificate FROM PUBLIC, pzd_app_runtime, pzd_leaderboard_reader, pzd_settlement_worker, pzd_audit_admin;
GRANT SELECT, INSERT ON public.tournament_verified_evidence_certificate TO pzd_app_runtime;
GRANT SELECT ON public.tournament_verified_evidence_certificate TO pzd_settlement_worker;
REVOKE ALL ON FUNCTION public.pzd_reject_verified_evidence_certificate_mutation() FROM PUBLIC;
