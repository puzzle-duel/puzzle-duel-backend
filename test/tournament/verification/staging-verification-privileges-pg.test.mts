/** Queue DDL/privilege boundary on a disposable PG18 DB. The participant
 * tables below are minimal FK fixtures, NOT a full publication E2E. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { createDisposableProgressionDatabase,destroyDisposableProgressionDatabase } from '../progression/progression-pg-isolation.mts';
import { enqueueVerification,claimVerification,markVerificationPublished } from '../../../src/tournament/verification/verification-queue.mts';

const databaseUrl=process.env.PZD_TEST_DATABASE_URL;
test('staging registered queue: separated roles, immutable receipt, worker-only transitions and verification twin',
  {skip:!databaseUrl},async()=>{
    assert.ok(databaseUrl);
    const nonce=randomUUID().replaceAll('-','').slice(0,12);
    const name='pzd_verification_roles_test_'+nonce;
    const names=Object.fromEntries(['migration_owner','app_runtime','verification_worker',
      'settlement_worker','leaderboard_reader','audit_admin'].map(n=>['pzd_'+n,'pzd79_'+nonce+'_'+n]));
    const role=(kind:string)=>names['pzd_'+kind]!;
    const {admin,pool}=await createDisposableProgressionDatabase(databaseUrl,name);
    const created:string[]=[];
    const fixtureSql=(suffix:string,migration='0022_tournament_verification_queue')=>{
      const raw=readFileSync(new URL('../../../migrations/staging/'+migration+suffix,import.meta.url),'utf8');
      assert.ok(raw.includes("current_database() <> 'pzd_staging'"));
      let sql=raw.replaceAll("current_database() <> 'pzd_staging'", "current_database() <> '"+name+"'");
      for(const [logical,isolated] of Object.entries(names))sql=sql.replaceAll(logical,isolated);
      return sql;
    };
    try{
      const identity=await pool.query("SELECT current_database() AS name,current_setting('server_version_num')::int AS version");
      assert.equal(identity.rows[0].name,name);
      assert.ok(identity.rows[0].version>=180000&&identity.rows[0].version<190000);
      for(const isolated of Object.values(names)){
        await admin.query('CREATE ROLE '+isolated+' NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS');
        created.push(isolated);
      }
      await pool.query('GRANT USAGE ON SCHEMA public TO '+Object.values(names).join(','));
      await pool.query('GRANT CREATE ON SCHEMA public TO '+role('migration_owner'));
      const tx=await pool.connect();
      try{
        const asRole=async(kind:string)=>{await tx.query('RESET ROLE');await tx.query('SET ROLE '+role(kind));};
        await asRole('migration_owner');
        await tx.query(`CREATE TABLE public.pzd_schema_migration(migration_id text PRIMARY KEY,checksum text,reversible boolean);
          INSERT INTO public.pzd_schema_migration VALUES ('0017_rotatable_evidence_certificate',
            'c3e89b85f20b77aa572c68158746acf4a3e3ee570c9465356a56bbc995bc1761',false);
          CREATE TABLE public.tournament_daily_claim(series_id uuid PRIMARY KEY);
          CREATE TABLE public.tournament_rotatable_evidence_certificate(series_id uuid,key_id text,PRIMARY KEY(series_id,key_id));`);
        await tx.query(fixtureSql('.sql'));
        const verified=await tx.query(fixtureSql('.verify.sql'));
        assert.ok(Array.isArray(verified)&&verified.some(result=>result.rows[0]?.['?column?']==='PASS'));
        const legacyId=randomUUID();
        await tx.query('INSERT INTO public.tournament_daily_claim VALUES ($1)',[legacyId]);
        await tx.query('GRANT SELECT,INSERT,UPDATE ON public.tournament_daily_claim TO '+role('app_runtime'));
        await tx.query(fixtureSql('.sql','0024_tournament_verification_protocol'));
        const protocolCheck=await tx.query(fixtureSql('.verify.sql','0024_tournament_verification_protocol'));
        assert.ok(Array.isArray(protocolCheck)&&protocolCheck.some(result=>result.rows[0]?.['?column?']==='PASS'));
        assert.equal((await tx.query('SELECT verification_protocol FROM public.tournament_daily_claim WHERE series_id=$1',[legacyId])).rows[0].verification_protocol,'legacy_sync');
        const seed={seriesId:randomUUID(),evidenceDigest:'e'.repeat(64),finalAdmissionId:randomUUID()};
        await tx.query("INSERT INTO public.tournament_daily_claim(series_id,verification_protocol) VALUES ($1,'deferred_v1')",[seed.seriesId]);
        await asRole('app_runtime');
        await assert.rejects(tx.query("UPDATE public.tournament_daily_claim SET verification_protocol='deferred_v1' WHERE series_id=$1",[legacyId]),/VERIFICATION_PROTOCOL_IMMUTABLE/);
        await tx.query('BEGIN');
        await assert.rejects(enqueueVerification(tx,{...seed,seriesId:legacyId}),/VERIFICATION_PROTOCOL_REQUIRED/);
        await tx.query('ROLLBACK');
        await tx.query('BEGIN');
        assert.equal(await enqueueVerification(tx,seed),'inserted');
        await tx.query('COMMIT');
        await assert.rejects(tx.query("UPDATE public.tournament_verification_job SET state='running'"),{code:'42501'});
        await assert.rejects(tx.query("INSERT INTO public.tournament_verification_job(series_id,evidence_digest,final_admission_id,state) VALUES ($1,$2,$3,'published')",
          [seed.seriesId,seed.evidenceDigest,seed.finalAdmissionId]),{code:'42501'});
        await asRole('settlement_worker');
        assert.equal((await tx.query('SELECT state FROM public.tournament_verification_job')).rows[0].state,'pending');
        await assert.rejects(tx.query('DELETE FROM public.tournament_verification_job'),{code:'42501'});
        await asRole('verification_worker');
        const lease=await claimVerification(tx);
        assert.ok(lease);
        await assert.rejects(tx.query("UPDATE public.tournament_verification_job SET evidence_digest=repeat('f',64)"),{code:'42501'});
        await assert.rejects(tx.query('DELETE FROM public.tournament_verification_job'),{code:'42501'});
        await asRole('migration_owner');
        await assert.rejects(tx.query("UPDATE public.tournament_verification_job SET evidence_digest=repeat('f',64)"),/VERIFICATION_JOB_IMMUTABLE/);
        await tx.query('INSERT INTO public.tournament_rotatable_evidence_certificate VALUES ($1,$2)',[seed.seriesId,'cert-v1']);
        await asRole('verification_worker');
        await tx.query('BEGIN');
        await markVerificationPublished(tx,lease,'cert-v1');
        await tx.query('COMMIT');
        assert.equal(await claimVerification(tx),null);
        await asRole('app_runtime');
        assert.equal((await tx.query('SELECT state FROM public.tournament_verification_job')).rows[0].state,'published');
        await assert.rejects(tx.query("UPDATE public.tournament_verification_job SET badge_projection_pending=false"),{code:'42501'});
        await asRole('migration_owner');
        // The read-only schema verifier must detect a privilege drift.
        await tx.query('GRANT UPDATE(state) ON public.tournament_verification_job TO '+role('app_runtime'));
        await assert.rejects(tx.query(fixtureSql('.verify.sql')),/VERIFY_FAIL: verification role privileges/);
        await tx.query('ROLLBACK');
      }finally{await tx.query('ROLLBACK').catch(()=>undefined);await tx.query('RESET ROLE').catch(()=>undefined);tx.release();}
    }finally{
      await destroyDisposableProgressionDatabase(admin,pool,name);
      const cleanup=new pg.Pool({connectionString:databaseUrl,max:1});
      try{for(const isolated of created.reverse())await cleanup.query('DROP ROLE '+isolated);}
      finally{await cleanup.end();}
    }
});
