import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {projectionDigest} from '../../../src/tournament/league/league-store.mts';
import {leagueEvidenceCacheMetrics,readRevisionVerifiedLeagueBoard,withFullLeagueEvidenceBenchmark} from '../../../src/tournament/league/league-evidence-cache.mts';
import {SUMMIT_REVISION_HEADER_SQL,SUMMIT_REVISION_FULL_SQL,LEAGUE_GROUP_REVISION_HEADER_SQL,LEAGUE_GROUP_REVISION_FULL_SQL} from '../../../src/tournament/league/summit-top20.mts';

type Row=Record<string,unknown>;
const date='2026-12-21',sql={header:'header',full:'full'};
function proof(playerId:string,score=120,revision=randomUUID()){
  const seriesId=randomUUID(),provenanceSeal='a'.repeat(64);
  return {week_start:date,player_id:playerId,total_score:String(score),series_count:1,evidence_revision:revision,
    evidence:[{series_id:seriesId,player_id:playerId,original_utc_date:date,score_all:String(score),provenance_seal:provenanceSeal,
      projection_digest:projectionDigest({seriesId,playerId,originalUtcDate:date,scoreAll:score,provenanceSeal})}]};
}
function header(row:Row){const {evidence:_,...rest}=row;return rest;}
function fixture(rows:Row[]){
  const f={head:rows.map(header),full:rows,queries:[] as string[],fail:false};
  const db={async query(query:string){f.queries.push(query);if(f.fail)throw new Error('DB_UNAVAILABLE');return {rows:query===sql.header?f.head:f.full};}};
  return {f,db,read:(allowInactive=false)=>readRevisionVerifiedLeagueBoard(db,sql,[],projectionDigest,allowInactive,20)};
}
test('revision cache: current board on every hit, no repeated evidence, pool isolation and DB failure fail closed',async()=>{
  const row=proof('p1'),{f,db,read}=fixture([row]);
  assert.deepEqual(await read(),[row]);assert.deepEqual(await read(),[header(row)]);
  assert.deepEqual(f.queries,['header','full','header']);
  assert.deepEqual(leagueEvidenceCacheMetrics(db),{headerHits:1,headerMisses:1,fullReads:1,rowsValidated:1});
  f.head=[{...header(row),state:'FINAL'}];
  assert.equal((await read())[0]?.state,'FINAL');
  const other=fixture([row]);await other.read();
  assert.deepEqual(other.f.queries,['header','full']);
  f.fail=true;await assert.rejects(read(),/DB_UNAVAILABLE/);
});
test('same-score revision change uses a complete newer snapshot; damaged evidence cannot be cached',async()=>{
  const old=proof('p1'),{f,db,read}=fixture([old]);await read();
  const fresh=proof('p1'),newer=proof('p1',160);
  f.head=[header(fresh)];f.full=[newer];
  assert.deepEqual(await read(),[newer]);f.head=[header(newer)];
  assert.deepEqual(await read(),[header(newer)]);
  const tampered={...newer,evidence_revision:randomUUID(),evidence:[{...newer.evidence[0],projection_digest:'f'.repeat(64)}]};
  f.head=[header(tampered)];f.full=[tampered];await assert.rejects(read(),/PROJECTION_TAMPERED/);
  await assert.rejects(read(),/PROJECTION_TAMPERED/);
  assert.equal(leagueEvidenceCacheMetrics(db).rowsValidated,2);
  f.head=[header(newer)];assert.deepEqual(await read(),[header(newer)]);
});
test('partial invalid board publishes no evidence; missing revisions fail closed except verified zero evidence',async()=>{
  const row=proof('p1'),other=proof('p2'),bad={...other,evidence:[]};
  const {f,db,read}=fixture([row,bad]);await assert.rejects(read(),/PROJECTION_TAMPERED/);
  f.head=[header(row)];f.full=[row];await read();
  assert.equal(leagueEvidenceCacheMetrics(db).fullReads,2);
  f.head=[{...header(row),evidence_revision:null}];await assert.rejects(read(),/PROJECTION_TAMPERED/);
  const empty={week_start:date,player_id:'p3',total_score:'0',series_count:0,evidence_revision:null,evidence:[]};
  f.head=[header(empty)];f.full=[empty];assert.deepEqual(await read(true),[empty]);
  assert.deepEqual(await read(true),[header(empty)]);await assert.rejects(read(),/PROJECTION_TAMPERED/);
});
test('cache header SQL reads revision and current metadata, not full evidence',()=>{
  for(const query of [SUMMIT_REVISION_HEADER_SQL,LEAGUE_GROUP_REVISION_HEADER_SQL]){
    assert.match(query,/league_evidence_revision/);
    assert.doesNotMatch(query,/league_verified_score_projection|jsonb_agg/);
  }
  for(const query of [SUMMIT_REVISION_FULL_SQL,LEAGUE_GROUP_REVISION_FULL_SQL]){
    assert.match(query,/league_evidence_revision/);assert.match(query,/league_verified_score_projection/);
  }
});
test('full evidence control validates every read without replacing warm facts or changing another scope',async()=>{
  const row=proof('p1'),{f,db,read}=fixture([row]);
  await read();
  const [control,normal]=await Promise.all([withFullLeagueEvidenceBenchmark(db,()=>read()),read()]);
  assert.deepEqual(control,[row]);assert.deepEqual(normal,[header(row)]);
  assert.deepEqual(leagueEvidenceCacheMetrics(db),{headerHits:1,headerMisses:1,fullReads:2,rowsValidated:2});
  f.full=[{...row,evidence:[]}];
  await assert.rejects(withFullLeagueEvidenceBenchmark(db,()=>read()),/PROJECTION_TAMPERED/);
  const other=fixture([row]);
  await withFullLeagueEvidenceBenchmark(db,()=>other.read());
  assert.deepEqual(other.f.queries,['header','full']);
  assert.deepEqual(await read(),[header(row)]);
});
