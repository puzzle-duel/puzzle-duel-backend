/**
 * PZD-55 weekly tournament overview (read-only).
 *
 * Account-scoped day eligibility for the active UTC week. Never creates
 * claims, never exposes future board/seed payloads, never trusts client clocks.
 */
import type pg from 'pg';
import { publicVerificationStatus,type VerificationStatus } from '../verification/verification-status.mts';
import {
  claimWindowClosed,
} from './atomic-claim-bootstrap.mts';
import { parseUtcDateMs, utcWeekMondayMs } from './hard-cutoff.mts';
import { formatUtcDate } from '../results/f2c-rankings.mts';

export type WeeklyDayStatus =
  | 'AVAILABLE_TODAY'
  | 'AVAILABLE_PAST'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'LOCKED_FUTURE'
  | 'UNAVAILABLE'
  | 'CLOSED';

export type CompletionTiming = 'ON_TIME' | 'LATE';

export interface WeeklyTournamentDayOverview {
  readonly date: string;
  readonly status: WeeklyDayStatus;
  readonly isToday: boolean;
  readonly canStart: boolean;
  readonly canResume: boolean;
  readonly canViewResults: boolean;
  readonly seriesId: string | null;
  readonly manifestDigest: string | null;
  readonly completedBoardCount: number;
  readonly totalBoardCount: number;
  readonly verifiedScore: number | null;
  readonly completionTiming: CompletionTiming | null;
  readonly verificationState?:VerificationStatus;
}

export interface WeeklyTournamentOverview {
  readonly weekStartUtc: string;
  readonly weekEndUtc: string;
  readonly serverNowMs: number;
  readonly currentTournamentDate: string;
  readonly completedDayCount: number;
  readonly playablePastDayCount: number;
  readonly accountScoped: boolean;
  readonly days: readonly WeeklyTournamentDayOverview[];
}

const TOTAL_BOARDS = 6;
const DAY_MS = 86_400_000;

function weekDatesFromMonday(weekStartMs: number): string[] {
  return Array.from({ length: 7 }, (_, i) => formatUtcDate(weekStartMs + i * DAY_MS));
}

export function activeWeekBounds(serverNowMs: number): {
  weekStartUtc: string;
  weekEndUtc: string;
  currentTournamentDate: string;
  weekStartMs: number;
} {
  const dayStart = Math.floor(serverNowMs / DAY_MS) * DAY_MS;
  const weekStartMs = utcWeekMondayMs(dayStart);
  return {
    weekStartMs,
    weekStartUtc: formatUtcDate(weekStartMs),
    weekEndUtc: formatUtcDate(weekStartMs + 6 * DAY_MS),
    currentTournamentDate: formatUtcDate(dayStart),
  };
}

type ClaimRow = {
  seriesId: string;
  originalUtcDate: string;
  status: string;
  startedAtMs: number;
  manifestDigest: string;
  verifiedScore: number | null;
  onTimeAwarded: boolean | null;
  completedBoards: number;
  verificationState?:VerificationStatus;
};

function dayOverviewFromPublic(args: {
  date: string;
  today: string;
  serverNowMs: number;
}): WeeklyTournamentDayOverview {
  const closed = claimWindowClosed(args.serverNowMs, args.date);
  const isToday = args.date === args.today;
  if (args.date > args.today) {
    return {
      date: args.date,
      status: 'LOCKED_FUTURE',
      isToday: false,
      canStart: false,
      canResume: false,
      canViewResults: false,
      seriesId: null,
      manifestDigest: null,
      completedBoardCount: 0,
      totalBoardCount: TOTAL_BOARDS,
      verifiedScore: null,
      completionTiming: null,
    };
  }
  if (closed) {
    return {
      date: args.date,
      status: 'CLOSED',
      isToday,
      canStart: false,
      canResume: false,
      canViewResults: false,
      seriesId: null,
      manifestDigest: null,
      completedBoardCount: 0,
      totalBoardCount: TOTAL_BOARDS,
      verifiedScore: null,
      completionTiming: null,
    };
  }
  return {
    date: args.date,
    status: isToday ? 'AVAILABLE_TODAY' : 'AVAILABLE_PAST',
    isToday,
    canStart: false,
    canResume: false,
    canViewResults: false,
    seriesId: null,
    manifestDigest: null,
    completedBoardCount: 0,
    totalBoardCount: TOTAL_BOARDS,
    verifiedScore: null,
    completionTiming: null,
  };
}

