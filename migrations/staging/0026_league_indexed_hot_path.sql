-- PZD-79 CPU hot path. Append-only migration; live apply requires approval.
-- Derived indexes and counters only; no scoring, eligibility, ranking or policy changes.
DO $guard$
BEGIN
  IF current_database() <> 'pzd_staging' OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR current_user <> 'pzd_migration_owner'
     OR to_regclass('public.league_weekly_score_projection') IS NULL
  THEN RAISE EXCEPTION 'LEAGUE_INDEX_STAGING_ONLY'; END IF;
END
$guard$;

-- Pin a weekly row to the exact membership. Derive tier, never accept a
-- client-supplied tier. This index is a true ordered prefix of the tier.
ALTER TABLE public.league_player_membership ADD CONSTRAINT league_member_identity_tier_uq
  UNIQUE (season_id,player_id,group_id,tier_index);
ALTER TABLE public.league_weekly_score_projection ADD COLUMN tier_index integer;
UPDATE public.league_weekly_score_projection w SET tier_index=m.tier_index
 FROM public.league_player_membership m
 WHERE (w.season_id,w.player_id,w.group_id)=(m.season_id,m.player_id,m.group_id);
ALTER TABLE public.league_weekly_score_projection ALTER COLUMN tier_index SET NOT NULL;
ALTER TABLE public.league_weekly_score_projection ADD CONSTRAINT league_weekly_member_tier_fk
  FOREIGN KEY (season_id,player_id,group_id,tier_index)
  REFERENCES public.league_player_membership(season_id,player_id,group_id,tier_index);
CREATE INDEX league_weekly_tier_score_idx ON public.league_weekly_score_projection
  (season_id,tier_index,total_score DESC,player_id ASC) WHERE series_count>0;

-- Group availability materialized from real membership, not a repeated
-- GROUP BY and COUNT of the entire tier. No public/runtime direct writes.
CREATE TABLE public.league_group_seat (
  season_id text NOT NULL, group_id text NOT NULL,
  tier_index integer NOT NULL CHECK(tier_index>=0),
  capacity integer NOT NULL CHECK(capacity BETWEEN 1 AND 20),
  seats_used integer NOT NULL CHECK(seats_used BETWEEN 0 AND capacity),
  PRIMARY KEY(season_id,group_id),
  FOREIGN KEY(season_id,group_id) REFERENCES public.league_competition_group(season_id,group_id)
);
CREATE INDEX league_open_seat_idx ON public.league_group_seat(season_id,tier_index,group_id)
  WHERE seats_used<capacity;
CREATE TABLE public.league_tier_group_cursor (
  season_id text NOT NULL REFERENCES public.league_season(season_id),
  tier_index integer NOT NULL CHECK(tier_index>=0),
  next_ordinal integer NOT NULL CHECK(next_ordinal>0),
  PRIMARY KEY(season_id,tier_index)
);
INSERT INTO public.league_group_seat(season_id,group_id,tier_index,capacity,seats_used)
 SELECT g.season_id,g.group_id,g.tier_index,g.capacity,count(m.player_id)::int
 FROM public.league_competition_group g LEFT JOIN public.league_player_membership m
 ON (m.season_id,m.group_id)=(g.season_id,g.group_id)
 GROUP BY g.season_id,g.group_id,g.tier_index,g.capacity;
INSERT INTO public.league_tier_group_cursor(season_id,tier_index,next_ordinal)
 SELECT season_id,tier_index,count(*)::int FROM public.league_competition_group
 GROUP BY season_id,tier_index;

-- Refuse existing corrupted/misaligned state rather than repairing rewards.
DO $check$
BEGIN
  IF EXISTS(SELECT 1 FROM public.league_player_membership m
    JOIN public.league_competition_group g USING(season_id,group_id)
    WHERE (m.tier_index,m.league_id,m.division)
      IS DISTINCT FROM (g.tier_index,g.league_id,g.division))
  OR EXISTS(SELECT 1 FROM public.league_tier_group_cursor c
    CROSS JOIN LATERAL generate_series(0,c.next_ordinal-1) n(i)
    WHERE NOT EXISTS(SELECT 1 FROM public.league_group_seat s
      WHERE s.season_id=c.season_id AND s.tier_index=c.tier_index
        AND s.group_id=c.season_id||':'||c.tier_index::text||':'||n.i::text))
  OR EXISTS(
    WITH totals AS (
      SELECT w.season_id,w.tier_index,m.league_id,m.division,count(*) AS n
      FROM public.league_weekly_score_projection w JOIN public.league_player_membership m
        USING(season_id,player_id) WHERE w.series_count>0
      GROUP BY w.season_id,w.tier_index,m.league_id,m.division
    ), highest AS (
      SELECT DISTINCT ON(season_id) * FROM totals ORDER BY season_id,tier_index DESC
    )
    SELECT 1 FROM highest h FULL JOIN public.league_summit_tier t USING(season_id)
    WHERE (h.tier_index,h.league_id,h.division,h.n)
       IS DISTINCT FROM (t.tier_index,t.league_id,t.division,t.eligible_count::bigint)
  )
  THEN RAISE EXCEPTION 'LEAGUE_DERIVED_STATE_INVALID'; END IF;
