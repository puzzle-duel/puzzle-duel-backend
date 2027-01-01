-- PZD-79: per-player/week revision for verified evidence. No global writer lock.
-- The read path still obtains the current board and fresh viewer authorization.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner'
     OR to_regclass('public.league_weekly_tier_score_idx') IS NULL
  THEN RAISE EXCEPTION 'LEAGUE_EVIDENCE_REVISION_STAGING_ONLY'; END IF;
END
$guard$;

CREATE TABLE public.league_evidence_revision (
  week_start date NOT NULL,
  player_id text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(week_start,player_id)
);
INSERT INTO public.league_evidence_revision(week_start,player_id)
 SELECT DISTINCT week_start,player_id FROM public.league_verified_score_projection;

-- Row-level revisions are changed transactionally even for owner corrections.
-- A rollback never publishes a token; DELETE retains a tombstone revision so
-- deleting/recreating evidence cannot resurrect a previously accepted token.
-- UUID tokens are independent across workers, restores and process reconnects.
CREATE FUNCTION public.pzd_league_evidence_revision_touch()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $revision$
BEGIN
  IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND (OLD.week_start,OLD.player_id) IS DISTINCT FROM (NEW.week_start,NEW.player_id) THEN
    INSERT INTO public.league_evidence_revision(week_start,player_id,revision)
      SELECT k.week_start,k.player_id,pg_catalog.gen_random_uuid()
      FROM (VALUES(OLD.week_start,OLD.player_id),(NEW.week_start,NEW.player_id)) k(week_start,player_id)
      ORDER BY k.week_start,k.player_id
      ON CONFLICT(week_start,player_id) DO UPDATE SET revision=EXCLUDED.revision;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN
    INSERT INTO public.league_evidence_revision(week_start,player_id,revision)
      VALUES(OLD.week_start,OLD.player_id,pg_catalog.gen_random_uuid())
      ON CONFLICT(week_start,player_id) DO UPDATE SET revision=EXCLUDED.revision;
    RETURN OLD;
  END IF;
  INSERT INTO public.league_evidence_revision(week_start,player_id,revision)
    VALUES(NEW.week_start,NEW.player_id,pg_catalog.gen_random_uuid())
    ON CONFLICT(week_start,player_id) DO UPDATE SET revision=EXCLUDED.revision;
  RETURN NEW;
END
$revision$;
REVOKE ALL ON FUNCTION public.pzd_league_evidence_revision_touch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_league_evidence_revision_touch() TO pzd_app_runtime;
CREATE TRIGGER trg_pzd_league_evidence_revision
 AFTER INSERT OR UPDATE OR DELETE ON public.league_verified_score_projection
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_evidence_revision_touch();

-- TRUNCATE would bypass row triggers. Refuse it rather than leaving stale tokens.
CREATE FUNCTION public.pzd_league_evidence_revision_no_truncate()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $guard$
BEGIN
  RAISE EXCEPTION 'LEAGUE_EVIDENCE_TRUNCATE_FORBIDDEN';
END
$guard$;
REVOKE ALL ON FUNCTION public.pzd_league_evidence_revision_no_truncate() FROM PUBLIC;
CREATE TRIGGER trg_pzd_league_evidence_no_truncate
 BEFORE TRUNCATE ON public.league_verified_score_projection
 FOR EACH STATEMENT EXECUTE FUNCTION public.pzd_league_evidence_revision_no_truncate();

REVOKE ALL ON public.league_evidence_revision FROM PUBLIC,pzd_app_runtime;
GRANT SELECT ON public.league_evidence_revision TO pzd_app_runtime;
