/**
 * PZD-56 pure milestone math — shared semantics with the Flutter client.
 * No DB / HTTP. Deterministic for out-of-order reconciliation.
 */

const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertUtcDate(value: string): string {
  if (!UTC_DATE_RE.test(value)) throw new Error('INVALID_UTC_DATE');
  return value;
}

export function shiftUtcDate(utcDate: string, deltaDays: number): string {
  assertUtcDate(utcDate);
  const [y, m, d] = utcDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return date.toISOString().slice(0, 10);
}

export function utcDayFromEpochMs(completedAtMs: number): string {
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs < 0) {
    throw new Error('INVALID_COMPLETED_AT_MS');
  }
  return new Date(completedAtMs).toISOString().slice(0, 10);
}

/** ISO week id YYYY-Www for a UTC date (Mon-start weeks). */
export function utcWeekId(utcDate: string): string {
  assertUtcDate(utcDate);
  const [y, m, d] = utcDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(
    ((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7,
  );
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function mondayOfUtcWeek(utcDate: string): string {
  assertUtcDate(utcDate);
  const [y, m, d] = utcDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  const day = date.getUTCDay();
  const offset = day === 0 ? -6 : 1 - day;
  return shiftUtcDate(utcDate, offset);
}

export function practiceMasterOccurrences(completedGames: number): number {
  if (!Number.isFinite(completedGames) || completedGames < 0) return 0;
  return Math.floor(completedGames / 10);
}

export interface SevenDayWindow {
  readonly startUtcDate: string;
  readonly endUtcDate: string;
}

/**
 * Non-overlapping seven-day consecutive windows from distinct active UTC dates.
 *
 * Examples:
 * - 7 consecutive → 1 window
 * - 14 consecutive → 2 windows
 * - 7 + miss + 7 → 2 windows
 *
 * Evidence identity: unstoppable:window:{start}:{end}
 */
export function nonOverlappingSevenDayWindows(
  distinctActiveUtcDates: Iterable<string>,
): SevenDayWindow[] {
  const sorted = [...new Set([...distinctActiveUtcDates].map(assertUtcDate))].sort();
  const windows: SevenDayWindow[] = [];
  let i = 0;
  while (i < sorted.length) {
    let runEnd = i;
    while (
      runEnd + 1 < sorted.length &&
      shiftUtcDate(sorted[runEnd]!, 1) === sorted[runEnd + 1]
    ) {
      runEnd += 1;
    }
    const runLength = runEnd - i + 1;
    const completeWindows = Math.floor(runLength / 7);
    for (let w = 0; w < completeWindows; w++) {
      const start = sorted[i + w * 7]!;
      const end = sorted[i + w * 7 + 6]!;
      windows.push({ startUtcDate: start, endUtcDate: end });
    }
    i = runEnd + 1;
  }
  return windows;
}

export function unstoppableWindowEvidenceKey(window: SevenDayWindow): string {
  return `unstoppable:window:${window.startUtcDate}:${window.endUtcDate}`;
}

export function loyaltyEvidenceKey(utcDate: string): string {
  return `loyalty:utc:${assertUtcDate(utcDate)}`;
}

export function practiceMasterEvidenceKey(occurrence: number): string {
  if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new Error('INVALID_OCCURRENCE');
  }
  return `practice_master:occurrence:${occurrence}`;
}

export function tournamentGuruEvidenceKey(weekId: string): string {
  if (!weekId || !/^(\d{4})-W\d{2}$/.test(weekId)) {
    throw new Error('INVALID_WEEK_ID');
  }
  return `tournament_guru:week:${weekId}`;
}

/**
 * Validate client-reported practice completion fields.
 * Not cryptographic — documents trust boundary only.
 */
export function validatePracticeCompletionInput(input: {
  completionId: unknown;
  completedAtMs: unknown;
  utcDate: unknown;
  difficulty: unknown;
  rulesVersion: unknown;
  generatorVersion: unknown;
}): {
  completionId: string;
  completedAtMs: number;
  utcDate: string;
  difficulty: 'easy' | 'medium' | 'hard';
  rulesVersion: string;
  generatorVersion: string;
} {
  const completionId =
    typeof input.completionId === 'string' ? input.completionId.trim() : '';
  if (!completionId || completionId.length > 128) {
    throw new Error('MALFORMED_REQUEST');
  }
  const completedAtMs = Number(input.completedAtMs);
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs < 0) {
    throw new Error('MALFORMED_REQUEST');
  }
  const utcDate =
    typeof input.utcDate === 'string' ? assertUtcDate(input.utcDate) : '';
  if (!utcDate || utcDate !== utcDayFromEpochMs(completedAtMs)) {
    // Activity day must match the completion timestamp's UTC calendar day.
    throw new Error('MALFORMED_REQUEST');
  }
  const difficulty = String(input.difficulty ?? '');
  if (!['easy', 'medium', 'hard'].includes(difficulty)) {
    throw new Error('MALFORMED_REQUEST');
  }
  const rulesVersion =
    typeof input.rulesVersion === 'string' ? input.rulesVersion.trim() : '';
  const generatorVersion =
    typeof input.generatorVersion === 'string'
      ? input.generatorVersion.trim()
      : '';
  if (!rulesVersion || rulesVersion.length > 64) throw new Error('MALFORMED_REQUEST');
  if (!generatorVersion || generatorVersion.length > 64) {
    throw new Error('MALFORMED_REQUEST');
  }
  return {
    completionId,
    completedAtMs,
    utcDate,
    difficulty: difficulty as 'easy' | 'medium' | 'hard',
    rulesVersion,
    generatorVersion,
  };
}

export const PRACTICE_BADGE_SYNC_MAX_COMPLETIONS = 40;
