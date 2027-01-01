/**
 * Permanent weekly league settlement. Uses the existing F2-C cutoff:
 * Monday 01:00 UTC. Does not move the staging clock. Delayed FINAL of an
 * older OPEN season is retried after that week's own cutoff.
 */
import type pg from 'pg';
import { StagingVerificationApiAuthority } from '../verification/staging-verification-api.mts';
import type { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';
import { timeAsync, timeSync, withBackgroundPerformance, recordSettlementOutcome } from '../../diagnostics/request-performance.mts';
import { utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { weeklyFinalCutoffMs } from '../results/f2c-rankings.mts';
import { LeagueSettlementRetrySchedule } from './league-settlement-retry.mts';
import {
  drainLeagueProjectionOutboxUntilIdle,
  leagueSchemaReady,
  ensureCurrentLeagueSeason,
  settleLeagueAfterTrustedFinal,
} from './league-store.mts';

export function dueLeagueSettlementWeeks(
  nowMs: number,
  openWeekStarts: readonly string[],
  currentMonday: string,
): string[] {
  return openWeekStarts
    .filter((weekStart) => weekStart < currentMonday && nowMs >= weeklyFinalCutoffMs(weekStart))
    .slice()
    .sort();
}

type LeagueRankings = {
  finalizeWeek(weekStart: string, options?: { lockTimeoutMs?: number; deferLeagueSettlement?: boolean }): Promise<{ outcome: string; reason?: string }>;
};

/** Try the immediately preceding FINAL first; if it cannot settle, the calendar
 * still advances. Older OPEN weeks are retried without blocking the new week. */
export async function advanceLeagueCalendar(
  pool: pg.Pool,
  rankings: LeagueRankings,
  nowMs: number,
  provenanceKey: string,
  retry = new LeagueSettlementRetrySchedule(),
  certificates?: CertifiedResultAuthorityCandidate,
): Promise<void> {
  const mondayMs = utcWeekMondayMs(Math.floor(nowMs / 86400000) * 86400000);
  const currentMonday = new Date(mondayMs).toISOString().slice(0, 10);
  const previousMonday = new Date(mondayMs - 7 * 86400000).toISOString().slice(0, 10);
  const open = await timeAsync('league_tick_open_weeks', () => pool.query(
    `SELECT week_start::text AS week_start
       FROM league_season
      WHERE state = 'OPEN' AND week_start < $1::date
      ORDER BY week_start ASC`,
    [currentMonday],
  ));
  const due = dueLeagueSettlementWeeks(
    nowMs,
    open.rows.map((row) => String(row.week_start).slice(0, 10)),
    currentMonday,
  );
  retry.retain(due);
  const attempt = async (weekStart: string): Promise<void> => {
    if (!retry.isReady(weekStart)) return;
    try {
      // F2-C still performs strict replay, all barriers and the original FINAL
      // transaction. Only defer the post-commit league continuation to here.
      const result = await timeAsync('league_tick_finalize', () => rankings.finalizeWeek(weekStart, {
        lockTimeoutMs: 5_000, deferLeagueSettlement: true,
      }));
      if (result.outcome === 'final') {
        const league = await timeAsync('league_tick_projection', () => settleLeagueAfterTrustedFinal(pool, weekStart, provenanceKey, certificates));
        if (league !== 'skipped') {
          recordSettlementOutcome('final');
          retry.succeeded(weekStart);
          return;
        }
        recordSettlementOutcome('projection_pending');
        timeSync('settlement_projection_pending', () => undefined);
      } else {
        recordSettlementOutcome('provisional', result.reason);
        timeSync('settlement_provisional', () => undefined);
      }
      retry.failed(weekStart);
      console.warn('LEAGUE_SETTLEMENT_RETRY', weekStart);
    } catch {
      recordSettlementOutcome('error');
      // Never invent a trusted FINAL. Back off instead of repeatedly replaying
      // the same unresolved week under the global settlement lock.
      retry.failed(weekStart);
      console.warn('LEAGUE_SETTLEMENT_RETRY', weekStart);
    }
  };
  // Preserve the predecessor's first opportunity to finalize before calendar
  // rollover; an unresolved old week cannot starve the new/current season.
  if (due.includes(previousMonday)) await attempt(previousMonday);
  await timeAsync('league_tick_current', () => ensureCurrentLeagueSeason(pool, nowMs));
  await timeAsync('league_tick_outbox', () => drainLeagueProjectionOutboxUntilIdle(pool, provenanceKey, 25, certificates));
  // Bound historical catch-up to one eligible older week per tick. The
  // oldest eligible week advances first; failed weeks enter bounded backoff.
  const older = due.find(weekStart => weekStart !== previousMonday && retry.isReady(weekStart));
  if (older !== undefined) await attempt(older);
}

export function startAdaptiveLeagueLifecycleLoop(
  pool: pg.Pool,
  rankings: LeagueRankings,
  options?: { readonly intervalMs?: number; readonly provenanceKey?: string; readonly diagnosticSink?: (line: string) => void; readonly stagingVerification?: Readonly<{authority:StagingVerificationApiAuthority;certificates:CertifiedResultAuthorityCandidate}> },
): { stop: () => void } {
  if (options?.stagingVerification) {
    if (!(options.stagingVerification.authority instanceof StagingVerificationApiAuthority) ||
        !options.stagingVerification.certificates.usesPublishedQueue) throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
    options.stagingVerification.authority.assertFor(pool);
  }
  const intervalMs = options?.intervalMs ?? 60_000;
  const provenanceKey = options?.provenanceKey ?? process.env.PZD_F2B_PROVENANCE_KEY ?? '';
  const retry = new LeagueSettlementRetrySchedule();
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await withBackgroundPerformance('league_lifecycle', options?.diagnosticSink, async () => {
        if (!(await timeAsync('league_tick_ready', () => leagueSchemaReady(pool)))) return;
        const nowRow = await pool.query(
          `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
        );
        const nowMs = Number(nowRow.rows[0]?.ms);
        if (!Number.isSafeInteger(nowMs)) return;
        await advanceLeagueCalendar(pool, rankings, nowMs, provenanceKey, retry, options?.stagingVerification?.certificates);
      });
    } catch {
      // The next tick retries. Staging time is not accelerated.
      console.warn('LEAGUE_CALENDAR_RETRY');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();
  void tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

