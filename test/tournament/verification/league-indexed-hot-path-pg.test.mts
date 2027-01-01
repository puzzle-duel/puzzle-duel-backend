/** Real PG18 migration/role/plan regression. Only UUID-named disposable DB. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import {createDisposableProgressionDatabase,destroyDisposableProgressionDatabase} from '../progression/progression-pg-isolation.mts';
import {ensureLateEntrantMembership,projectionDigest,readLeagueStandings,readLeagueSummit,refreshSummitTier} from '../../../src/tournament/league/league-store.mts';
import {SUMMIT_INDEXED_SEASON_SQL,SUMMIT_REVISION_HEADER_SQL,SUMMIT_TOP20_SQL,parseSummitRows} from '../../../src/tournament/league/summit-top20.mts';
import {leagueEvidenceCacheMetrics} from '../../../src/tournament/league/league-evidence-cache.mts';
const databaseUrl=process.env.PZD_TEST_DATABASE_URL;
test('PG18 indexed Summit and seats: real migration, read-only schema verification, Top20 oracle, index plans, rollback and capacity fence',{skip:!databaseUrl},async()=>{
  assert.ok(databaseUrl);
  const nonce=randomUUID().replaceAll('-','').slice(0,12),name='pzd_league_index_test_'+nonce;
  const roles={pzd_migration_owner:'pzd79_'+nonce+'_migration_owner',pzd_app_runtime:'pzd79_'+nonce+'_app_runtime'};
  const {admin,pool}=await createDisposableProgressionDatabase(databaseUrl,name);
  const created:string[]=[];let api:pg.Pool|undefined;
  const file=(id:string)=>{let sql=readFileSync(new URL('../../../migrations/staging/'+id,import.meta.url),'utf8');
    assert.ok(sql.includes("current_database() <> 'pzd_staging'"));
    sql=sql.replaceAll("current_database() <> 'pzd_staging'","current_database() <> '"+name+"'");
    for(const [logical,isolated] of Object.entries(roles))sql=sql.replaceAll(logical,isolated);
    return sql;};
  const migration='0026_league_indexed_hot_path',revisionMigration='0029_league_evidence_revision';
  const date='2026-12-21',season='season:'+date;
  const insertMember=(db:pg.Pool|pg.PoolClient,player:string,tier:number,ordinal:number,league:string)=>db.query(
    `INSERT INTO league_player_membership(season_id,player_id,tier_index,group_id,league_id,division,inactive_streak,assigned_at_ms)
      VALUES($1,$2,$3,$4,$5,0,0,1) ON CONFLICT(season_id,player_id) DO NOTHING`,
    [season,player,tier,season+':'+tier+':'+ordinal,league]);
  try{
    for(const role of Object.values(roles)){
      await admin.query('CREATE ROLE '+role+' NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOINHERIT NOBYPASSRLS');
      created.push(role);
    }
    await pool.query('GRANT USAGE ON SCHEMA public TO '+Object.values(roles).join(','));
    await pool.query('GRANT CREATE ON SCHEMA public TO '+roles.pzd_migration_owner);
    const ddl=await pool.connect();
    try{
      await ddl.query('SET ROLE '+roles.pzd_migration_owner);
      await ddl.query(file('0018_adaptive_league_engine.sql'));
      await ddl.query(`INSERT INTO league_policy_version(policy_id,rule_version,open_main_leagues,subdivision_count,nothingness_open,nothingness_quota,owner_approved,created_at_ms)
        VALUES('p1','league-001.v1',ARRAY['iron','bronze','silver'],1,false,0,true,1)`);
      await ddl.query(`INSERT INTO league_season(season_id,week_start,policy_id,state,lottery_commitment,created_at_ms)
        VALUES($1,$2,'p1','OPEN',repeat('a',64),1)`,[season,date]);
      await ddl.query(`INSERT INTO league_competition_group VALUES($1,$2,0,'iron',0,20)`,[season,season+':0:0']);
      await insertMember(ddl,'old-player',0,0,'iron');
      await ddl.query(`INSERT INTO league_weekly_score_projection(season_id,player_id,group_id,total_score,series_count,projection_digest,updated_at_ms)
        VALUES($1,'old-player',$2,0,0,'old-fixture',1)`,[season,season+':0:0']);
      await ddl.query(file(migration+'.sql'));
      await ddl.query(file(revisionMigration+'.sql'));
      for(const id of [migration,revisionMigration]){
        const verify=await ddl.query(file(id+'.verify.sql'));
        assert.ok(Array.isArray(verify)&&verify.some(result=>result.rows[0]?.['?column?']==='PASS'));
      }
    }finally{await ddl.query('RESET ROLE').catch(()=>undefined);ddl.release();}
    const url=new URL(databaseUrl);url.pathname='/'+name;
    api=new pg.Pool({connectionString:url.toString(),max:6,options:'-c role='+roles.pzd_app_runtime});
    const initial=await api.query('SELECT seats_used FROM league_group_seat WHERE season_id=$1 AND group_id=$2',[season,season+':0:0']);
    assert.equal(initial.rows[0].seats_used,1);
    assert.equal((await api.query("SELECT tier_index FROM league_weekly_score_projection WHERE player_id='old-player'")).rows[0].tier_index,0);
    await assert.rejects(api.query("UPDATE league_group_seat SET seats_used=0"),{code:'42501'});
    await assert.rejects(api.query("UPDATE league_tier_group_cursor SET next_ordinal=100"),{code:'42501'});
    // Two real tiers, 2500 active players in each: enough rows to test a real
    // ordered index prefix rather than a tiny table where a seq scan wins.
    for(const [tier,league] of [[0,'iron'],[1,'bronze']] as const){
      await api.query(`INSERT INTO league_competition_group(season_id,group_id,tier_index,league_id,division,capacity)
        SELECT $1,$1::text||':'||$2::int::text||':'||i::text,$2::int,$3,0,20
        FROM generate_series($4::int,125) i ORDER BY i`,[season,tier,league,tier===0?1:0]);
      await api.query(`INSERT INTO league_player_membership(season_id,player_id,tier_index,group_id,league_id,division,inactive_streak,assigned_at_ms)
        SELECT $1,$2::int::text||'-'||lpad(i::text,5,'0'),$2::int,$1::text||':'||$2::int::text||':'||(i/20)::text,$3,0,0,1
        FROM generate_series($4::int,2499) i ORDER BY i`,[season,tier,league,tier===0?1:0]);
      const evidence=Array.from({length:2500-(tier===0?1:0)},(_,index)=>{
        const i=index+(tier===0?1:0),playerId=tier+'-'+String(i).padStart(5,'0'),scoreAll=(tier===0?1000000:0)+Math.floor(i/3)*100;
        const seriesId=randomUUID(),provenanceSeal='e'.repeat(64);
        return {seriesId,playerId,scoreAll,provenanceSeal,digest:projectionDigest({seriesId,playerId,scoreAll,provenanceSeal,originalUtcDate:date})};
      });
      await api.query(`INSERT INTO league_verified_score_projection(series_id,player_id,original_utc_date,week_start,score_all,score_easy,score_medium,score_hard,on_time_awarded,provenance_seal,projection_digest,written_at_ms)
        SELECT "seriesId"::uuid,"playerId",$2,$2,"scoreAll","scoreAll",0,0,true,"provenanceSeal",digest,1
        FROM jsonb_to_recordset($1::jsonb) AS e("seriesId" text,"playerId" text,"scoreAll" bigint,"provenanceSeal" text,digest text)`,[JSON.stringify(evidence),date]);
      await api.query(`INSERT INTO league_weekly_score_projection(season_id,player_id,group_id,total_score,series_count,projection_digest,updated_at_ms)
        SELECT $1,m.player_id,m.group_id,p.score_all,1,p.projection_digest,1
        FROM league_player_membership m JOIN league_verified_score_projection p ON p.player_id=m.player_id
        WHERE m.season_id=$1 AND m.tier_index=$2`,[season,tier]);
    }
    await refreshSummitTier(api,season,1);
    const first=await readLeagueSummit(api,'0-00001',null);
    const historical=await api.query(SUMMIT_TOP20_SQL,[season,1,20,date]);
    assert.deepEqual(first.rows,parseSummitRows(historical.rows,'0-00001',projectionDigest));
    assert.equal((first.summit as {eligibleCount:number}).eligibleCount,2500);
    assert.equal((first.summit as {tierIndex:number}).tierIndex,1);
    assert.equal(first.nextCursor,null);
    const warm=leagueEvidenceCacheMetrics(api);
    const otherViewer=await readLeagueSummit(api,'1-02499',null);
    assert.equal((otherViewer.rows as Array<{self:boolean}>).filter(r=>r.self).length,1);
    assert.equal(leagueEvidenceCacheMetrics(api).fullReads,warm.fullReads);
    assert.equal(leagueEvidenceCacheMetrics(api).headerHits,warm.headerHits+1);
    await assert.rejects(api.query("UPDATE league_evidence_revision SET revision=gen_random_uuid()"),{code:'42501'});
    await assert.rejects(pool.query("TRUNCATE league_verified_score_projection"),/LEAGUE_EVIDENCE_TRUNCATE_FORBIDDEN/);
    const group=await readLeagueStandings(api,'1-02499');
    assert.equal((group.rows as unknown[]).length,20);
    assert.equal((group.self as {self:boolean}).self,true);
    assert.equal((group.membership as {groupId:string}).groupId,season+':1:124');
    const noGroup=await readLeagueStandings(api,'not-member');
    assert.equal(noGroup.membership,null);assert.deepEqual(noGroup.rows,[]);

    await pool.query('ANALYZE league_weekly_score_projection; ANALYZE league_player_membership; ANALYZE league_verified_score_projection; ANALYZE league_group_seat');
    const plan=(await api.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+SUMMIT_INDEXED_SEASON_SQL,[20])).rows[0]['QUERY PLAN'];
    assert.match(JSON.stringify(plan),/league_weekly_tier_score_idx/);
    const headerPlan=(await api.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+SUMMIT_REVISION_HEADER_SQL,[20])).rows[0]['QUERY PLAN'];
    assert.match(JSON.stringify(headerPlan),/league_weekly_tier_score_idx/);
    assert.doesNotMatch(JSON.stringify(headerPlan),/"Relation Name":"league_verified_score_projection"/);
    const seatPlan=(await api.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT group_id FROM league_group_seat
      WHERE season_id=$1 AND tier_index=0 AND seats_used<capacity ORDER BY group_id LIMIT 1`,[season])).rows[0]['QUERY PLAN'];
    assert.match(JSON.stringify(seatPlan),/league_open_seat_idx/);
    console.log('PZD79_LEAGUE_INDEX_PLAN',JSON.stringify({players:4999,summit:plan,summitRevisionHeader:headerPlan,seat:seatPlan}));
    // Late allocation uses the indexed open seat and the same transaction
    // as the original season lifecycle. Duplicate and rollback do not move it.
    const seat=await api.connect();
    try{
      await seat.query('BEGIN');
      await seat.query('SELECT 1 FROM league_season WHERE season_id=$1 FOR UPDATE',[season]);
      await ensureLateEntrantMembership(seat,'late-a',date,1);
      await ensureLateEntrantMembership(seat,'late-a',date,1);
      assert.equal((await seat.query('SELECT seats_used FROM league_group_seat WHERE season_id=$1 AND group_id=$2',[season,season+':0:125'])).rows[0].seats_used,1);
      await seat.query('ROLLBACK');
    }finally{await seat.query('ROLLBACK').catch(()=>undefined);seat.release();}
    assert.equal((await api.query('SELECT seats_used FROM league_group_seat WHERE season_id=$1 AND group_id=$2',[season,season+':0:125'])).rows[0].seats_used,0);
    // Capacity is atomic even if two transactions contend for the final seat;
    // the database refuses a group overflow even outside the service lock.
    await api.query(`INSERT INTO league_competition_group VALUES($1,$2,2,'silver',0,15)`,[season,season+':2:0']);
    for(let i=0;i<14;i++)await insertMember(api,'silver-'+i,2,0,'silver');
    const raced=await Promise.allSettled([insertMember(api,'silver-last-a',2,0,'silver'),insertMember(api,'silver-last-b',2,0,'silver')]);
    assert.equal(raced.filter(row=>row.status==='fulfilled').length,1);
    assert.equal(raced.filter(row=>row.status==='rejected').length,1);
    assert.equal((await api.query('SELECT seats_used FROM league_group_seat WHERE season_id=$1 AND group_id=$2',[season,season+':2:0'])).rows[0].seats_used,15);
    await assert.rejects(api.query("UPDATE league_weekly_score_projection SET tier_index=0 WHERE player_id='1-02499'"),/LEAGUE_WEEKLY_TIER_MISMATCH/);
    await api.query("UPDATE league_weekly_score_projection SET total_score=total_score+1 WHERE player_id='1-02499'");
    await assert.rejects(readLeagueSummit(api,'old-player',null),/PROJECTION_TAMPERED/);
    await api.query("UPDATE league_weekly_score_projection SET total_score=total_score-1 WHERE player_id='1-02499'");
    // A proof mutation without a score change must invalidate warm RAM facts.
    const token=async()=>String((await api!.query("SELECT revision FROM league_evidence_revision WHERE player_id='1-02499'")).rows[0]?.revision);
    const oldToken=await token();
    const mutation=await pool.connect();
    try{
      await mutation.query('BEGIN');
      await mutation.query("UPDATE league_verified_score_projection SET projection_digest=repeat('f',64) WHERE player_id='1-02499'");
      assert.notEqual(String((await mutation.query("SELECT revision FROM league_evidence_revision WHERE player_id='1-02499'")).rows[0]?.revision),oldToken);
      await mutation.query('ROLLBACK');
    }finally{await mutation.query('ROLLBACK').catch(()=>undefined);mutation.release();}
    assert.equal(await token(),oldToken);
    const beforeRollbackRead=leagueEvidenceCacheMetrics(api);
    await readLeagueSummit(api,'old-player',null);
    assert.equal(leagueEvidenceCacheMetrics(api).fullReads,beforeRollbackRead.fullReads);
    const stored=(await pool.query("SELECT to_jsonb(p) AS value FROM league_verified_score_projection p WHERE player_id='1-02499'")).rows[0]!.value;
    await pool.query("UPDATE league_verified_score_projection SET projection_digest=repeat('f',64) WHERE player_id='1-02499'");
    assert.notEqual(await token(),oldToken);
    await assert.rejects(readLeagueSummit(api,'old-player',null),/PROJECTION_TAMPERED/);
    await assert.rejects(readLeagueStandings(api,'1-02499'),/PROJECTION_TAMPERED/);
    await pool.query("UPDATE league_verified_score_projection SET projection_digest=$1 WHERE player_id='1-02499'",[stored.projection_digest]);
    await readLeagueSummit(api,'old-player',null);
    const restoredToken=await token();
    await pool.query("DELETE FROM league_verified_score_projection WHERE player_id='1-02499'");
    assert.notEqual(await token(),restoredToken);
    await assert.rejects(readLeagueSummit(api,'old-player',null),/PROJECTION_TAMPERED/);
    await pool.query("INSERT INTO league_verified_score_projection SELECT (jsonb_populate_record(NULL::public.league_verified_score_projection,$1::jsonb)).*",[JSON.stringify(stored)]);
    await readLeagueSummit(api,'old-player',null);
    await api.query("UPDATE league_season SET state='FINAL' WHERE season_id=$1",[season]);
    await assert.rejects(insertMember(api,'late-final',0,125,'iron'),/LEAGUE_FINAL_IMMUTABLE/);
    await assert.rejects(api.query("UPDATE league_weekly_score_projection SET total_score=total_score+1 WHERE player_id='1-02499'"),/LEAGUE_FINAL_IMMUTABLE/);
    assert.equal((await readLeagueSummit(api,'old-player',null)).state,'FINAL');
    const verifyClient=await pool.connect();
    try{
      await verifyClient.query('SET ROLE '+roles.pzd_migration_owner);
      for(const id of [migration,revisionMigration]){
        const check=await verifyClient.query(file(id+'.verify.sql'));
        assert.ok(Array.isArray(check)&&check.some(result=>result.rows[0]?.['?column?']==='PASS'));
      }
    }finally{await verifyClient.query('RESET ROLE').catch(()=>undefined);verifyClient.release();}
  }finally{
    await api?.end().catch(()=>undefined);
    await destroyDisposableProgressionDatabase(admin,pool,name);
    const cleanup=new pg.Pool({connectionString:databaseUrl,max:1});
    try{for(const role of created.reverse())await cleanup.query('DROP ROLE '+role);}finally{await cleanup.end();}
  }
});
