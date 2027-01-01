import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  claimVerification, enqueueVerification, markVerificationPublished, markVerificationRejected,
  renewVerification, retryVerification, type VerificationIdentity, type VerificationLease,
} from '../../../src/tournament/verification/verification-queue.mts';
import {
  createDisposableProgressionDatabase, destroyDisposableProgressionDatabase,
} from '../progression/progression-pg-isolation.mts';

const databaseUrl = process.env.PZD_TEST_DATABASE_URL;

test('PZD-79 durable queue: concurrent claim, replay identity, retry fencing and certificate atomicity', {skip: !databaseUrl}, async () => {
  if (!databaseUrl) return;
  const name = 'pzd_async_verification_test_' + randomUUID().replaceAll('-','').slice(0,12);
  const {admin,pool} = await createDisposableProgressionDatabase(databaseUrl,name);
  try {
    // Minimal referenced table fixtures, not an integration test of F2-B authority.
    await pool.query(`CREATE TABLE public.tournament_daily_claim(series_id UUID PRIMARY KEY);
      CREATE TABLE public.tournament_rotatable_evidence_certificate(
        series_id UUID NOT NULL,key_id TEXT NOT NULL,PRIMARY KEY(series_id,key_id));
      CREATE TABLE public.test_award(source_id UUID PRIMARY KEY);`);
    await pool.query(readFileSync(new URL('../../../migrations/stage_f2/proposals/pzd79_async_verification_queue.sql',import.meta.url),'utf8'));
    const identity: VerificationIdentity = {seriesId:randomUUID(),evidenceDigest:'a'.repeat(64),finalAdmissionId:'receipt-a'};
    await pool.query('INSERT INTO public.tournament_daily_claim VALUES ($1)',[identity.seriesId]);
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      assert.equal(await enqueueVerification(tx,identity),'inserted');
      await tx.query('COMMIT');
      await tx.query('BEGIN');
      assert.equal(await enqueueVerification(tx,identity),'existing');
      await assert.rejects(enqueueVerification(tx,{...identity,evidenceDigest:'b'.repeat(64)}),/VERIFICATION_ADMISSION_CONFLICT/);
      await tx.query('ROLLBACK');

      const claims = await Promise.all([claimVerification(pool),claimVerification(pool)]);
      const leased = claims.filter((job): job is VerificationLease => job !== null);
      assert.equal(leased.length,1);
      const first = leased[0]!;
      assert.equal(first.attempts,1);
      assert.equal(await renewVerification(pool,first),true);
      await pool.query("UPDATE public.tournament_verification_job SET lease_until=clock_timestamp()-interval '1 second' WHERE series_id=$1",[identity.seriesId]);
      const second = await claimVerification(pool);
      assert.ok(second);
      assert.equal(second.attempts,2);
      assert.notEqual(second.leaseId,first.leaseId);
      assert.equal(await renewVerification(pool,first),false);
      assert.equal(await retryVerification(pool,first),false);
      await tx.query('BEGIN');
      // Missing certificate fails the FK; no queue publication.
      await assert.rejects(markVerificationPublished(tx,second,'cert-v1'));
      await tx.query('ROLLBACK');
      await tx.query('BEGIN');
      await tx.query('INSERT INTO public.tournament_rotatable_evidence_certificate VALUES ($1,$2)',[identity.seriesId,'cert-v1']);
      await tx.query('INSERT INTO public.test_award VALUES ($1)',[identity.seriesId]);
      await assert.rejects(markVerificationPublished(tx,first,'cert-v1'),/VERIFICATION_LEASE_LOST/);
      await tx.query('ROLLBACK');
      assert.equal((await pool.query('SELECT * FROM public.test_award')).rowCount,0);
      await tx.query('BEGIN');
      await tx.query('INSERT INTO public.tournament_rotatable_evidence_certificate VALUES ($1,$2)',[identity.seriesId,'cert-v1']);
      await tx.query('INSERT INTO public.test_award VALUES ($1)',[identity.seriesId]);
      await markVerificationPublished(tx,second,'cert-v1');
      await tx.query('COMMIT');
      assert.equal(await claimVerification(pool),null);
      assert.equal((await pool.query('SELECT * FROM public.test_award')).rowCount,1);
      assert.deepEqual((await pool.query('SELECT state,badge_projection_pending FROM public.tournament_verification_job')).rows[0],{state:'published',badge_projection_pending:true});
      await tx.query('BEGIN');
      assert.equal(await enqueueVerification(tx,identity),'existing');
      await tx.query('COMMIT');

      const other: VerificationIdentity = {seriesId:randomUUID(),evidenceDigest:'c'.repeat(64),finalAdmissionId:'receipt-b'};
      await tx.query('BEGIN');
      await tx.query('INSERT INTO public.tournament_daily_claim VALUES ($1)',[other.seriesId]);
      await enqueueVerification(tx,other);
      await tx.query('COMMIT');
      for(let n=1;n<=3;n++) {
        const job=await claimVerification(pool);
        assert.ok(job);
        assert.equal(job.attempts,n);
        assert.equal(await retryVerification(pool,job),true);
        await pool.query('UPDATE public.tournament_verification_job SET available_at=clock_timestamp() WHERE series_id=$1',[other.seriesId]);
      }
      assert.equal(await claimVerification(pool),null);
      assert.equal((await pool.query('SELECT state FROM public.tournament_verification_job WHERE series_id=$1',[other.seriesId])).rows[0]?.state,'quarantined');

      // An exhausted expired row and a new pending row coexist. Both
      // disjoint writes commit in the single claim call, no stale lease can
      // interfere, and a healthy player is not blocked behind quarantine.
      const exhausted:VerificationIdentity={seriesId:randomUUID(),evidenceDigest:'e'.repeat(64),finalAdmissionId:'receipt-exhausted'};
      const healthy:VerificationIdentity={seriesId:randomUUID(),evidenceDigest:'f'.repeat(64),finalAdmissionId:'receipt-healthy'};
      await tx.query('BEGIN');
      for(const id of [exhausted,healthy]){
        await tx.query('INSERT INTO public.tournament_daily_claim VALUES ($1)',[id.seriesId]);
        await enqueueVerification(tx,id);
      }
      await tx.query('COMMIT');
      await pool.query(`UPDATE public.tournament_verification_job SET state='running',attempts=3,
        lease_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE series_id=$1`,
        [exhausted.seriesId,randomUUID()]);
      const healthyLease=await claimVerification(pool);
      assert.equal(healthyLease?.seriesId,healthy.seriesId);
      assert.equal((await pool.query('SELECT state FROM public.tournament_verification_job WHERE series_id=$1',[exhausted.seriesId])).rows[0]?.state,'quarantined');
      await tx.query('BEGIN');
      await markVerificationRejected(tx,healthyLease!);
      await tx.query('COMMIT');

      const invalid: VerificationIdentity = {seriesId:randomUUID(),evidenceDigest:'d'.repeat(64),finalAdmissionId:'receipt-c'};
      await tx.query('BEGIN');
      await tx.query('INSERT INTO public.tournament_daily_claim VALUES ($1)',[invalid.seriesId]);
      await enqueueVerification(tx,invalid);
      await tx.query('COMMIT');
      const invalidLease=await claimVerification(pool);
      assert.ok(invalidLease);
      await tx.query('BEGIN');
      await markVerificationRejected(tx,invalidLease);
      await tx.query('COMMIT');
      assert.equal((await pool.query('SELECT state FROM public.tournament_verification_job WHERE series_id=$1',[invalid.seriesId])).rows[0]?.state,'rejected');
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
  } finally {
    await destroyDisposableProgressionDatabase(admin,pool,name);
  }
});
