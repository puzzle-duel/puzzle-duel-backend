/**
 * Permanent weekly league settlement. Uses the existing F2-C cutoff:
 * Monday 01:00 UTC. Does not move the staging clock. Delayed FINAL of an
 * older OPEN season is retried after that week's own cutoff.
 */
import type pg from 'pg';
import { utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { weeklyFinalCutoffMs } from '../results/f2c-rankings.mts';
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
  finalizeWeek(weekStart: string, options?: { lockTimeoutMs?: number }): Promise<{ outcome: string }>;
};

/** Try the immediately preceding FINAL first; if it cannot settle, the calendar
 * still advances. Older OPEN weeks are retried without blocking the new week. */
export async function advanceLeagueCalendar(
  pool: pg.Pool,
  rankings: LeagueRankings,
  nowMs: number,
  provenanceKey: string,
): Promise<void> {
  const mondayMs = utcWeekMondayMs(Math.floor(nowMs / 86400000) * 86400000);
  const currentMonday = new Date(mondayMs).toISOString().slice(0, 10);
  const previousMonday = new Date(mondayMs - 7 * 86400000).toISOString().slice(0, 10);
  const open = await pool.query(
    `SELECT week_start::text AS week_start
       FROM league_season
      WHERE state = 'OPEN' AND week_start < $1::date
      ORDER BY week_start ASC`,
    [currentMonday],
  );
  const due = dueLeagueSettlementWeeks(
    nowMs,
    open.rows.map((row) => String(row.week_start).slice(0, 10)),
    currentMonday,
  );
  const attempt = async (weekStart: string): Promise<void> => {
    try {
      const result = await rankings.finalizeWeek(weekStart, { lockTimeoutMs: 5_000 });
      if (result.outcome === 'final') {
        await settleLeagueAfterTrustedFinal(pool, weekStart, provenanceKey);
      }
    } catch {
      // Retry independently on the next tick. Never invent a trusted FINAL.
      console.warn('LEAGUE_SETTLEMENT_RETRY', weekStart);
    }
  };
  if (due.includes(previousMonday)) await attempt(previousMonday);
  await ensureCurrentLeagueSeason(pool, nowMs);
  await drainLeagueProjectionOutboxUntilIdle(pool, provenanceKey);
  for (const weekStart of due) {
    if (weekStart !== previousMonday) await attempt(weekStart);
  }
}

export function startAdaptiveLeagueLifecycleLoop(
  pool: pg.Pool,
  rankings: LeagueRankings,
  options?: { readonly intervalMs?: number; readonly provenanceKey?: string },
): { stop: () => void } {
  const intervalMs = options?.intervalMs ?? 60_000;
  const provenanceKey = options?.provenanceKey ?? process.env.PZD_F2B_PROVENANCE_KEY ?? '';
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      if (!(await leagueSchemaReady(pool))) return;
      const nowRow = await pool.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      );
      const nowMs = Number(nowRow.rows[0]?.ms);
      if (!Number.isSafeInteger(nowMs)) return;
      await advanceLeagueCalendar(pool, rankings, nowMs, provenanceKey);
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
