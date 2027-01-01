import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {resolveCanonicalStagingPlayer,GUEST_ISSUER} from '../../../src/staging/staging-access-token.mts';
import {PostgresVerifiedIdentitySessionStore} from '../../../src/tournament/auth/postgres-verified-sessions.mts';
import type {VerifiedJwtIdentity} from '../../../src/tournament/auth/pinned-jwt-verifier.mts';
import {createDisposableProgressionDatabase,destroyDisposableProgressionDatabase} from '../progression/progression-pg-isolation.mts';

const player=randomUUID(),family=randomUUID();
test('canonical family check is one request-fresh query, fails closed on missing/other player',async()=>{
  let calls=0,returned:string|null=player;
  const pool={async query(sql:string,params:unknown[]){
    calls++;assert.match(sql,/family_id=\$1::uuid AND f.player_id=\$2::uuid/);
    assert.match(sql,/a.account_class=\$4/);
    assert.match(sql,/f.revoked_at IS NULL/);
    assert.match(sql,/r.used_at IS NULL AND r.expires_at>\$5/);
    assert.match(sql,/m.player_id IS NULL OR m.player_id=f.player_id/);
    assert.deepEqual(params.slice(0,4),[family,player,GUEST_ISSUER,'verified']);
    return {rowCount:returned?1:0,rows:returned?[{player_id:returned}]:[]};
  }} as unknown as pg.Pool;
  const args={pool,playerId:player,familyId:family,expectedAccountType:'verified' as const};
  assert.equal(await resolveCanonicalStagingPlayer(args),player);
  returned=null;await assert.rejects(resolveCanonicalStagingPlayer(args),/UNAUTHENTICATED/);
  returned=randomUUID();await assert.rejects(resolveCanonicalStagingPlayer(args),/UNAUTHENTICATED/);
  await assert.rejects(resolveCanonicalStagingPlayer({...args,familyId:'bad'}),/UNAUTHENTICATED/);
  assert.equal(calls,3);
});
const databaseUrl=process.env.PZD_TEST_DATABASE_URL;
test('PG18 canonical staging identity does not split Wombo and Tournament; revoked/guest/mismatch denied',{skip:!databaseUrl},async()=>{
  assert.ok(databaseUrl);
  const name='pzd_canonical_player_test_'+randomUUID().replaceAll('-','').slice(0,12);
  const {admin,pool}=await createDisposableProgressionDatabase(databaseUrl,name);
  try{
    const store=new PostgresVerifiedIdentitySessionStore(pool,{canonicalStagingSubject:true});
    await store.migrate();
    // Minimal exact-family relational fixture; tests real SQL on disposable PG.
    await pool.query(`CREATE TABLE public.pzd_guest_accounts(player_id uuid PRIMARY KEY,account_class text NOT NULL);
      CREATE TABLE public.pzd_guest_families(family_id uuid PRIMARY KEY,player_id uuid NOT NULL REFERENCES public.pzd_guest_accounts,
        revoked_at timestamptz);
      CREATE TABLE public.pzd_guest_refresh(family_id uuid NOT NULL REFERENCES public.pzd_guest_families,
        used_at timestamptz,expires_at timestamptz NOT NULL)`);
    await pool.query("INSERT INTO public.pzd_guest_accounts VALUES ($1,'verified')",[player]);
    await pool.query("INSERT INTO public.pzd_guest_families(family_id,player_id) VALUES ($1,$2)",[family,player]);
    await pool.query("INSERT INTO public.pzd_guest_refresh(family_id,expires_at) VALUES ($1,clock_timestamp()+interval '10 minutes')",[family]);
    const args={pool,playerId:player,familyId:family,expectedAccountType:'verified' as const};
    assert.equal(await resolveCanonicalStagingPlayer(args),player);
    const identity={issuer:GUEST_ISSUER,subject:player,familyId:family,accountType:'verified',expiresAt:Math.floor(Date.now()/1000)+600} as VerifiedJwtIdentity;
    const opened=await store.openAfterVerifiedJwt(identity);
    assert.equal(opened.playerId,player);
    assert.equal(await resolveCanonicalStagingPlayer(args),player);
    assert.equal((await store.authenticateVerifiedSession(identity,opened.sessionSecret))?.playerId,player);
    await pool.query("UPDATE public.pzd_guest_accounts SET account_class='guest' WHERE player_id=$1",[player]);
    await assert.rejects(resolveCanonicalStagingPlayer(args),/UNAUTHENTICATED/);
    assert.equal(await resolveCanonicalStagingPlayer({...args,expectedAccountType:'guest'}),player);
    await pool.query("UPDATE public.pzd_guest_accounts SET account_class='verified' WHERE player_id=$1",[player]);
    await pool.query("UPDATE public.pzd_guest_families SET revoked_at=clock_timestamp() WHERE family_id=$1",[family]);
    await assert.rejects(resolveCanonicalStagingPlayer(args),/UNAUTHENTICATED/);
    await pool.query("UPDATE public.pzd_guest_families SET revoked_at=NULL WHERE family_id=$1",[family]);
    await pool.query('DELETE FROM public.tournament_auth_session WHERE player_id=$1',[player]);
    await pool.query('UPDATE public.tournament_verified_identity SET player_id=$1 WHERE player_id=$2',[randomUUID(),player]);
    await assert.rejects(resolveCanonicalStagingPlayer(args),/UNAUTHENTICATED/);
    await assert.rejects(store.openAfterVerifiedJwt(identity),/VERIFICATION_CLEAN_STAGING_REQUIRED/);
  }finally{await destroyDisposableProgressionDatabase(admin,pool,name);}
});
