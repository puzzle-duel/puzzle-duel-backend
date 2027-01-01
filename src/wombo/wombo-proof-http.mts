/** Existing Wombo replay route, new bounded proof/status protocol. The outer
 * staging handler must authenticate a verified exact account family. */
import type {IncomingMessage,ServerResponse} from 'node:http';
import type pg from 'pg';
import {safeDiagnosticErrorCode} from '../diagnostics/http-correlation.mts';
import {parseWomboProofRequest} from './wombo-proof-protocol.mts';
import {acceptWomboProofChunk,readWomboProofStatus,type WomboInboxLimits} from './wombo-proof-inbox.mts';
const MAX_BODY=4096;
async function readBody(req:IncomingMessage):Promise<unknown>{
  const parts:Buffer[]=[];let length=0;
  for await (const item of req){
    const bytes=Buffer.isBuffer(item)?item:Buffer.from(item);
    length+=bytes.length;if(length>MAX_BODY)throw new Error('WOMBO_BODY_INVALID');
    parts.push(bytes);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}
export async function assertWomboProofApiSchema(pool:pg.Pool):Promise<void>{
  const r=await pool.query<{ready:boolean}>(`SELECT current_database()='pzd_staging' AND NOT pg_is_in_recovery()
    AND current_user='pzd_app_runtime' AND current_setting('server_version_num')::int BETWEEN 180000 AND 189999
    AND has_column_privilege(current_user,'public.wombo_proof_upload','completion_id','INSERT')
    AND NOT has_any_column_privilege(current_user,'public.wombo_proof_upload','UPDATE')
    AND has_table_privilege(current_user,'public.wombo_proof_chunk','INSERT')
    AND NOT has_any_column_privilege(current_user,'public.wombo_proof_chunk','UPDATE')
    AND has_table_privilege(current_user,'public.wombo_verification_job','SELECT')
    AND NOT has_any_column_privilege(current_user,'public.wombo_verification_job','INSERT,UPDATE')
    AND has_function_privilege(current_user,'public.pzd_wombo_admit_capacity(text,text,integer,integer)','EXECUTE')
    AND NOT has_function_privilege(current_user,'public.pzd_wombo_expire_partial_slice()','EXECUTE')
    AND NOT has_table_privilege(current_user,'public.wombo_queue_capacity_shard','INSERT,UPDATE,DELETE,TRUNCATE')
    AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.wombo_proof_chunk'::regclass
      AND tgname='trg_pzd_wombo_accept_chunk' AND tgenabled IN('O','A') AND NOT tgisinternal) AS ready`);
  if(r.rows[0]?.ready!==true)throw new Error('WOMBO_API_SCHEMA_REQUIRED');
}
export function createWomboProofHandler(pool:pg.Pool,limits:WomboInboxLimits) {
  // Bounded, process-local throttle in addition to durable account queue
  // admission. No arbitrary cap on the number of moves in a valid game.
  const buckets=new Map<string,{until:number;count:number}>();
  const windowMs=60_000,maxRequests=120,maxAccounts=10_000;
  let nextSweep=0;
  function admit(playerId:string):boolean{
    const now=Date.now();
    if(now>=nextSweep){
      nextSweep=now+windowMs;
      // One bounded sweep a minute, not a per-request population scan.
      for(const [id,b] of buckets)if(now>=b.until)buckets.delete(id);
    }
    const current=buckets.get(playerId);
    if(!current||now>=current.until){
      if(!current&&buckets.size>=maxAccounts)return false;
      buckets.set(playerId,{until:now+windowMs,count:1});return true;
    }
    if(current.count>=maxRequests)return false;
    current.count++;return true;
  }
  return async(req:IncomingMessage,res:ServerResponse,verifiedPlayerId:string):Promise<void>=>{
    const send=(code:number,body:object,retry?:number)=>{
      const safe=code>=400?safeDiagnosticErrorCode((body as {error?:unknown}).error):undefined;
      if(safe)res.setHeader('x-pzd-error-code',safe);
      res.writeHead(code,{'content-type':'application/json','cache-control':'no-store',...(retry?{'retry-after':String(retry)}:{})});
      res.end(JSON.stringify(body));
    };
    if(req.method!=='POST'){send(405,{error:'METHOD_NOT_ALLOWED'});return;}
    if(!admit(verifiedPlayerId)){send(429,{error:'RATE_LIMITED'},60);return;}
    let body:unknown;try{body=await readBody(req);}catch{send(400,{error:'MALFORMED_REQUEST'});return;}
    const proof=parseWomboProofRequest(body);
    if(!proof){send(400,{error:'WOMBO_REQUEST_INVALID'});return;}
    if(proof.kind==='wombo_status_v1'){
      const status=await readWomboProofStatus(pool,verifiedPlayerId,proof.completionId);
      if(!status){send(404,{error:'NOT_FOUND'});return;}
      send(200,status);return;
    }
    const outcome=await acceptWomboProofChunk(pool,verifiedPlayerId,proof,limits);
    if(outcome.kind==='conflict'){send(409,{error:'IDEMPOTENCY_PAYLOAD_CONFLICT'});return;}
    if(outcome.kind==='backpressure'){send(429,{error:'WOMBO_QUEUE_BUSY'},30);return;}
    send(outcome.kind==='duplicate'?200:202,outcome.status);
  };
}
