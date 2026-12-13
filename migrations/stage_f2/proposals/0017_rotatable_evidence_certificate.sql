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
