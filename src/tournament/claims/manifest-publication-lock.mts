/** Shared transaction lock for all UTC daily manifest publishers.
 * Acquire only after lockWeeklySettlement, matching atomic claim bootstrap.
 * Same key as the existing PZD-48 manifest lock.
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';

export async function lockUtcManifestPublication(client: pg.PoolClient): Promise<void> {
  const digest = createHash('sha256').update('manifest:all-utc-dates:v1').digest();
  await client.query('SELECT pg_advisory_xact_lock($1, $2)',
    [digest.readInt32BE(0), digest.readInt32BE(4)]);
}
