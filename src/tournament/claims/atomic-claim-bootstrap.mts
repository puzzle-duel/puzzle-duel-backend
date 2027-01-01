import { rankedClaimAdmission } from '../verification/ranked-queue-admission.mts';
import { StagingVerificationApiAuthority } from '../verification/staging-verification-api.mts';
/**
 * PZD-40 atomic daily claim + Stage E series bootstrap.
 *
 * One PostgreSQL transaction establishes claim row, fence, first challenge,
 * snapshot and active writer binding — or returns the immutable original.
 * Never accepts client playerId/manifestDigest/seriesId as authority.
 */
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { timeAsync } from '../../diagnostics/request-performance.mts';
import {
  bindingInitialJson,
  bindTrustedChallenge,
} from '../adjudication/trusted-challenge.mts';
import {
  LEGACY_RANKED_RULES,
  rulesOfManifestState,
  isCelestialRankedRules,
  type RankedRulesVersion,
} from '../ruleset/ranked-ruleset.mts';
import {
  rankedDynamicFunActivation,
  rulesForNewDailyManifest,
  type RankedDynamicFunActivation,
} from '../ruleset/ranked-dynamic-fun-flag.mts';
import { TRUSTED_GAMEPLAY_DDL } from '../adjudication/postgres-stores.mts';
import type { VerifiedSession } from '../auth/postgres-verified-sessions.mts';
import {
  PostgresSeriesWriterStore,
  SERIES_WRITER_DDL,
} from '../auth/series-writer-binding.mts';
import { lockWeeklySettlement, SERIES_FENCE_DDL } from '../ingress/series-fence.mts';
import { idleDeadlineFrom } from '../ingress/types.mts';
import {
  DAILY_CLAIM_DDL,
  type ImmutableDailyClaim,
} from './postgres-daily-claim.mts';
import { computeSeriesHardCutoffMs } from './hard-cutoff.mts';
import type { PinnedDailyManifest, PinnedManifestRegistry } from './pinned-manifest-registry.mts';
import { lockUtcManifestPublication } from './manifest-publication-lock.mts';
import { assertPreparedCelestialWeek, celestialWeekStart } from '../uat/celestial-week-preparation.mts';
import { rankedCelestialActivation } from '../ruleset/ranked-celestial-flag.mts';
import { loadCelestialEnginesForProof } from '../uat/celestial-manifest-store.mts';
import { isNodeEnvProductionHardDeny } from '../auth/ranked-feature-gate.mts';
import { selectOrCreateUtcDailyManifest } from '../uat/postgres-utc-daily-manifests.mts';

