BEGIN READ ONLY;
DO $verify$
BEGIN
  IF current_database() <> 'pzd_staging' OR current_user <> 'pzd_migration_owner'
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
     OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE
       conrelid='public.league_weekly_score_projection'::regclass
       AND conname='league_weekly_member_tier_fk' AND contype='f' AND convalidated)
     OR NOT EXISTS(SELECT 1 FROM pg_attribute WHERE
       attrelid='public.league_weekly_score_projection'::regclass
       AND attname='tier_index' AND attnotnull AND NOT attisdropped)
     OR NOT EXISTS(SELECT 1 FROM pg_index i WHERE
        i.indexrelid='public.league_weekly_tier_score_idx'::regclass
        AND i.indrelid='public.league_weekly_score_projection'::regclass
        AND i.indisvalid AND i.indisready AND pg_get_indexdef(i.indexrelid)
          LIKE '%(season_id, tier_index, total_score DESC, player_id)%'
        AND pg_get_expr(i.indpred,i.indrelid)='(series_count > 0)')
     OR NOT EXISTS(SELECT 1 FROM pg_index i WHERE
        i.indexrelid='public.league_open_seat_idx'::regclass
        AND i.indrelid='public.league_group_seat'::regclass
        AND i.indisvalid AND i.indisready AND pg_get_indexdef(i.indexrelid)
          LIKE '%(season_id, tier_index, group_id)%'
        AND pg_get_expr(i.indpred,i.indrelid)='(seats_used < capacity)')
     OR (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON t.tgfoid=p.oid
       WHERE NOT t.tgisinternal AND t.tgenabled IN('O','A')
         AND p.proowner='pzd_migration_owner'::regrole AND 'search_path=pg_catalog'=ANY(p.proconfig)
         AND (
           (t.tgrelid='public.league_competition_group'::regclass AND t.tgname='trg_pzd_league_group_seat'
             AND t.tgtype=5 AND p.prosecdef AND p.oid='public.pzd_league_group_seat_insert()'::regprocedure)
           OR (t.tgrelid='public.league_player_membership'::regclass AND t.tgname='trg_pzd_league_member_seat'
             AND t.tgtype=5 AND p.prosecdef AND p.oid='public.pzd_league_member_seat_insert()'::regprocedure)
           OR (t.tgrelid='public.league_competition_group'::regclass AND t.tgname='trg_pzd_league_group_immutable'
             AND t.tgtype=27 AND NOT p.prosecdef AND p.oid='public.pzd_league_membership_immutable()'::regprocedure)
           OR (t.tgrelid='public.league_player_membership'::regclass AND t.tgname='trg_pzd_league_member_immutable'
             AND t.tgtype=27 AND NOT p.prosecdef AND p.oid='public.pzd_league_membership_immutable()'::regprocedure)
           OR (t.tgrelid='public.league_weekly_score_projection'::regclass AND t.tgname='trg_pzd_league_weekly_tier'
             AND t.tgtype=23 AND NOT p.prosecdef AND p.oid='public.pzd_league_weekly_tier_pin()'::regprocedure)
         ))<>5
     OR NOT has_table_privilege('pzd_app_runtime','public.league_group_seat','SELECT')
     OR NOT has_table_privilege('pzd_app_runtime','public.league_tier_group_cursor','SELECT')
     OR has_any_column_privilege('pzd_app_runtime','public.league_group_seat','INSERT,UPDATE')
     OR has_any_column_privilege('pzd_app_runtime','public.league_tier_group_cursor','INSERT,UPDATE')
     OR has_table_privilege('pzd_app_runtime','public.league_group_seat','DELETE,TRUNCATE')
     OR has_table_privilege('pzd_app_runtime','public.league_tier_group_cursor','DELETE,TRUNCATE')
     OR EXISTS(SELECT 1 FROM public.league_competition_group g
       LEFT JOIN public.league_group_seat s USING(season_id,group_id)
       WHERE s.group_id IS NULL OR (s.tier_index,s.capacity) IS DISTINCT FROM (g.tier_index,g.capacity)
       OR s.seats_used<>(SELECT count(*) FROM public.league_player_membership m
         WHERE (m.season_id,m.group_id)=(g.season_id,g.group_id)))
     OR EXISTS(SELECT 1 FROM public.league_tier_group_cursor c
        WHERE c.next_ordinal<>(SELECT count(*) FROM public.league_competition_group g
          WHERE (g.season_id,g.tier_index)=(c.season_id,c.tier_index)))
     OR EXISTS(SELECT 1 FROM public.league_group_seat s
       LEFT JOIN public.league_tier_group_cursor c USING(season_id,tier_index)
       WHERE c.season_id IS NULL)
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
  THEN RAISE EXCEPTION 'VERIFY_FAIL: league indexed hot path'; END IF;
END
$verify$;
SELECT 'PASS';
ROLLBACK;
