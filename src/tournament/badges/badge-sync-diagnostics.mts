/**
 * PZD-56: privacy-safe practice badge sync diagnostics.
 * Never include player IDs, completion IDs, tokens, raw payloads or SQL text.
 */

export type BadgeSyncDiagnosticEvent =
  | 'badge_sync_received'
  | 'badge_sync_completed'
  | 'badge_sync_failed'
  | 'practice_completion_persisted'
  | 'practice_master_awarded';

export interface BadgeSyncDiagnostic {
  readonly timestamp: string;
  readonly code: BadgeSyncDiagnosticEvent;
  readonly requestId?: string;
  readonly submittedCount?: number;
  readonly acceptedCount?: number;
  readonly duplicateCount?: number;
  readonly lifetimeCompletionCount?: number;
  readonly practiceMasterEarnedCount?: number;
  readonly newlyAwardedMilestoneCount?: number;
  readonly httpStatus?: number;
  readonly durationMs?: number;
  readonly errorCategory?: string;
}

const SAFE_ERROR_CATEGORIES = new Set([
  'UNAUTHENTICATED',
  'RANKED_AUTH_REQUIRED',
  'MALFORMED_REQUEST',
  'BATCH_TOO_LARGE',
  'INVALID_UTC_DATE',
  'INVALID_COMPLETED_AT_MS',
  'SCHEMA_NOT_READY',
  'BADGE_SYNC_FAILED',
  'NOT_FOUND',
]);

function sanitizeCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000) return undefined;
  return Math.trunc(value);
}

function sanitizeStatus(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 100 || value > 599) return undefined;
  return value;
}

function sanitizeDuration(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0 || value > 120_000) return undefined;
  return Math.round(value);
}

function sanitizeRequestId(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) return undefined;
  return value;
}

export function buildBadgeSyncDiagnostic(
  code: BadgeSyncDiagnosticEvent,
  input: Omit<BadgeSyncDiagnostic, 'timestamp' | 'code'> = {},
  now: Date = new Date(),
): BadgeSyncDiagnostic {
  const errorCategory =
    typeof input.errorCategory === 'string' && SAFE_ERROR_CATEGORIES.has(input.errorCategory)
      ? input.errorCategory
      : undefined;
  return {
    timestamp: now.toISOString(),
    code,
    ...(sanitizeRequestId(input.requestId) ? { requestId: input.requestId } : {}),
    ...(sanitizeCount(input.submittedCount) !== undefined
      ? { submittedCount: sanitizeCount(input.submittedCount) }
      : {}),
    ...(sanitizeCount(input.acceptedCount) !== undefined
      ? { acceptedCount: sanitizeCount(input.acceptedCount) }
      : {}),
    ...(sanitizeCount(input.duplicateCount) !== undefined
      ? { duplicateCount: sanitizeCount(input.duplicateCount) }
      : {}),
    ...(sanitizeCount(input.lifetimeCompletionCount) !== undefined
      ? { lifetimeCompletionCount: sanitizeCount(input.lifetimeCompletionCount) }
      : {}),
    ...(sanitizeCount(input.practiceMasterEarnedCount) !== undefined
      ? { practiceMasterEarnedCount: sanitizeCount(input.practiceMasterEarnedCount) }
      : {}),
    ...(sanitizeCount(input.newlyAwardedMilestoneCount) !== undefined
      ? { newlyAwardedMilestoneCount: sanitizeCount(input.newlyAwardedMilestoneCount) }
      : {}),
    ...(sanitizeStatus(input.httpStatus) !== undefined
      ? { httpStatus: sanitizeStatus(input.httpStatus) }
      : {}),
    ...(sanitizeDuration(input.durationMs) !== undefined
      ? { durationMs: sanitizeDuration(input.durationMs) }
      : {}),
    ...(errorCategory ? { errorCategory } : {}),
  };
}

export function emitBadgeSyncDiagnostic(
  event: BadgeSyncDiagnostic,
  write: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): void {
  write(JSON.stringify(event));
}