function dayOverviewFromClaim(args: {
  date: string;
  today: string;
  serverNowMs: number;
  claim: ClaimRow | undefined;
  accountScoped: boolean;
}): WeeklyTournamentDayOverview {
  const base = dayOverviewFromPublic({
    date: args.date,
    today: args.today,
    serverNowMs: args.serverNowMs,
  });
  if (!args.accountScoped) return base;
  const claim = args.claim;
  if (!claim) {
    if (base.status === 'AVAILABLE_TODAY' || base.status === 'AVAILABLE_PAST') {
      return {
        ...base,
        canStart: true,
      };
    }
    return base;
  }

  if (claim.status === 'COMPLETED') {
    const timing: CompletionTiming =
      claim.onTimeAwarded === true ? 'ON_TIME' : 'LATE';
    return {
      date: args.date,
      status: 'COMPLETED',
      isToday: args.date === args.today,
      canStart: false,
      canResume: false,
      canViewResults: true,
      seriesId: claim.seriesId,
      manifestDigest: claim.manifestDigest,
      completedBoardCount: TOTAL_BOARDS,
      totalBoardCount: TOTAL_BOARDS,
      verifiedScore: claim.verifiedScore,
      completionTiming: timing,
    };
  }

  if (claim.status === 'FORFEITED') {
    return {
      date: args.date,
      status: 'UNAVAILABLE',
      isToday: args.date === args.today,
      canStart: false,
      canResume: false,
      canViewResults: false,
      seriesId: claim.seriesId,
      manifestDigest: claim.manifestDigest,
      completedBoardCount: claim.completedBoards,
      totalBoardCount: TOTAL_BOARDS,
      verifiedScore: null,
      completionTiming: null,
    };
  }

  if(claim.verificationState){
    // Durably completed gameplay is neither resumable nor an official
    // completed day. Results may show pending/delayed without a score.
    return {
      ...base,status:'IN_PROGRESS',canStart:false,canResume:false,
      canViewResults:true,seriesId:claim.seriesId,manifestDigest:claim.manifestDigest,
      completedBoardCount:TOTAL_BOARDS,verificationState:claim.verificationState,
    };
  }

  // ACTIVE / AWAIT_ADVANCE — resume if still inside claim window / week.
  const canResume = !claimWindowClosed(args.serverNowMs, args.date);
  return {
    date: args.date,
    status: 'IN_PROGRESS',
    isToday: args.date === args.today,
    canStart: false,
    canResume,
    canViewResults: false,
    seriesId: claim.seriesId,
    manifestDigest: claim.manifestDigest,
    completedBoardCount: claim.completedBoards,
    totalBoardCount: TOTAL_BOARDS,
    verifiedScore: null,
    completionTiming: null,
  };
}

export function buildWeeklyTournamentOverview(args: {
  serverNowMs: number;
  accountScoped: boolean;
  claimsByDate?: ReadonlyMap<string, ClaimRow>;
}): WeeklyTournamentOverview {
  if (!Number.isSafeInteger(args.serverNowMs) || args.serverNowMs < 1) {
    throw new Error('INVALID_SERVER_NOW');
  }
  const bounds = activeWeekBounds(args.serverNowMs);
  const dates = weekDatesFromMonday(bounds.weekStartMs);
  const claims = args.claimsByDate ?? new Map<string, ClaimRow>();
  const days = dates.map((date) =>
    dayOverviewFromClaim({
      date,
      today: bounds.currentTournamentDate,
      serverNowMs: args.serverNowMs,
      claim: claims.get(date),
      accountScoped: args.accountScoped,
    }),
  );
  const completedDayCount = days.filter((d) => d.status === 'COMPLETED').length;
  const playablePastDayCount = days.filter(
    (d) =>
      d.status === 'AVAILABLE_PAST' ||
      (d.status === 'IN_PROGRESS' && !d.isToday && d.canResume),
  ).length;
  return {
    weekStartUtc: bounds.weekStartUtc,
    weekEndUtc: bounds.weekEndUtc,
    serverNowMs: args.serverNowMs,
    currentTournamentDate: bounds.currentTournamentDate,
    completedDayCount,
    playablePastDayCount,
    accountScoped: args.accountScoped,
    days,
  };
}