function claimAdvisoryKeys(playerId: string, utcDate: string): [number, number] {
  const digest = createHash('sha256')
    .update(`claim:${playerId}:${utcDate}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export type AtomicClaimResult =
  | {
      ok: true;
      original: boolean;
      claim: ImmutableDailyClaim;
      writerGeneration: number;
      deviceId: string;
      sessionId: string;
    }
  | {
      ok: false;
      reason:
        | 'INVALID_DATE'
        | 'CLAIM_WINDOW_CLOSED'
        | 'MANIFEST_UNAVAILABLE'
        | 'UNAUTHENTICATED'
        | 'CLIENT_UPGRADE_REQUIRED'
        | 'VERIFICATION_QUEUE_BUSY'
        | 'BOOTSTRAP_FAILED';
    };

/** All six subgames must share one ranked ruleset (never mixed within a day). */
export function manifestRulesVersion(manifest: PinnedDailyManifest): RankedRulesVersion | null {
  let rules: RankedRulesVersion | null = null;
  for (const subgame of manifest.subgames) {
    let r: RankedRulesVersion;
    try {
      r = rulesOfManifestState(subgame.initialState);
    } catch {
      return null;
    }
    if (rules !== null && r !== rules) return null;
    rules = r;
  }
  return rules;
}

/** Client-declared ranked rules capability (legacy clients declare none). */
export function clientSupportsRankedRules(
  declared: readonly string[] | undefined,
  rules: RankedRulesVersion,
  celestialTestAllowed = false,
): boolean {
  if (isCelestialRankedRules(rules) && !celestialTestAllowed) return false;
  if (rules === LEGACY_RANKED_RULES) return true;
  return (declared ?? []).includes(rules);
}

function dateMs(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const n = Date.parse(s + 'T00:00:00.000Z');
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === s
    ? n
    : null;
}

function utcWeekStart(dayMs: number): number {
  return dayMs - ((new Date(dayMs).getUTCDay() + 6) % 7) * 86400000;
}

/**
 * Monday 00:00 UTC closes new claims for every earlier week.
 * The bootstrap calls this with the PostgreSQL clock sampled after the
 * weekly settlement lock. An invalid date or timestamp fails closed.
 */
export function claimWindowClosed(nowMs: number, originalUtcDate: string): boolean {
  const requested = dateMs(originalUtcDate);
  if (requested === null || !Number.isSafeInteger(nowMs)) return true;
  const today = Math.floor(nowMs / 86400000) * 86400000;
  return requested < utcWeekStart(today) || requested > today;
}

function mapClaim(row: Record<string, unknown>): ImmutableDailyClaim {
  return {
    seriesId: String(row.series_id),
    playerId: String(row.player_id),
    originalUtcDate: String(row.original_utc_date_text),
    startedAtMs: Number(row.started_at_ms),
    manifestDigest: String(row.manifest_digest),
    status: String(row.status) as ImmutableDailyClaim['status'],
  };
}

export class AtomicDailyClaimBootstrap {
  readonly #pool: pg.Pool;
  readonly #manifests: PinnedManifestRegistry;
  readonly #writers: PostgresSeriesWriterStore;
  readonly #anchorOriginalDevice: boolean;
  readonly #enableUtcDailyManifests: boolean;
  readonly #dynamicFun: RankedDynamicFunActivation;
  readonly #celestialTestEnabled: boolean;
  readonly #stagingVerification: StagingVerificationApiAuthority | null;

  constructor(
    pool: pg.Pool,
    manifests: PinnedManifestRegistry,
    options: {
      anchorOriginalDevice?: boolean;
      enableUtcDailyManifests?: boolean;
      rankedDynamicFun?: RankedDynamicFunActivation;
      celestialTestEnabled?: boolean;
      stagingVerification?: StagingVerificationApiAuthority;
    } = {},
  ) {
    this.#stagingVerification = options.stagingVerification ?? null;
    if (this.#stagingVerification) {
      if (!(this.#stagingVerification instanceof StagingVerificationApiAuthority) || options.celestialTestEnabled) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
      this.#stagingVerification.assertFor(pool);
    }
    this.#celestialTestEnabled = options.celestialTestEnabled === true;
    this.#dynamicFun = options.rankedDynamicFun ?? rankedDynamicFunActivation();
    this.#anchorOriginalDevice = options.anchorOriginalDevice === true;
    this.#enableUtcDailyManifests = options.enableUtcDailyManifests === true;
    this.#pool = pool;
    this.#manifests = manifests;
    this.#writers = new PostgresSeriesWriterStore(pool);
  }

  async migrate(): Promise<void> {
    await this.#pool.query(DAILY_CLAIM_DDL);
    await this.#pool.query(SERIES_FENCE_DDL);
    await this.#pool.query(
      `ALTER TABLE series_fence_state
       ADD COLUMN IF NOT EXISTS thinking_extension_consumed BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await this.#pool.query(TRUSTED_GAMEPLAY_DDL);
    await this.#pool.query(SERIES_WRITER_DDL);
  }

  /**
   * Claim for the verified session's internal player_id only.
   * originalUtcDate is the requested calendar day; window uses DB clock.
   */
  async claimAndBootstrap(args: {
    session: VerifiedSession;
    originalUtcDate: string;
    /** Rules versions the client declared it can render (x-pzd-ranked-rules). */
    clientRankedRules?: readonly string[];
    /** Server-internal test-only gate; never parsed from request body. */
    celestialWireTestAllowed?: boolean;
  }): Promise<AtomicClaimResult> {
    const requested = dateMs(args.originalUtcDate);
    if (requested === null) return { ok: false, reason: 'INVALID_DATE' };
    const client = await timeAsync('claim_pool_acquire', () => this.#pool.connect());
    try {
      await client.query('BEGIN');
      // Before the trusted clock sample, so a claim blocked by FINAL cannot
      // keep a pre-cutoff timestamp and appear after the week is closed.
      await lockWeeklySettlement(client);
      // Serialize concurrent same-player/day starts before unique insert.
      const [k1, k2] = claimAdvisoryKeys(
        args.session.playerId,
        args.originalUtcDate,
      );
      await timeAsync('claim_player_lock', () => client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]));

      const time = await client.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      );
      const now = Number(time.rows[0].ms);
      if (claimWindowClosed(now, args.originalUtcDate)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'CLAIM_WINDOW_CLOSED' };
      }

      // Admission is deliberately soft: already claimed games are never
      // rejected because their eventual H1 must always be durably accepted.
      // No population-wide lock or queue scan on a new claim.
      if(this.#stagingVerification){
        this.#stagingVerification.assertFor(this.#pool);
        if(!await rankedClaimAdmission(client,args.session.playerId,args.originalUtcDate)){
          await client.query('ROLLBACK');return {ok:false,reason:'VERIFICATION_QUEUE_BUSY'};
        }
      }
      const stagingActivation = rankedCelestialActivation();
      const celestialWeekRequired = stagingActivation.enabled &&
        args.originalUtcDate >= stagingActivation.fromUtcDate;
      if (celestialWeekRequired && !this.#enableUtcDailyManifests) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'MANIFEST_UNAVAILABLE' };
      }
      let manifest: PinnedDailyManifest = this.#manifests.requireActive();
      if (this.#enableUtcDailyManifests) {
        // Serialize ALL players' first claim for a UTC day, independently
        // of the existing per-player/day claim lock.
        await timeAsync('claim_manifest_lock', () => lockUtcManifestPublication(client));
        const historical = await client.query(
          `SELECT DISTINCT manifest_digest FROM tournament_daily_claim
           WHERE original_utc_date=$1::date`,
          [args.originalUtcDate],
        );
        if (historical.rows.length > 1) throw new Error('MIXED_DAILY_MANIFEST_DIGEST');
        const previousDigest = historical.rows.length === 1
          ? String(historical.rows[0].manifest_digest) : null;
        const pinnedLegacy = previousDigest ? this.#manifests.get(previousDigest) : null;
        if (celestialWeekRequired) {
          // Never fall back to legacy for a configured Celestial week. The
          // operator must have prepared all seven days atomically first.
          try {
            const prepared = await timeAsync('claim_manifest_prepare', () => assertPreparedCelestialWeek(client, celestialWeekStart(args.originalUtcDate), false, stagingActivation.enabled ? stagingActivation.rulesVersion : undefined));
            manifest = prepared.get(args.originalUtcDate)!;
            if (previousDigest !== null && previousDigest !== manifest.digest) throw new Error('DAILY_MANIFEST_CUTOVER_CONFLICT');
          } catch {
            await client.query('ROLLBACK');
            return { ok: false, reason: 'MANIFEST_UNAVAILABLE' };
          }
        } else if (pinnedLegacy) {
          // On a mid-day opt-in, preserve every existing player's challenge
          // instead of silently giving later arrivals a different set.
          manifest = pinnedLegacy;
        } else {
          manifest = await timeAsync('claim_manifest_prepare', () => selectOrCreateUtcDailyManifest(
            client,
            args.originalUtcDate,
            rulesForNewDailyManifest(args.originalUtcDate, this.#dynamicFun),
          ));
          if (previousDigest !== null && previousDigest !== manifest.digest) {
            throw new Error('DAILY_MANIFEST_CUTOVER_CONFLICT');
          }
        }
      }

      // Explicit legacy-client rejection BEFORE any claim/entitlement write.
      const manifestRules = manifestRulesVersion(manifest);
      if (manifestRules === null) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'MANIFEST_UNAVAILABLE' };
      }
      const celestialTestAllowed = this.#celestialTestEnabled &&
        this.#enableUtcDailyManifests && args.celestialWireTestAllowed === true &&
        !isNodeEnvProductionHardDeny() &&
        !['production','staging','prod'].includes(process.env.PZD_RUNTIME_PROFILE ?? '');
      const celestialStagingAllowed = celestialWeekRequired &&
        this.#enableUtcDailyManifests && args.celestialWireTestAllowed === true;
      if (!clientSupportsRankedRules(args.clientRankedRules, manifestRules, celestialTestAllowed || celestialStagingAllowed)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'CLIENT_UPGRADE_REQUIRED' };
      }

      // Only already persisted, fully verified plans may be claimed; neither
      // staging nor the test path can generate Celestial days implicitly.
      if (isCelestialRankedRules(manifestRules)) {
        // Same six durable, byte/digest/binding checks in one ordered SQL read.
        await timeAsync('claim_plan_verify', () => loadCelestialEnginesForProof(client, manifest));
      }

      if (this.#stagingVerification) {
        this.#stagingVerification.assertFor(this.#pool);
        if (!isCelestialRankedRules(manifestRules)) throw new Error('VERIFICATION_DEFERRED_RULES_REQUIRED');
      }
      const seriesId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO tournament_daily_claim
           (series_id, player_id, original_utc_date, started_at_ms, manifest_digest
            ${this.#stagingVerification ? ', verification_protocol' : ''})
         VALUES ($1, $2, $3::date, $4, $5
            ${this.#stagingVerification ? ", 'deferred_v1'" : ''})
         ON CONFLICT (player_id, original_utc_date) DO NOTHING
         RETURNING *, to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date_text`,
        [
          seriesId,
          args.session.playerId,
          args.originalUtcDate,
          now,
          manifest.digest,
        ],
      );

      if (!inserted.rowCount) {
        const existing = await client.query(
          `SELECT *, to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date_text
           FROM tournament_daily_claim
           WHERE player_id = $1 AND original_utc_date = $2::date`,
          [args.session.playerId, args.originalUtcDate],
        );
        if (!existing.rowCount) throw new Error('CLAIM_CONFLICT_MISSING');
        if (this.#stagingVerification && existing.rows[0]?.verification_protocol !== 'deferred_v1') throw new Error('VERIFICATION_PROTOCOL_INVALID');
        const claim = mapClaim(existing.rows[0]);
        const writer = await timeAsync('claim_writer_bind', () => this.#writers.bindInitial(client, {
          seriesKey: claim.seriesId,
          playerId: args.session.playerId,
          sessionId: args.session.sessionId,
          deviceId: args.session.deviceId,
          nowMs: now,
        }));
        await timeAsync('claim_commit', () => client.query('COMMIT'));
        return {
          ok: true,
          original: false,
          claim,
          writerGeneration: writer.writerGeneration,
          deviceId: writer.deviceId,
          sessionId: writer.sessionId,
        };
      }

      const claim = mapClaim(inserted.rows[0]);
      if (manifest.subgames.length !== 6) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'MANIFEST_UNAVAILABLE' };
      }

      const hardCutoffMs = computeSeriesHardCutoffMs({
        originalUtcDate: claim.originalUtcDate,
        startedAtMs: claim.startedAtMs,
      });
      if (hardCutoffMs === null) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'BOOTSTRAP_FAILED' };
      }

      const assignedAt = new Date(now);
      const idleDeadlineAt = idleDeadlineFrom(assignedAt, 300);
      await client.query(
        `INSERT INTO series_fence_state (
           series_key, board_revision, writer_generation, status,
           idle_deadline_at_ms, hard_cutoff_at_ms, score, results_published,
           last_applied_admission_id, thinking_extension_consumed
         ) VALUES ($1,0,1,'ACTIVE',$2,$3,0,FALSE,NULL,FALSE)`,
        [claim.seriesId, idleDeadlineAt.getTime(), hardCutoffMs],
      );

      // Pin all six challenges at claim time; snapshot only ordinal 1 until Advance.
      for (const subgame of manifest.subgames) {
        const binding = bindTrustedChallenge({
          seriesKey: claim.seriesId,
          playerId: args.session.playerId,
          subgameOrdinal: subgame.ordinal,
          challengeId: subgame.challengeId,
          generatorVersion: subgame.generatorVersion,
          contentVersion: subgame.contentVersion,
          initialStateRaw: subgame.initialState,
          assignedAt,
        });
        await client.query(
          `INSERT INTO trusted_challenge_binding (
             series_key, player_id, subgame_ordinal, challenge_id,
             rules_version, generator_version, content_version,
             initial_state_digest, initial_state_json, assigned_at_ms
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
          [
            claim.seriesId,
            args.session.playerId,
            subgame.ordinal,
            binding.challengeId,
            binding.rulesVersion,
            binding.generatorVersion,
            binding.contentVersion,
            binding.initialStateDigest,
            JSON.stringify(bindingInitialJson(binding)),
            now,
          ],
        );
        if (subgame.ordinal === 1) {
          await client.query(
            `INSERT INTO authoritative_game_snapshot (
               series_key, player_id, subgame_ordinal, challenge_id,
               board_revision, move_cursor, state_hash, score, status,
               terminal_reason, state_json, ledger_admission_seq,
               writer_generation, produced_by_admission_id
             ) VALUES ($1,$2,1,$3,0,0,$4,0,'in_progress',NULL,$5::jsonb,0,1,NULL)`,
            [
              claim.seriesId,
              args.session.playerId,
              binding.challengeId,
              binding.initialStateDigest,
              JSON.stringify(bindingInitialJson(binding)),
            ],
          );
        }
      }

      const writer = await timeAsync('claim_writer_bind', () => this.#writers.bindInitial(client, {
        seriesKey: claim.seriesId,
        playerId: args.session.playerId,
        sessionId: args.session.sessionId,
        deviceId: args.session.deviceId,
        nowMs: now,
      }));
      if (this.#anchorOriginalDevice) {
        // Only the ORIGINAL immutable claim may pin its registered device key.
        // Existing claims never backfill an anchor on a later login.
        const pinned = await client.query(
          `UPDATE tournament_series_writer w SET original_device_credential_id=s.device_credential_id
           FROM tournament_auth_session s
           WHERE w.series_key=$1 AND w.player_id=$2 AND w.session_id=$3
             AND s.session_id=$3 AND s.player_id=$2
             AND s.device_credential_id IS NOT NULL
             AND w.original_device_credential_id IS NULL`,
          [claim.seriesId, args.session.playerId, args.session.sessionId],
        );
        // No new ranked claim with an unanchored writer while recovery is
        // explicitly enabled. Roll back the entire first-claim transaction.
        // Existing claims never reach this block and are never backfilled.
        if (pinned.rowCount !== 1) throw new Error('ORIGINAL_DEVICE_KEY_REQUIRED');
      }

      await timeAsync('claim_commit', () => client.query('COMMIT'));
      return {
        ok: true,
        original: true,
        claim,
        writerGeneration: writer.writerGeneration,
        deviceId: writer.deviceId,
        sessionId: writer.sessionId,
      };
    } catch {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      return { ok: false, reason: 'BOOTSTRAP_FAILED' };
    } finally {
      client.release();
    }
  }

  async getClaimForPlayer(
    playerId: string,
    seriesId: string,
  ): Promise<ImmutableDailyClaim | null> {
    const res = await this.#pool.query(
      `SELECT *, to_char(original_utc_date, 'YYYY-MM-DD') AS original_utc_date_text
       FROM tournament_daily_claim
       WHERE series_id = $1 AND player_id = $2`,
      [seriesId, playerId],
    );
    if (!res.rowCount) return null;
    if (this.#stagingVerification && res.rows[0]?.verification_protocol !== 'deferred_v1') throw new Error('VERIFICATION_PROTOCOL_INVALID');
    return mapClaim(res.rows[0]);
  }
}
