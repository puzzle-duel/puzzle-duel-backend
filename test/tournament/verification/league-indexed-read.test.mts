import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectionDigest,readLeagueStandings,readLeagueSummit} from '../../../src/tournament/league/league-store.mts';
import {LEAGUE_OWNED_GROUP_SQL,SUMMIT_INDEXED_SEASON_SQL} from '../../../src/tournament/league/summit-top20.mts';
const week='2026-12-21';
function row(i:number,score:number){
  const playerId='p'+i,seriesId='s'+i,provenanceSeal='a'.repeat(64);
  return {player_id:playerId,league_id:'silver',division:0,total_score:String(score),series_count:1,
    evidence:[{series_id:seriesId,player_id:playerId,original_utc_date:week,score_all:String(score),provenance_seal:provenanceSeal,
      projection_digest:projectionDigest({seriesId,playerId,originalUtcDate:week,scoreAll:score,provenanceSeal})}]};
}
const meta={season_id:'s',week_start:week,state:'OPEN',tier_index:2,summit_league_id:'silver',
  summit_division:0,eligible_count:2,revision:'1',actual_tier:2};
test('indexed Summit does one metadata+ordered prefix+evidence statement after schema check',async()=>{
  let queries=0;
  const result=await readLeagueSummit({async query(sql,args){
    queries++;
    if(sql.includes('to_regclass'))return {rows:[{rel:'league_summit_tier',indexed:true}]};
    assert.equal(sql,SUMMIT_INDEXED_SEASON_SQL);
    assert.deepEqual(args,[20]);
    assert.match(sql,/ORDER BY total_score DESC,player_id ASC LIMIT \$1/);
    assert.match(sql,/series_count>0/);
    return {rows:[{...meta,...row(0,100)},{...meta,...row(1,100)}]};
  }},'outsider',null);
  assert.equal(queries,2);
  assert.deepEqual((result.rows as {rank:number;self:boolean}[]).map(r=>[r.rank,r.self]),[[1,false],[1,false]]);
  assert.equal(result.nextCursor,null);
});
test('modern Summit rejects count/tier disagreement and invalid evidence, empty is terminal',async()=>{
  const empty={...meta,tier_index:null,actual_tier:null,eligible_count:null,player_id:null};
  const read=(rows:Record<string,unknown>[])=>readLeagueSummit({async query(sql){
    return sql.includes('to_regclass')?{rows:[{rel:'league_summit_tier',indexed:true}]}:{rows};
  }},'p0',null);
  assert.equal((await read([empty])).summit,null);
  for(const rows of [[{...meta,...row(0,100)}],
      [{...meta,actual_tier:3,...row(0,100)},{...meta,actual_tier:3,...row(1,100)}],
      [{...meta,...row(0,100),total_score:'999'},{...meta,...row(1,100)}]]){
    await assert.rejects(read(rows),/PROJECTION_TAMPERED/);
  }
});
test('owned group reads membership, peer rows and final snapshot together, stable tied ranks and no membership leak',async()=>{
  const groupMeta={season_id:'s',week_start:week,state:'OPEN',tier_index:2,league_id:'silver',division:0,group_id:'g',final_result:null};
  const active={...groupMeta,...row(0,100)},tie={...groupMeta,...row(1,100)},inactive={...groupMeta,...row(2,0),series_count:0,evidence:[]};
  let count=0;
  const result=await readLeagueStandings({async query(sql,args){
    count++;
    if(sql.includes('to_regclass'))return {rows:[{rel:'league_season'}]};
    assert.equal(sql,LEAGUE_OWNED_GROUP_SQL);assert.deepEqual(args,['p1',21]);
    return {rows:[active,tie,inactive]};
  }},'p1');
  assert.equal(count,2);
  assert.deepEqual((result.rows as {rank:number;zone:string;self:boolean}[]).map(r=>[r.rank,r.zone,r.self]),
    [[1,'promote',false],[1,'promote',true],[3,'stay',false]]);
  assert.equal((result.self as {self:boolean}).self,true);
  await assert.rejects(readLeagueStandings({async query(sql){return sql.includes('to_regclass')?
    {rows:[{rel:'league_season'}]}:{rows:[active,tie]};}},'not-member'),/PROJECTION_TAMPERED/);
});
