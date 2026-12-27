/** Operator-side, forward-only whole-week preparation.
 * Seven immutable day manifests + 42 private plans commit together.
 * No environment mutation, runtime DDL, network, or implicit activation.
 */
import type pg from 'pg';
import { parseUtcDateMs, utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { lockWeeklySettlement } from '../ingress/series-fence.mts';
import { lockUtcManifestPublication } from '../claims/manifest-publication-lock.mts';
import { readPinnedCelestialDay, insertCelestialDayInTransaction } from './celestial-manifest-store.mts';
import { CELESTIAL_RANKED_RULES, FINAL_CELESTIAL_RANKED_RULES } from '../../engine/dynamic-fun/celestial-ranked.mts';
import { rulesOfManifestState } from '../ruleset/ranked-ruleset.mts';
import type { PinnedDailyManifest } from '../claims/pinned-manifest-registry.mts';

const DAY = 86400000;

export function celestialWeekDates(monday: string): readonly string[] {
  const ms = parseUtcDateMs(monday);
  if (ms === null || utcWeekMondayMs(ms) !== ms) throw new Error('CELESTIAL_CUTOVER_NOT_MONDAY');
  return Object.freeze(Array.from({length:7}, (_,i) => new Date(ms+i*DAY).toISOString().slice(0,10)));
}

export function celestialWeekStart(date: string): string {
  const ms = parseUtcDateMs(date);
  if (ms === null) throw new Error('CELESTIAL_DATE_INVALID');
  return new Date(utcWeekMondayMs(ms)).toISOString().slice(0,10);
}

/** Must run under weekly + publication locks when used by claim or publisher.
 * All seven days must exist, have verified identity, and agree with claims.
 */
export async function assertPreparedCelestialWeek(
  client: pg.PoolClient, monday: string, verifyAllPlans = true,
  expectedRules?: typeof CELESTIAL_RANKED_RULES | typeof FINAL_CELESTIAL_RANKED_RULES,
): Promise<ReadonlyMap<string, PinnedDailyManifest>> {
  const dates = celestialWeekDates(monday);
  const manifests = new Map<string, PinnedDailyManifest>();
  for (const date of dates) {
    const day = await readPinnedCelestialDay(client, date, verifyAllPlans);
    if (!day) throw new Error('CELESTIAL_WEEK_NOT_PREPARED');
    const rules = rulesOfManifestState(day.subgames[0]!.initialState);
    if ((expectedRules !== undefined && rules !== expectedRules) ||
        [...manifests.values()].some(pinned => rulesOfManifestState(pinned.subgames[0]!.initialState) !== rules)) {
      throw new Error('CELESTIAL_WEEK_EPOCH_CONFLICT');
    }
    manifests.set(date, day);
  }
  // Even the cheaper claim-time path checks existence and digest of every
  // private row plan. The claimed day's six payloads are decoded and hashed
  // separately by atomic bootstrap before any entitlement write.
  if (!verifyAllPlans) {
    const plans = await client.query<{manifest_digest:string;subgame_ordinal:number;manifest_id:string;row_plan_digest:string}>(
      `SELECT manifest_digest,subgame_ordinal,manifest_id,row_plan_digest
       FROM tournament_celestial_row_plan WHERE manifest_digest=ANY($1::bpchar[])`,
      [[...manifests.values()].map(day=>day.digest)]);
    const byDigest = new Map([...manifests.values()].map(day=>[day.digest,day]));
    if (plans.rowCount !== 42) throw new Error('CELESTIAL_WEEK_PLAN_MISSING');
    for (const row of plans.rows) {
      const day = byDigest.get(row.manifest_digest.trim());
      const game = day?.subgames[row.subgame_ordinal-1];
      if (!day || !game || row.manifest_id !== day.contentVersion ||
          (game.initialState as {rowPlanDigest?:unknown}).rowPlanDigest !== row.row_plan_digest.trim()) {
        throw new Error('CELESTIAL_WEEK_PLAN_BINDING_INVALID');
      }
    }
  }
  const claims = await client.query<{date:string;manifest_digest:string}>(
    `SELECT DISTINCT to_char(original_utc_date,'YYYY-MM-DD') AS date, manifest_digest
     FROM tournament_daily_claim WHERE original_utc_date=ANY($1::date[])`, [dates]);
  for (const row of claims.rows) {
    if (manifests.get(row.date)?.digest !== row.manifest_digest.trim()) {
      throw new Error('CELESTIAL_WEEK_CLAIM_CONFLICT');
    }
  }
  return manifests;
}

/** Future weeks only. Any already pinned non-Celestial day, existing claim,
 * closed week, or failure aborts the entire operation. A retry before Monday
 * reuses exact stored bytes even after key rotation.
 */
export async function prepareCelestialWeek(
  pool: pg.Pool, monday: string, secret: Uint8Array,
  rules: typeof CELESTIAL_RANKED_RULES | typeof FINAL_CELESTIAL_RANKED_RULES = CELESTIAL_RANKED_RULES,
): Promise<ReadonlyArray<{date:string;digest:string}>> {
  const dates = celestialWeekDates(monday);
  if (secret.byteLength < 32) throw new Error('CELESTIAL_KEY_TOO_SHORT');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockWeeklySettlement(client);
    await lockUtcManifestPublication(client);
    const time = await client.query<{ms:string}>(
      'SELECT floor(extract(epoch from clock_timestamp())*1000)::bigint AS ms');
    const now = Number(time.rows[0]?.ms);
    if (!Number.isSafeInteger(now) || Date.parse(monday+'T00:00:00Z') <= now) {
      throw new Error('CELESTIAL_WEEK_NOT_FUTURE');
    }
    const claims = await client.query(
      'SELECT 1 FROM tournament_daily_claim WHERE original_utc_date=ANY($1::date[]) LIMIT 1', [dates]);
    if (claims.rowCount) throw new Error('CELESTIAL_WEEK_HAS_CLAIMS');
    const closed = await client.query(
      'SELECT 1 FROM tournament_f2c_settlement WHERE week_start=$1::date LIMIT 1', [monday]);
    if (closed.rowCount) throw new Error('CELESTIAL_WEEK_ALREADY_SETTLED');
    // Preflight every existing day before generating any new data.
    for (const date of dates) await readPinnedCelestialDay(client, date);
    for (const date of dates) await insertCelestialDayInTransaction(client, date, secret, rules);
    const verified = await assertPreparedCelestialWeek(client, monday, true, rules);
    await client.query('COMMIT');
    return Object.freeze(dates.map(date=>Object.freeze({date,digest:verified.get(date)!.digest})));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}