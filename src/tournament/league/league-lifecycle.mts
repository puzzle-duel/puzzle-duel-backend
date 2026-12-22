/**
 * Flag-gated weekly league settlement. Uses the existing F2-C cutoff:
 * Monday 01:00 UTC. Does not move the staging clock. Delayed FINAL of an
 * older OPEN season is retried after that week's own cutoff.
 */
import type pg from 'pg';
import { utcWeekMondayMs } from '../claims/hard-cutoff.mts';
import { weeklyFinalCutoffMs } from '../results/f2c-rankings.mts';
import { adaptiveLeagueEnabled } from './league-flag.mts';
import {
  drainLeagueProjectionOutboxUntilIdle,
  leagueSchemaReady,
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

export function startAdaptiveLeagueLifecycleLoop(
  pool: pg.Pool,
  rankings: { finalizeWeek(weekStart: string): Promise<{ outcome: string }> },
  options?: { readonly intervalMs?: number; readonly provenanceKey?: string },
): { stop: () => void } {
  const intervalMs = options?.intervalMs ?? 60_000;
  const provenanceKey = options?.provenanceKey ?? process.env.PZD_F2B_PROVENANCE_KEY ?? '';
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    if (stopped || running || !adaptiveLeagueEnabled()) return;
    running = true;
    try {
      if (!(await leagueSchemaReady(pool))) return;
      await drainLeagueProjectionOutboxUntilIdle(pool, provenanceKey);
      const nowRow = await pool.query(
        `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
      );
      const nowMs = Number(nowRow.rows[0]?.ms);
      if (!Number.isSafeInteger(nowMs)) return;
      const currentMonday = new Date(utcWeekMondayMs(nowMs)).toISOString().slice(0, 10);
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
      for (const weekStart of due) {
        await rankings.finalizeWeek(weekStart);
        await settleLeagueAfterTrustedFinal(pool, weekStart, provenanceKey);
      }
    } catch {
      // The next tick retries. Staging time is not accelerated.
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