END
$check$;

-- Existing application role may insert canonical group/member rows, but
-- only these owner functions may maintain the derived rows.
CREATE FUNCTION public.pzd_league_group_seat_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
DECLARE ordinal integer; season_state text;
BEGIN
  SELECT state INTO STRICT season_state FROM public.league_season
    WHERE season_id=NEW.season_id FOR SHARE;
  IF season_state='FINAL' THEN RAISE EXCEPTION 'LEAGUE_FINAL_IMMUTABLE'; END IF;
  INSERT INTO public.league_tier_group_cursor(season_id,tier_index,next_ordinal)
    VALUES(NEW.season_id,NEW.tier_index,1)
    ON CONFLICT(season_id,tier_index) DO UPDATE SET
      next_ordinal=public.league_tier_group_cursor.next_ordinal+1
    RETURNING next_ordinal-1 INTO ordinal;
  IF NEW.group_id<>(NEW.season_id||':'||NEW.tier_index::text||':'||ordinal::text)
  THEN RAISE EXCEPTION 'LEAGUE_GROUP_ORDINAL_MISMATCH'; END IF;
  INSERT INTO public.league_group_seat(season_id,group_id,tier_index,capacity,seats_used)
    VALUES(NEW.season_id,NEW.group_id,NEW.tier_index,NEW.capacity,0);
  RETURN NEW;
END
$guard$;
CREATE FUNCTION public.pzd_league_member_seat_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
DECLARE season_state text;
BEGIN
  SELECT state INTO STRICT season_state FROM public.league_season
    WHERE season_id=NEW.season_id FOR SHARE;
  IF season_state='FINAL' THEN RAISE EXCEPTION 'LEAGUE_FINAL_IMMUTABLE'; END IF;
  UPDATE public.league_group_seat s SET seats_used=s.seats_used+1
    FROM public.league_competition_group g
    WHERE (s.season_id,s.group_id)=(NEW.season_id,NEW.group_id)
      AND (g.season_id,g.group_id)=(s.season_id,s.group_id)
      AND (g.tier_index,g.league_id,g.division)=(NEW.tier_index,NEW.league_id,NEW.division)
      AND s.seats_used<s.capacity;
  IF NOT FOUND THEN RAISE EXCEPTION 'LEAGUE_GROUP_CAPACITY_OR_IDENTITY'; END IF;
  RETURN NEW;
END
$guard$;
CREATE FUNCTION public.pzd_league_membership_immutable()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $guard$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'LEAGUE_PINNED_MEMBERSHIP'; END IF;
  IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'LEAGUE_PINNED_MEMBERSHIP'; END IF;
  RETURN NEW;
END
$guard$;
CREATE FUNCTION public.pzd_league_weekly_tier_pin()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $guard$
DECLARE pinned integer; season_state text;
BEGIN
  SELECT state INTO STRICT season_state FROM public.league_season
    WHERE season_id=NEW.season_id FOR SHARE;
  IF season_state='FINAL' THEN RAISE EXCEPTION 'LEAGUE_FINAL_IMMUTABLE'; END IF;
  SELECT m.tier_index INTO STRICT pinned FROM public.league_player_membership m
    WHERE (m.season_id,m.player_id,m.group_id)=(NEW.season_id,NEW.player_id,NEW.group_id);
  IF NEW.tier_index IS NOT NULL AND NEW.tier_index<>pinned
  THEN RAISE EXCEPTION 'LEAGUE_WEEKLY_TIER_MISMATCH'; END IF;
  NEW.tier_index:=pinned;
  RETURN NEW;
END
$guard$;
REVOKE ALL ON FUNCTION public.pzd_league_group_seat_insert(),
 public.pzd_league_member_seat_insert(),public.pzd_league_membership_immutable(),
 public.pzd_league_weekly_tier_pin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pzd_league_group_seat_insert(),
 public.pzd_league_member_seat_insert(),public.pzd_league_membership_immutable(),
 public.pzd_league_weekly_tier_pin() TO pzd_app_runtime;
CREATE TRIGGER trg_pzd_league_group_seat AFTER INSERT ON public.league_competition_group
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_group_seat_insert();
CREATE TRIGGER trg_pzd_league_member_seat AFTER INSERT ON public.league_player_membership
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_member_seat_insert();
CREATE TRIGGER trg_pzd_league_group_immutable BEFORE UPDATE OR DELETE ON public.league_competition_group
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_membership_immutable();
CREATE TRIGGER trg_pzd_league_member_immutable BEFORE UPDATE OR DELETE ON public.league_player_membership
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_membership_immutable();
CREATE TRIGGER trg_pzd_league_weekly_tier BEFORE INSERT OR UPDATE ON public.league_weekly_score_projection
 FOR EACH ROW EXECUTE FUNCTION public.pzd_league_weekly_tier_pin();
REVOKE ALL ON public.league_group_seat,public.league_tier_group_cursor FROM PUBLIC,pzd_app_runtime;
GRANT SELECT ON public.league_group_seat,public.league_tier_group_cursor TO pzd_app_runtime;
