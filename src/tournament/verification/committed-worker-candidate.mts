/** PZD-79 worker adapter for the test-only committed-evidence bridge.
 * Not a process entrypoint; never mount this in the staging HTTP process.
 */
import type pg from 'pg';
import type { F2BPublicationService } from '../results/f2b-publication.mts';
import { claimVerification, retryVerification } from './verification-queue.mts';
import { runVerificationWorker,type VerificationWorkerPort,type WorkerOptions } from './worker-loop.mts';

export function createCommittedWorkerPortCandidate(
  pool: pg.Pool,
  publisher: F2BPublicationService,
  report: VerificationWorkerPort['report'],
): VerificationWorkerPort {
  if(!publisher.testOnlyAtomicCertificateCandidate) throw new Error('VERIFICATION_DEFERRED_CANDIDATE_REQUIRED');
  return {
    claim:()=>claimVerification(pool),
    async verifyAndFinalize(lease){
      // The publisher owns the private proof and issuer. No result or signature
      // from a worker caller can become an authorization token.
      await publisher.verifyAndPublishCommittedCandidate(lease);
    },
    retry:lease=>retryVerification(pool,lease),
    report,
  };
}

export function runCommittedWorkerCandidate(
  pool:pg.Pool,publisher:F2BPublicationService,report:VerificationWorkerPort['report'],options:WorkerOptions,
):Promise<void>{
  return runVerificationWorker(createCommittedWorkerPortCandidate(pool,publisher,report),options);
}
