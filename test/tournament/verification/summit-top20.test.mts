import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readSummitTop20,SUMMIT_LIMIT,SUMMIT_TOP20_SQL,SummitProjectionIntegrityError} from '../../../src/tournament/league/summit-top20.mts';
const input={seasonId:'s1',tierIndex:2,weekStart:'2026-12-21',playerId:'p20'};
type DigestInput=Parameters<Parameters<typeof readSummitTop20>[2]>[0];
const digest=(x:DigestInput)=>[x.seriesId,x.playerId,x.originalUtcDate,x.scoreAll,x.provenanceSeal].join('|');
function row(index:number,score:number){
  const playerId='p'+String(index).padStart(2,'0');
  const x={seriesId:'s'+index,playerId,originalUtcDate:input.weekStart,scoreAll:score,provenanceSeal:'seal'};
  return {player_id:playerId,league_id:'silver',division:0,total_score:String(score),series_count:1,
    evidence:[{series_id:x.seriesId,player_id:playerId,original_utc_date:x.originalUtcDate,score_all:String(score),provenance_seal:x.provenanceSeal,projection_digest:digest(x)}]};
}
test('SQL top cap and tier scope: one batched read, rank ties, no extra row or cursor',async()=>{
  let calls=0;
  const rows=Array.from({length:20},(_,i)=>row(i,i>=18?82:100-i));
  const top=await readSummitTop20({query:async(sql,params)=>{
    calls++;assert.equal(sql,SUMMIT_TOP20_SQL);assert.deepEqual(params,['s1',2,20,input.weekStart]);
    assert.match(sql,/m\.tier_index=\$2/);assert.match(sql,/LIMIT \$3/);
    return {rows};
  }},input,digest);
  assert.equal(calls,1);assert.equal(top.length,SUMMIT_LIMIT);
  assert.deepEqual(top.slice(-2).map(r=>r.rank),[19,19]);
  assert.equal(top.some(r=>r.self),false);
});
test('fewer than twenty highest-tier members are returned without fill',async()=>{
  const top=await readSummitTop20({query:async()=>({rows:[row(0,100),row(1,80)]})},input,digest);
  assert.equal(top.length,2);
});
test('empty eligible result remains empty',async()=>{
  assert.deepEqual(await readSummitTop20({query:async()=>({rows:[]})},input,digest),[]);
});
test('over-cap and unsorted results fail closed',async()=>{
  for(const rows of [Array.from({length:21},(_,i)=>row(i,100-i)),[row(0,20),row(1,100)]]){
    await assert.rejects(readSummitTop20({query:async()=>({rows})},input,digest),SummitProjectionIntegrityError);
  }
});
test('tampered, missing or foreign evidence fails closed',async()=>{
  const a=row(0,100);a.evidence[0]!.score_all='99';
  const b=row(0,100);b.evidence=[];
  const c=row(0,100);c.evidence[0]!.player_id='other';
  const d=row(0,100);d.total_score='101';
  for(const r of [a,b,c,d])await assert.rejects(readSummitTop20({query:async()=>({rows:[r]})},input,digest),SummitProjectionIntegrityError);
});

test('League group uses one SQL evidence read; inactive member stays zero',async()=>{
  const {readLeagueGroupEvidence,LEAGUE_GROUP_EVIDENCE_SQL}=await import('../../../src/tournament/league/summit-top20.mts');
  let calls=0;const active=row(0,100),inactive={...row(1,0),series_count:0,evidence:[]};
  const result=await readLeagueGroupEvidence({query:async(sql,params)=>{
    calls++;assert.equal(sql,LEAGUE_GROUP_EVIDENCE_SQL);assert.deepEqual(params,['s1','g1',21,input.weekStart]);
    return {rows:[active,inactive]};
  }},{seasonId:'s1',groupId:'g1',weekStart:input.weekStart,limit:20},digest);
  assert.equal(calls,1);assert.equal(result.rows.length,2);
});
test('League group overflow and inactive evidence inconsistencies are denied',async()=>{
  const {readLeagueGroupEvidence,LeagueGroupBoundError}=await import('../../../src/tournament/league/summit-top20.mts');
  const scope={seasonId:'s1',groupId:'g1',weekStart:input.weekStart,limit:20};
  await assert.rejects(readLeagueGroupEvidence({query:async()=>({rows:Array.from({length:21},(_,i)=>row(i,100-i))})},scope,digest),LeagueGroupBoundError);
  await assert.rejects(readLeagueGroupEvidence({query:async()=>({rows:[{...row(0,0),series_count:0}]})},scope,digest),SummitProjectionIntegrityError);
});
