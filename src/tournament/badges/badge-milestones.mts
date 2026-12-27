/**
 * PZD-56 pure milestone math — shared semantics with the Flutter client.
 * No DB / HTTP. Deterministic for out-of-order reconciliation.
 */

const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Legacy practice rules accepted only with the legacy generator. */
export const LEGACY_PRACTICE_RULES = new Set([
  'core-001.v1',
  'core-001.v2',
  'core-001.v3',
]);
export const LEGACY_PRACTICE_GENERATOR = 'gen-001.v1';

/** Canonical Celestial Practice identities from the client rules package. */
export const CELESTIAL_PRACTICE_RULES = 'core-001.v2.celestial-flow.candidate.v3';
export const CELESTIAL_PRACTICE_GENERATOR =
  'gen-001.practice.celestial-flow.candidate.v3';

/** Shared geometry epoch; never alias old completion evidence. */
export const SHARED_PRACTICE_RULES = 'core-001.v2.celestial-flow.geometric.candidate.v1';
export const SHARED_PRACTICE_GENERATOR =
  'gen-001.practice.celestial-flow.geometric.candidate.v1';

export const FINAL_PRACTICE_RULES = 'core-001.v2.celestial-flow.geometric.candidate.v2';
export const FINAL_PRACTICE_GENERATOR =
  'gen-001.practice.celestial-flow.geometric.candidate.v2';

/** Practice rules/generator versions accepted for client-reported evidence. */
export const SUPPORTED_PRACTICE_RULES = new Set([
  ...LEGACY_PRACTICE_RULES,
  CELESTIAL_PRACTICE_RULES,
  SHARED_PRACTICE_RULES,
  FINAL_PRACTICE_RULES,
]);
export const SUPPORTED_PRACTICE_GENERATORS = new Set([
  LEGACY_PRACTICE_GENERATOR,
  CELESTIAL_PRACTICE_GENERATOR,
  SHARED_PRACTICE_GENERATOR,
  FINAL_PRACTICE_GENERATOR,
]);

/** Accept only canonical rules/generator pairs. Cross-epoch pairs are rejected. */
export function isSupportedPracticePair(
  rulesVersion: string,
  generatorVersion: string,
): boolean {
  if (
    LEGACY_PRACTICE_RULES.has(rulesVersion) &&
    generatorVersion === LEGACY_PRACTICE_GENERATOR
  ) {
    return true;
  }
  return (
    (rulesVersion === CELESTIAL_PRACTICE_RULES &&
      generatorVersion === CELESTIAL_PRACTICE_GENERATOR) ||
    (rulesVersion === SHARED_PRACTICE_RULES &&
      generatorVersion === SHARED_PRACTICE_GENERATOR) ||
    (rulesVersion === FINAL_PRACTICE_RULES &&
      generatorVersion === FINAL_PRACTICE_GENERATOR)
  );
}

/** Reject absurd future clocks; allow generous offline skew. */
export const MAX_COMPLETION_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
/** Oldest acceptable offline practice completion (~2 years). */
export const MAX_COMPLETION_AGE_MS = 730 * 24 * 60 * 60 * 1000;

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

/** Official week calendar dates (Mon..Sun) for the week containing [utcDate]. */
export function officialWeekUtcDates(utcDate: string): string[] {
  const monday = mondayOfUtcWeek(utcDate);
  return Array.from({ length: 7 }, (_, i) => shiftUtcDate(monday, i));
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
 * Used only to compute the **count** of complete windows.
 *
 * Persisted award identity uses stable lifetime indexes:
 * `unstoppable:occurrence:{n}` for n in 1..totalCompleteSevenDayWindows(...)
 * so late historical dates cannot mint extra awards when window boundaries shift.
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

export function totalCompleteSevenDayWindows(
  distinctActiveUtcDates: Iterable<string>,
): number {
  return nonOverlappingSevenDayWindows(distinctActiveUtcDates).length;
}

/** @deprecated Window-boundary keys are unstable under late history; use occurrence keys. */
export function unstoppableWindowEvidenceKey(window: SevenDayWindow): string {
  return `unstoppable:window:${window.startUtcDate}:${window.endUtcDate}`;
}

export function unstoppableOccurrenceEvidenceKey(occurrence: number): string {
  if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new Error('INVALID_OCCURRENCE');
  }
  return `unstoppable:occurrence:${occurrence}`;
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
export function validatePracticeCompletionInput(
  input: {
    completionId: unknown;
    completedAtMs: unknown;
    utcDate: unknown;
    difficulty: unknown;
    rulesVersion: unknown;
    generatorVersion: unknown;
  },
  options?: { nowMs?: number },
): {
  completionId: string;
  completedAtMs: number;
  utcDate: string;
  difficulty: 'easy' | 'medium' | 'hard';
  rulesVersion: string;
  generatorVersion: string;
} {
  if (typeof input.completionId !== 'string') throw new Error('MALFORMED_REQUEST');
  const completionId = input.completionId.trim();
  if (!completionId || completionId.length > 128) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (
    typeof input.completedAtMs !== 'number' &&
    typeof input.completedAtMs !== 'string'
  ) {
    throw new Error('MALFORMED_REQUEST');
  }
  const completedAtMs = Number(input.completedAtMs);
  if (!Number.isSafeInteger(completedAtMs) || completedAtMs < 0) {
    throw new Error('MALFORMED_REQUEST');
  }
  const nowMs = options?.nowMs ?? Date.now();
  if (completedAtMs > nowMs + MAX_COMPLETION_FUTURE_SKEW_MS) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (completedAtMs < nowMs - MAX_COMPLETION_AGE_MS) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (typeof input.utcDate !== 'string') throw new Error('MALFORMED_REQUEST');
  const utcDate = assertUtcDate(input.utcDate);
  if (utcDate !== utcDayFromEpochMs(completedAtMs)) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (typeof input.difficulty !== 'string') throw new Error('MALFORMED_REQUEST');
  const difficulty = input.difficulty.trim();
  if (!['easy', 'medium', 'hard'].includes(difficulty)) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (typeof input.rulesVersion !== 'string') throw new Error('MALFORMED_REQUEST');
  if (typeof input.generatorVersion !== 'string') {
    throw new Error('MALFORMED_REQUEST');
  }
  const rulesVersion = input.rulesVersion.trim();
  const generatorVersion = input.generatorVersion.trim();
  if (!isSupportedPracticePair(rulesVersion, generatorVersion)) {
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
