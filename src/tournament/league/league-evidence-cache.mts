import { SummitProjectionIntegrityError, validateLeagueEvidence } from './summit-top20.mts';
import { AsyncLocalStorage } from 'node:async_hooks';

type Row=Record<string,unknown>;
type Queryable={query(sql:string,params?:readonly unknown[]):Promise<{rows:Row[]}>};
type Digest=Parameters<typeof validateLeagueEvidence>[1];
type Metrics={headerHits:number;headerMisses:number;fullReads:number;rowsValidated:number};
const maxEntries=4096;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const states=new WeakMap<Queryable,{entries:Map<string,string>;metrics:Metrics}>();
// Only the disposable HTTP benchmark calls this scope. It is not an env,
// HTTP or product switch: the comparison executes full proof validation on
// the same pool, with fresh metadata and identical viewer authorization.
const benchmarkFullRead=new AsyncLocalStorage<Queryable>();
export function withFullLeagueEvidenceBenchmark<T>(db:Queryable,work:()=>T):T{
  return benchmarkFullRead.run(db,work);
}

function state(db:Queryable){
  let s=states.get(db);
  if(!s){s={entries:new Map(),metrics:{headerHits:0,headerMisses:0,fullReads:0,rowsValidated:0}};states.set(db,s);}
  return s;
}
export function leagueEvidenceCacheMetrics(db:Queryable):Readonly<Metrics>{
  return {...state(db).metrics};
}

function key(row:Row,allowInactive:boolean):[string,string]{
  const {week_start:week,player_id:player,evidence_revision:revision}=row;
  const score=Number(row.total_score),count=Number(row.series_count);
  if(typeof week!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(week)||
    typeof player!=='string'||player.length===0||
    !Number.isSafeInteger(score)||score<0||
    !Number.isSafeInteger(count)||count<(allowInactive?0:1)||count>7||
    !(typeof revision==='string'&&uuid.test(revision)||revision===null&&count===0))
    throw new SummitProjectionIntegrityError();
  // No viewer, profile, authorization, FINAL result, nickname or payload in
  // RAM. The proof fact is scoped to this DB pool and exact committed
  // player/week/score/count/evidence revision only.
  return [JSON.stringify([week,player]),JSON.stringify([revision,score,count])];
}

function populated(rows:Row[],max:number):Row[]{
  if(rows.length>max)throw new SummitProjectionIntegrityError();
  if(rows.length===1&&rows[0]?.player_id===null)return [];
  const ids=new Set<string>();
  for(const row of rows){
    if(typeof row.player_id!=='string'||ids.has(row.player_id))throw new SummitProjectionIntegrityError();
    ids.add(row.player_id);
  }
  return rows;
}

/** Always read the live board + transactional per-player revision in one
 * statement. A hit reuses only the verified evidence fact; the current
 * membership, ranking order, season state and viewer's FINAL result come
 * from the fresh statement. Misses obtain evidence AND revision in a new
 * complete statement; never pair an old token with a newer proof.
 * Use exclusively on committed pool reads (never an open write transaction).
 * There is no TTL-only authorization, LISTEN delivery dependency, or stale
 * serving on DB failure. Different groups and Summit share neutral facts.
 */
export async function readRevisionVerifiedLeagueBoard(
  db:Queryable,sql:{header:string;full:string},params:readonly unknown[],
  digest:Digest,allowInactive:boolean,max:number,
):Promise<Row[]>{
  const s=state(db);
  if(benchmarkFullRead.getStore()===db){
    const complete=(await db.query(sql.full,params)).rows;
    s.metrics.fullReads++;
    const rows=populated(complete,max);
    for(const row of rows){key(row,allowInactive);validateLeagueEvidence(row,digest,allowInactive);}
    s.metrics.rowsValidated+=rows.length;
    // Deliberately neither read nor populate cache entries in the control.
    return complete;
  }
  const header=(await db.query(sql.header,params)).rows;
  const headerRows=populated(header,max);
  const keys=headerRows.map(row=>key(row,allowInactive));
  if(keys.every(([id,value])=>s.entries.get(id)===value)){
    s.metrics.headerHits++;
    return header;
  }
  s.metrics.headerMisses++;
  const complete=(await db.query(sql.full,params)).rows;
  s.metrics.fullReads++;
  const fullRows=populated(complete,max);
  const verified=fullRows.map(row=>{
    const k=key(row,allowInactive);
    validateLeagueEvidence(row,digest,allowInactive);
    return k;
  });
  // Publish nothing on a partially invalid response.
  for(const [id,value] of verified){
    if(s.entries.has(id))s.entries.delete(id);
    s.entries.set(id,value);
    if(s.entries.size>maxEntries)s.entries.delete(s.entries.keys().next().value!);
  }
  s.metrics.rowsValidated+=verified.length;
  return complete;
}