async function dbNowMs(pool: pg.Pool): Promise<number> {
  const time = await pool.query(
    `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
  );
  const now = Number(time.rows[0]?.ms);
  if (!Number.isSafeInteger(now) || now < 1) throw new Error('UNCERTAIN_TIMESTAMP');
  return now;
}

function parsePublishedAllScore(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  // node-pg may return BIGINT as string; schema caps at Number.MAX_SAFE_INTEGER.
  const value = typeof raw === 'bigint' ? Number(raw) : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('INVALID_PUBLISHED_ALL_SCORE');
  }
  return value;
}

async function loadPlayerWeekClaims(
  pool: pg.Pool,
  playerId: string,
  weekStartUtc: string,
  weekEndUtc: string,
  testOnlyDeferredVerificationCandidate=false,
): Promise<Map<string, ClaimRow>> {
  const presence = await pool.query(
    `SELECT
       to_regclass('public.tournament_daily_series_completion') IS NOT NULL AS has_completion,
       to_regclass('public.tournament_daily_result_category') IS NOT NULL AS has_result_category,
       to_regclass('public.tournament_on_time_badge') IS NOT NULL AS has_badge,
       to_regclass('public.authoritative_game_snapshot') IS NOT NULL AS has_snapshot`,
  );
  const hasCompletion = Boolean(presence.rows[0]?.has_completion);
  const hasResultCategory = Boolean(presence.rows[0]?.has_result_category);
  const hasBadge = Boolean(presence.rows[0]?.has_badge);
  const hasSnapshot = Boolean(presence.rows[0]?.has_snapshot);

  // Canonical published ALL score lives in tournament_daily_result_category —
  // never invent / zero-fill when the relation is missing.
  const scoreExpr = hasResultCategory
    ? 'allcat.score AS all_score'
    : 'NULL::bigint AS all_score';
  const badgeExpr = hasBadge
    ? 'badge.awarded AS on_time_awarded'
    : 'NULL::boolean AS on_time_awarded';
  // Snapshot progress is player-owned; series_key alone is insufficient.
  const boardsExpr = hasSnapshot
    ? `COALESCE((
         SELECT COUNT(*)::int
         FROM authoritative_game_snapshot s
         WHERE s.series_key = c.series_id::text
           AND s.player_id = c.player_id
           AND s.status = 'ended'
       ), 0) AS completed_boards`
    : '0::int AS completed_boards';
  const completionJoin = hasCompletion
    ? `LEFT JOIN tournament_daily_series_completion comp
         ON comp.series_id = c.series_id
        AND comp.player_id = c.player_id
        AND comp.original_utc_date = c.original_utc_date
        AND comp.claim_started_at_ms = c.started_at_ms
        AND comp.manifest_digest = c.manifest_digest`
    : '';
  const categoryJoin = hasResultCategory
    ? `LEFT JOIN tournament_daily_result_category allcat
         ON allcat.series_id = c.series_id
        AND allcat.category = 'ALL'`
    : '';
  const badgeJoin = hasBadge
    ? `LEFT JOIN tournament_on_time_badge badge
         ON badge.series_id = c.series_id
        AND badge.claim_started_at_ms = c.started_at_ms
        AND badge.original_utc_date = c.original_utc_date`
    : '';

  const result = await pool.query(
    `SELECT
       c.series_id::text AS series_id,
       to_char(c.original_utc_date, 'YYYY-MM-DD') AS original_utc_date,
       c.status,
       c.started_at_ms,
       c.manifest_digest,
       ${scoreExpr},
       ${badgeExpr},
       ${boardsExpr}
       ${testOnlyDeferredVerificationCandidate?', q.state AS verification_state':''}
     FROM tournament_daily_claim c
     ${testOnlyDeferredVerificationCandidate?'LEFT JOIN public.tournament_verification_job q ON q.series_id=c.series_id':''}
     ${completionJoin}
     ${categoryJoin}
     ${badgeJoin}
     WHERE c.player_id = $1
       AND c.original_utc_date >= $2::date
       AND c.original_utc_date <= $3::date`,
    [playerId, weekStartUtc, weekEndUtc],
  );
  const map = new Map<string, ClaimRow>();
  for (const row of result.rows) {
    const date = String(row.original_utc_date);
    if (parseUtcDateMs(date) === null) continue;
    map.set(date, {
      seriesId: String(row.series_id),
      originalUtcDate: date,
      status: String(row.status),
      startedAtMs: Number(row.started_at_ms),
      manifestDigest: String(row.manifest_digest),
      verifiedScore: parsePublishedAllScore(row.all_score),
      onTimeAwarded:
        row.on_time_awarded === null || row.on_time_awarded === undefined
          ? null
          : Boolean(row.on_time_awarded),
      completedBoards: Number(row.completed_boards) || 0,
      ...(publicVerificationStatus(row.verification_state)?{verificationState:publicVerificationStatus(row.verification_state)!}:{}),
    });
  }
  return map;
}

/**
 * Read-only weekly overview. Guests get public availability only.
 * Verified players get personal claim/progress/score fields.
 * Never creates or mutates claims.
 */
export async function loadWeeklyTournamentOverview(
  pool: pg.Pool,
  args: {
    playerId?: string;
    accountScoped: boolean;
    testOnlyDeferredVerificationCandidate?:boolean;
  },
): Promise<WeeklyTournamentOverview> {
  const serverNowMs = await dbNowMs(pool);
  const bounds = activeWeekBounds(serverNowMs);
  let claimsByDate: Map<string, ClaimRow> | undefined;
  if (args.accountScoped && args.playerId) {
    claimsByDate = await loadPlayerWeekClaims(
      pool,
      args.playerId,
      bounds.weekStartUtc,
      bounds.weekEndUtc,
      args.testOnlyDeferredVerificationCandidate===true,
    );
  }
  return buildWeeklyTournamentOverview({
    serverNowMs,
    accountScoped: args.accountScoped === true,
    claimsByDate,
  });
}
