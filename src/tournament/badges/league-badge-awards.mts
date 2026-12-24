/**
 * PZD-78 Champion / Rising Star awards from authoritative FINAL league results.
 * Temporary standings, OPEN seasons, and pre-activation weeks never mint awards.
 * Client-reported competitive evidence is never accepted.
 */
import type pg from 'pg';
import {
  evaluateChampionFinalized,
  evaluateRisingStarPromotion,
} from './badge-evaluators.mts';
import { utcWeekId } from './badge-milestones.mts';

type Queryable = pg.Pool | pg.PoolClient;

async function relationReady(db: Queryable, name: string): Promise<boolean> {
  const result = await db.query<{ ready: boolean }>(
    `SELECT to_regclass($1) IS NOT NULL AS ready`,
    [`public.${name}`],
  );
  return result.rows[0]?.ready === true;
}

export async function leagueBadgeSchemaReady(db: Queryable): Promise<boolean> {
  return (
    (await relationReady(db, 'player_badge_award')) &&
    (await relationReady(db, 'league_season')) &&
    (await relationReady(db, 'league_season_result')) &&
    (await relationReady(db, 'league_movement_journal'))
  );
}

export interface LeagueBadgeAwardSummary {
  readonly championGranted: number;
  readonly risingStarGranted: number;
  readonly duplicatesPrevented: number;
}

/**
 * Grant Champion and Rising Star from FINAL league_season_result rows joined
 * to league_movement_journal and the season settlement id.
 *
 * Champion: active participant, finalized competition rank 1. Canonical league
 * ranking shares rank 1 when top scores tie, so each tied active leader is
 * awarded once for that week and group.
 *
 * Rising Star: journal and result both record a real tier increase
 * (`promote`). Stay, relegation, inactivity, and the first league assignment
 * do not award. Promotion event identity is settlement id + player id.
 */
export async function awardFinalizedLeagueBadges(
  db: Queryable,
  options?: { seasonId?: string; playerId?: string },
): Promise<LeagueBadgeAwardSummary> {
  if (!(await leagueBadgeSchemaReady(db))) {
    return { championGranted: 0, risingStarGranted: 0, duplicatesPrevented: 0 };
  }

  const params: unknown[] = [];
  const filters = [`s.state = 'FINAL'`, `s.settlement_id IS NOT NULL`];
  if (options?.seasonId) {
    params.push(options.seasonId);
    filters.push(`s.season_id = $${params.length}`);
  }
  if (options?.playerId) {
    params.push(options.playerId);
    filters.push(`r.player_id = $${params.length}`);
  }

  const rows = await db.query<{
    season_id: string;
    settlement_id: string;
    week_start: string;
    player_id: string;
    group_id: string;
    competition_rank: number;
    zone: string;
    from_tier_index: number;
    to_tier_index: number;
    movement_kind: string;
    journal_kind: string;
    journal_from: number;
    journal_to: number;
  }>(
    `SELECT s.season_id,
            s.settlement_id::text AS settlement_id,
            s.week_start::text AS week_start,
            r.player_id,
            r.group_id,
            r.competition_rank,
            r.zone,
            r.from_tier_index,
            r.to_tier_index,
            r.movement_kind,
            j.movement_kind AS journal_kind,
            j.from_tier_index AS journal_from,
            j.to_tier_index AS journal_to
       FROM league_season s
       JOIN league_season_result r ON r.season_id = s.season_id
       JOIN league_movement_journal j
         ON j.season_id = r.season_id AND j.player_id = r.player_id
      WHERE ${filters.join(' AND ')}`,
    params,
  );

  let championGranted = 0;
  let risingStarGranted = 0;
  let duplicatesPrevented = 0;

  for (const row of rows.rows) {
    const weekStart = String(row.week_start).slice(0, 10);
    const weekId = utcWeekId(weekStart);
    const active = String(row.zone) !== 'inactive';
    if (active && Number(row.competition_rank) === 1) {
      const champion = await evaluateChampionFinalized(
        db,
        String(row.player_id),
        weekId,
        String(row.group_id),
        1,
      );
      if (champion?.granted) championGranted += 1;
      else if (champion?.duplicatePrevented) duplicatesPrevented += 1;
    }

    const promoted =
      String(row.movement_kind) === 'promote' &&
      String(row.journal_kind) === 'promote' &&
      Number(row.to_tier_index) > Number(row.from_tier_index) &&
      Number(row.journal_to) > Number(row.journal_from) &&
      Number(row.to_tier_index) === Number(row.journal_to) &&
      Number(row.from_tier_index) === Number(row.journal_from);
    if (!promoted) continue;

    const promotionEventId = `${row.settlement_id}:${row.player_id}`;
    const rising = await evaluateRisingStarPromotion(
      db,
      String(row.player_id),
      promotionEventId,
    );
    if (rising.granted) risingStarGranted += 1;
    else if (rising.duplicatePrevented) duplicatesPrevented += 1;
  }

  return { championGranted, risingStarGranted, duplicatesPrevented };
}
