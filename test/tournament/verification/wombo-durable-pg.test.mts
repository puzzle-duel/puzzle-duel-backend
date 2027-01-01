/** Real disposable PG18 proof inbox / worker test. No staging or production DB. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import type {Move} from '../../../src/engine/core001v3/types.mts';
import {createDisposableProgressionDatabase,destroyDisposableProgressionDatabase} from '../progression/progression-pg-isolation.mts';
import {acceptWomboProofChunk,readWomboProofStatus} from '../../../src/wombo/wombo-proof-inbox.mts';
import {claimWomboProof,retryWomboProof,verifyWomboProofLease} from '../../../src/wombo/wombo-proof-worker.mts';
import {womboRootDigest,womboChunkDigest,type WomboChunkRequest} from '../../../src/wombo/wombo-proof-protocol.mts';
const databaseUrl=process.env.PZD_TEST_DATABASE_URL;
const v=JSON.parse(readFileSync(new URL('../../wombo/natural-terminal-vector.json',import.meta.url),'utf8')) as
  {seed:number;moves:Move[];score:number;bonus:number;bestWave:number};
const zero=JSON.parse(readFileSync(new URL('../../wombo/zero-xp-terminal-vector.json',import.meta.url),'utf8')) as typeof v;
function proof(completionId:string,seed=v.seed,claimedScore=v.score,vector=v):WomboChunkRequest[]{
  const result:WomboChunkRequest[]=[];let prev=womboRootDigest(seed);
  for(let start=0;start<vector.moves.length;start+=16){
    const moves=vector.moves.slice(start,start+16);
    const common={kind:'wombo_chunk_v1',completionId,seed,sequence:start/16,startTurn:start,previousDigest:prev,moves} as const;
    const chunk:WomboChunkRequest=start+moves.length===vector.moves.length
      ?{...common,final:true,claimedScore,claimedBonusMoves:vector.bonus}:{...common,final:false};
    result.push(chunk);prev=womboChunkDigest(chunk)!;
  }
  return result;
}
test('real PG18 Wombo: immutable inbox, role separation, restart, final XP atomicity and duplicate fence',
  {skip:!databaseUrl},async()=>{
  assert.ok(databaseUrl);
  const nonce=randomUUID().replaceAll('-','').slice(0,12),name='pzd_wombo_durable_test_'+nonce;
  const roles={pzd_migration_owner:'pzd79_'+nonce+'_migration_owner',pzd_app_runtime:'pzd79_'+nonce+'_app_runtime',
    pzd_verification_worker:'pzd79_'+nonce+'_verification_worker'};
  const {admin,pool}=await createDisposableProgressionDatabase(databaseUrl,name);
  const created:string[]=[];
  const sql=(filename:string)=>{
    let raw=readFileSync(new URL('../../../migrations/staging/'+filename,import.meta.url),'utf8')
      .replaceAll("'pzd_staging'", "'"+name+"'");
    for(const [original,isolated] of Object.entries(roles))raw=raw.replaceAll(original,isolated);
    return raw;
  };
  const url=new URL(databaseUrl);url.pathname='/'+name;
  let api:pg.Pool|undefined,worker:pg.Pool|undefined;
  const limits={pendingPerPlayer:4,pendingGlobal:1000},player='player-wombo-proof-1';
  try{
    const version=(await pool.query<{version:number}>("SELECT current_setting('server_version_num')::int AS version")).rows[0]!.version;
    assert.ok(version>=180000&&version<190000);
    for(const role of Object.values(roles)){
      await admin.query('CREATE ROLE '+role+' NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS');
      created.push(role);
    }
    await pool.query('GRANT USAGE ON SCHEMA public TO '+Object.values(roles).join(','));
    await pool.query('GRANT CREATE ON SCHEMA public TO '+roles.pzd_migration_owner);
    const ddl=await pool.connect();
    try{
      await ddl.query('SET ROLE '+roles.pzd_migration_owner);
      await ddl.query('CREATE TABLE public.tournament_verification_job(series_id uuid PRIMARY KEY)');
      await ddl.query(sql('0014_player_progression.sql'));
      await ddl.query(sql('0019_wombo_completion.sql'));
      await ddl.query(sql('0025_wombo_durable_verification.sql'));
      const verified=await ddl.query(sql('0025_wombo_durable_verification.verify.sql'));
      assert.ok(Array.isArray(verified)&&verified.some(x=>x.rows[0]?.['?column?']==='PASS'));
      await ddl.query(sql('0027_wombo_upload_capacity.sql'));
      const capacityVerified=await ddl.query(sql('0027_wombo_upload_capacity.verify.sql'));
      assert.ok(Array.isArray(capacityVerified)&&capacityVerified.some(x=>x.rows[0]?.['?column?']==='PASS'));
    }finally{await ddl.query('RESET ROLE').catch(()=>undefined);ddl.release();}
    api=new pg.Pool({connectionString:url.toString(),max:3,options:'-c role='+roles.pzd_app_runtime});
    worker=new pg.Pool({connectionString:url.toString(),max:2,options:'-c role='+roles.pzd_verification_worker});
    const capacity=async()=>{
      const r=await worker!.query<{open:string;pending:string}>(`SELECT sum(open_uploads)::text AS open,
        sum(pending_jobs)::text AS pending FROM public.wombo_queue_capacity_shard`);
      return {open:Number(r.rows[0]!.open),pending:Number(r.rows[0]!.pending)};
    };
    const expire=async()=>Number((await worker!.query<{removed:number}>(
      'SELECT public.pzd_wombo_expire_partial_slice() AS removed')).rows[0]!.removed);
    await assert.rejects(api.query('SELECT public.pzd_wombo_expire_partial_slice()'),{code:'42501'});
    await assert.rejects(worker.query('DELETE FROM public.wombo_proof_chunk'),{code:'42501'});
    await assert.rejects(worker.query('UPDATE public.wombo_queue_capacity_shard SET open_uploads=0'),{code:'42501'});
    // Synthetic incomplete proof only; zero terminal gameplay/reward changes.
    const partialOwner='partial-wombo-fixture',partialId='wombo-partial-expiry',parts:WomboChunkRequest[]=[];
    let previous=womboRootDigest(v.seed);
    for(let i=0;i<130;i++){
      const part:WomboChunkRequest={kind:'wombo_chunk_v1',completionId:partialId,seed:v.seed,
        sequence:i,startTurn:i*16,previousDigest:previous,moves:v.moves.slice(0,16),final:false};
      parts.push(part);previous=womboChunkDigest(part)!;
      assert.equal((await acceptWomboProofChunk(api,partialOwner,part,limits)).kind,'accepted');
    }
    assert.deepEqual(await capacity(),{open:1,pending:0});
    assert.equal(await expire(),0);
    assert.equal((await acceptWomboProofChunk(api,'partial-other',{...parts[0]!,completionId:'another-partial'},{
      pendingPerPlayer:1,pendingGlobal:1})).kind,'backpressure');
    await pool.query("UPDATE public.wombo_proof_upload SET last_chunk_at=clock_timestamp()-interval '25 hours' WHERE completion_id=$1",[partialId]);
    assert.equal(await expire(),128);
    assert.deepEqual(await capacity(),{open:0,pending:0});
    assert.equal(await readWomboProofStatus(api,partialOwner,partialId),null);
    assert.equal((await acceptWomboProofChunk(api,partialOwner,parts[0]!,limits)).kind,'backpressure');
    assert.equal((await acceptWomboProofChunk(api,partialOwner,parts[129]!,limits)).kind,'conflict');
    assert.equal(await expire(),2);
    assert.equal((await acceptWomboProofChunk(api,partialOwner,parts[0]!,limits)).kind,'accepted');
    await pool.query("UPDATE public.wombo_proof_upload SET last_chunk_at=clock_timestamp()-interval '25 hours' WHERE completion_id=$1",[partialId]);
    assert.equal(await expire(),1);
    assert.deepEqual(await capacity(),{open:0,pending:0});
    const chunks=proof('wombo-proof-natural');
    const first=chunks[0]!,last=chunks.at(-1)!;
    assert.equal((await acceptWomboProofChunk(api,player,first,limits)).kind,'accepted');
    assert.equal((await acceptWomboProofChunk(api,player,first,limits)).kind,'duplicate');
    assert.equal((await acceptWomboProofChunk(api,'different-player',first,limits)).kind,'conflict');
    assert.equal(await readWomboProofStatus(api,'different-player',first.completionId),null);
    const inProgress=await readWomboProofStatus(api,player,first.completionId);
    assert.equal(inProgress?.state,'uploading');
    assert.equal(await claimWomboProof(worker),null);
    for(const c of chunks.slice(1))assert.equal((await acceptWomboProofChunk(api,player,c,limits)).kind,'accepted');
    assert.equal((await readWomboProofStatus(api,player,last.completionId))?.state,'pending');
    assert.deepEqual(await capacity(),{open:0,pending:1});
    const waiting=proof('wombo-capacity-waiting',zero.seed,zero.score,zero);
    for(const c of waiting.slice(0,-1)) assert.equal((await acceptWomboProofChunk(api,'waiting-player',c,limits)).kind,'accepted');
    assert.equal((await acceptWomboProofChunk(api,'waiting-player',waiting.at(-1)!,{pendingPerPlayer:1,pendingGlobal:1})).kind,'backpressure');
    assert.deepEqual(await capacity(),{open:waiting.length>1?1:0,pending:1});
    if(waiting.length>1){
      await pool.query("UPDATE public.wombo_proof_upload SET last_chunk_at=clock_timestamp()-interval '25 hours' WHERE completion_id=$1",[waiting[0]!.completionId]);
      assert.equal(await expire(),waiting.length-1);
    }
    assert.equal((await acceptWomboProofChunk(api,player,last,limits)).kind,'duplicate');
    assert.equal((await acceptWomboProofChunk(api,player,{...last,final:true,claimedScore:v.score+1,claimedBonusMoves:v.bonus},limits)).kind,'conflict');
    await assert.rejects(api.query("UPDATE public.wombo_verification_job SET state='verified'"),{code:'42501'});
    await assert.rejects(api.query("UPDATE public.wombo_proof_upload SET sealed=false"),{code:'42501'});
    await assert.rejects(worker.query("UPDATE public.wombo_proof_chunk SET digest=repeat('a',64)"),{code:'42501'});
    assert.equal((await pool.query('SELECT count(*)::int n FROM public.player_progression_award')).rows[0].n,0);
    let lease=await claimWomboProof(worker);assert.ok(lease);
    await verifyWomboProofLease(worker,lease);
    await assert.rejects(verifyWomboProofLease(worker,lease),/WOMBO_LEASE_OR_EVIDENCE_MISSING/);
    assert.equal((await readWomboProofStatus(api,player,last.completionId))?.state,'pending');
    await worker.end();
    worker=new pg.Pool({connectionString:url.toString(),max:2,options:'-c role='+roles.pzd_verification_worker});
    for(let i=1;i<chunks.length;i++){
      lease=await claimWomboProof(worker);assert.ok(lease);
      await verifyWomboProofLease(worker,lease);
    }
    const done=await readWomboProofStatus(api,player,last.completionId);
    assert.equal(done?.state,'verified');
    assert.deepEqual(await capacity(),{open:0,pending:0});
    assert.equal(await expire(),0);
    const receipt=done?.receipt as {score:number;bonusMoves:number;xpDelta:number;confirmedProfile:{totalXP:number;revision:number}};
    assert.equal(receipt.score,v.score);assert.equal(receipt.bonusMoves,v.bonus);
    assert.equal(receipt.xpDelta,2);assert.equal(receipt.confirmedProfile.totalXP,2);
    assert.equal(receipt.confirmedProfile.revision,1);
    assert.equal((await pool.query('SELECT count(*)::int n FROM public.player_progression_award')).rows[0].n,1);
    assert.equal((await acceptWomboProofChunk(api,player,last,limits)).kind,'duplicate');
    assert.deepEqual(await readWomboProofStatus(api,player,last.completionId),done);
    assert.equal(await claimWomboProof(worker),null);
    // Real naturally ended seed 1: zero score is a terminal success, not
    // pending or a positive XP ledger entry. Check brand-new account and
    // existing account profile snapshot without incrementing revision.
    for(const owner of ['player-wombo-zero',player]){
      const z=proof('wombo-zero-'+owner,zero.seed,zero.score,zero);
      for(const c of z)assert.equal((await acceptWomboProofChunk(api,owner,c,limits)).kind,'accepted');
      for(const _ of z){const l=await claimWomboProof(worker);assert.ok(l);await verifyWomboProofLease(worker,l);}
      const zStatus=await readWomboProofStatus(api,owner,z[0]!.completionId);
      assert.equal(zStatus?.state,'verified');
      const zReceipt=zStatus?.receipt as {score:number;xpDelta:number;xpGranted:boolean;progressionAward:unknown;confirmedProfile:{totalXP:number;revision:number}};
      assert.equal(zReceipt.score,0);assert.equal(zReceipt.xpDelta,0);assert.equal(zReceipt.xpGranted,false);
      assert.equal(zReceipt.progressionAward,null);
      assert.equal(zReceipt.confirmedProfile.totalXP,owner===player?2:0);
      assert.equal(zReceipt.confirmedProfile.revision,owner===player?1:0);
      assert.equal((await acceptWomboProofChunk(api,owner,z.at(-1)!,limits)).kind,'duplicate');
      assert.deepEqual(await readWomboProofStatus(api,owner,z[0]!.completionId),zStatus);
    }
    assert.equal((await pool.query('SELECT count(*)::int n FROM public.player_progression_award')).rows[0].n,1);
    assert.equal(await claimWomboProof(worker),null);
    // Same transcript with a new completion ID cannot mint another XP award.
    const duplicate=proof('wombo-proof-duplicate');
    for(const c of duplicate.slice(0,-1))assert.equal((await acceptWomboProofChunk(api,player,c,limits)).kind,'accepted');
    assert.equal((await acceptWomboProofChunk(api,player,duplicate.at(-1)!,limits)).kind,'accepted');
    assert.equal((await readWomboProofStatus(api,player,duplicate[0]!.completionId))?.state,'rejected');
    assert.equal(await claimWomboProof(worker),null);
    // Different authenticated owner can submit the same natural game, but an
    // incorrect score must be rejected by the replay, not written as XP.
    const forged=proof('wombo-proof-forged',v.seed,v.score+1),other='player-wombo-proof-2';
    for(const c of forged)assert.equal((await acceptWomboProofChunk(api,other,c,limits)).kind,'accepted');
    const fail=await claimWomboProof(worker);assert.ok(fail);
    assert.equal(await retryWomboProof(worker,fail),true);
    // Advance retry availability inside the disposable fixture only.
    await pool.query("UPDATE public.wombo_verification_job SET available_at=clock_timestamp() WHERE completion_id=$1",[forged[0]!.completionId]);
    for(let i=0;i<forged.length;i++){
      const l=await claimWomboProof(worker);assert.ok(l);await verifyWomboProofLease(worker,l);
    }
    assert.equal((await readWomboProofStatus(api,other,forged[0]!.completionId))?.state,'rejected');
    assert.equal((await pool.query('SELECT count(*)::int n FROM public.player_progression_award')).rows[0].n,1);
  }finally{
    await api?.end().catch(()=>undefined);await worker?.end().catch(()=>undefined);
    await destroyDisposableProgressionDatabase(admin,pool,name);
    const cleanup=new pg.Pool({connectionString:databaseUrl,max:1});
    try{for(const role of created.reverse())await cleanup.query('DROP ROLE '+role);}finally{await cleanup.end();}
  }
});
