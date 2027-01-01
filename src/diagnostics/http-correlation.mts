/**
 * PZD-50: privacy-safe correlation primitives.
 * Only a generated 128-bit hex request id is accepted; never log request
 * headers, URLs, authorization tokens, payloads or arbitrary exceptions.
 */
import { randomBytes } from 'node:crypto';

const REQUEST_ID = /^[a-f0-9]{32}$/;

export function resolveRequestId(header: string | string[] | undefined): string {
  if (typeof header === 'string' && REQUEST_ID.test(header)) return header;
  return randomBytes(16).toString('hex');
}

export type DiagnosticOutcome = 'ok' | 'client_error' | 'server_error' | 'network_error';

export interface DiagnosticHttpEvent {
  readonly timestamp: string;
  readonly code: 'http_completed';
  readonly requestId: string;
  readonly operation: string;
  readonly route?: string;
  readonly errorCode?: string;
  readonly writerDenial?: 'SESSION_MISMATCH' | 'DEVICE_MISMATCH' | 'GENERATION_MISMATCH';
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' | 'OTHER';
  readonly status: number | null;
  readonly durationMs: number;
  readonly outcome: DiagnosticOutcome;
}

const OPERATIONS = new Set(['tournament_http', 'diagnostic_report']);

// These are fixed protocol identifiers, never free-form exception messages.
const SAFE_ERROR_CODES = new Set([
  'UNAUTHENTICATED', 'NOT_FOUND', 'MALFORMED_REQUEST', 'RATE_LIMITED',
  'AUTH_UNAVAILABLE', 'TOURNAMENT_UNAVAILABLE', 'STALE_WRITER',
  'WRITER_NOT_AUTHORIZED', 'WRITER_STILL_ACTIVE', 'SERIES_NOT_OWNED',
  'SERIES_STATE_INCONSISTENT', 'SERIES_STATE_CORRUPT', 'SERIES_TERMINAL',
  'RECOVERY_NOT_ELIGIBLE', 'RECOVERY_PROOF_INVALID', 'PLAYER_MISMATCH',
  'IDLE_EXPIRED', 'HARD_CUTOFF_EXPIRED', 'SNAPSHOT_CHANGED',
  'INVALID_REFRESH', 'REFRESH_REPLAY', 'REFRESH_EXPIRED',
  'TOKEN_FORMAT_INVALID', 'TOKEN_NOT_FOUND', 'FAMILY_REVOKED', 'FAMILY_MISSING',
  'GUEST_LOGOUT_REVOKED',
  'RANKED_AUTH_REQUIRED', 'ACCOUNT_CONFLICT', 'GUEST_PROOF_REQUIRED',
  'INVALID_PROVIDER_ASSERTION', 'INVALID_PROVIDER_CHALLENGE',
  'PROVIDER_CONFIG_MISSING', 'AUTH_CHALLENGE_ISSUED',
  'AUTH_LOGIN_SUCCESS', 'AUTH_LINK_SUCCESS', 'PROVIDER_KEYS_UNAVAILABLE',
  'ACCOUNT_SWITCH_CONFIRMATION_REQUIRED', 'INVALID_CONTINUATION',
  'AUTH_CONTINUE_SUCCESS', 'AUTH_CONTINUE_CONFIRMED', 'RECOVERY_NOT_LINKED',
  'RECOVERY_OPERATION_INCOMPLETE',
  'SCHEMA_NOT_READY',
  'NICKNAME_INVALID',
  'NICKNAME_TAKEN',
  'NICKNAME_RESERVED',
  'NICKNAME_COOLDOWN',
  'REVISION_CONFLICT',
  'SHOWCASE_INVALID',
  'AVATAR_INVALID',
  'AVATAR_TOO_LARGE',
  'AVATAR_STORAGE_UNCONFIGURED',
  'AVATAR_RATE_LIMITED',
  'TERMS_REQUIRED',
  'ALREADY_REPORTED',
  'AVATAR_UGC_DISABLED',
  'AVATAR_RETIRED',
  'MODERATION_FORBIDDEN',
  'SUPPORT_UNCONFIGURED',
  'BADGE_SYNC_FAILED',
  'BATCH_TOO_LARGE',
  'INVALID_UTC_DATE',
  'INVALID_COMPLETED_AT_MS',
  'CLIENT_UPGRADE_REQUIRED',
  'VERIFICATION_QUEUE_BUSY',
  'WOMBO_QUEUE_BUSY',
  'PRACTICE_RECORD_REJECTED',
  'ADVANCE_NOT_ELIGIBLE',
  'IDEMPOTENCY_PAYLOAD_CONFLICT',
  'NO_NEXT_ORDINAL',
  'LEAGUE_DISABLED',
  'LEAGUE_SEASON_MISSING',
  'PROJECTION_TAMPERED',
  'WEEK_NOT_FINAL',
  'LOTTERY_COMMITMENT_MISMATCH',
]);

const AUTH_SQLSTATE = /^AUTH_SQLSTATE_\d{5}$/;

export function safeDiagnosticErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (SAFE_ERROR_CODES.has(value)) return value;
  // Privacy-safe PostgreSQL SQLSTATE class only — never message/detail/params.
  if (AUTH_SQLSTATE.test(value)) return value;
  return undefined;
}

/** Categorizes only static route patterns; no series/player/manifest IDs or query strings. */
export function diagnosticRoute(url: string | undefined): string {
  const path = url?.split('?', 1)[0] ?? '';
  if (path === '/v1/diagnostics/reports') return 'diagnostic_report';
  if (path === '/v1/wombo/replay') return 'wombo_replay';
  if (path === '/v1/profile/me/badges/practice/sync') {
    return 'profile_badge_sync';
  }
  if (path === '/v1/profile/me/badges' || path === '/v1/tournament/me/badges') {
    return 'profile_badges';
  }
  if (
    path === '/v1/profile/me/personal-records'
    || path === '/v1/profile/me/personal-records/practice/sync'
  ) {
    return 'profile_personal_records';
  }
  if (path === '/v1/profile/me/public-settings') return 'public_profile';
  if (path === '/v1/profile/me/avatar') return 'public_profile_avatar';
  if (/^\/v1\/players\/[0-9a-f-]{36}\/avatar$/.test(path)) return 'public_profile_avatar';
  if (path === '/v1/moderation/avatars') return 'public_profile_avatar';
  if (/^\/v1\/moderation\/avatars\/[0-9a-f-]{36}(?:\/resolve)?$/.test(path)) {
    return 'public_profile_avatar';
  }
  if (path === '/v1/profile/me/blocks' || path === '/v1/profile/me/public-data') {
    return 'public_profile';
  }
  if (path === '/v1/profile/support' || path === '/v1/moderation/reports') {
    return 'public_profile_report';
  }
  if (/^\/v1\/moderation\/reports\/[0-9a-f-]{36}\/resolve$/.test(path)) {
    return 'public_profile_report';
  }
  if (/^\/v1\/players\/[0-9a-f-]{36}\/profile$/.test(path)) return 'public_profile';
  if (/^\/v1\/players\/[0-9a-f-]{36}\/reports$/.test(path)) return 'public_profile_report';
  if (/^\/v1\/players\/[0-9a-f-]{36}\/block$/.test(path)) return 'public_profile_block';
  if (path.startsWith('/v1/profile/')) return 'profile_other';
  if (path === '/v1/tournament/session') return 'tournament_session';
  if (path.includes('/leaderboards/daily')) return 'leaderboard_daily';
  if (path.includes('/leaderboards/weekly')) return 'leaderboard_weekly';
  if (path === '/v1/tournament/league/standings') return 'league_standings';
  if (path === '/v1/tournament/league/today') return 'league_today';
  if (path === '/v1/tournament/league/summit') return 'league_summit';
  if (path === '/v1/tournament/calendar') return 'tournament_calendar';
  if (path === '/v1/tournament/claims/daily') return 'tournament_claim';
  if (/^\/v1\/tournament\/series\/[^/]+\/board$/.test(path)) return 'tournament_board';
  if (/^\/v1\/tournament\/series\/[^/]+\/results$/.test(path)) return 'tournament_results';
  if (path.includes('/manifests/')) return 'tournament_manifest';
  if (path === '/v1/tournament/devices/register') return 'tournament_device_register';
  if (/\/series\/[^/]+\/recovery-challenge$/.test(path)) {
    return 'tournament_recovery_challenge';
  }
  if (/\/series\/[^/]+\/recover-writer$/.test(path)) {
    return 'tournament_writer_recovery';
  }
  if (/\/series\/[^/]+\/reclaim-writer$/.test(path)) {
    return 'tournament_writer_reclaim';
  }
  if (path.includes('/series/') && /\/commands?(?:\/|$)/.test(path)) return 'tournament_command';
  if (path.includes('/series/')) return 'tournament_series';
  if (path.startsWith('/v1/tournament/')) return 'tournament_other';
  if (path.startsWith('/v1/auth/providers/')) return 'provider_auth';
  if (path.startsWith('/v1/auth/')) return 'guest_auth';
  return 'other';
}


export function buildHttpDiagnostic(input: {
  requestId: string;
  operation: string;
  route?: string;
  errorCode?: unknown;
  writerDenial?: unknown;
  method: string;
  status?: number;
  durationMs: number;
  now?: Date;
}): DiagnosticHttpEvent {
  if (!REQUEST_ID.test(input.requestId)) throw new Error('Invalid request ID');
  if (!OPERATIONS.has(input.operation)) throw new Error('Invalid operation');
  if (!Number.isFinite(input.durationMs) || input.durationMs < 0) throw new Error('Invalid duration');
  const status = input.status ?? null;
  if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) {
    throw new Error('Invalid HTTP status');
  }
  const method = (['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(input.method)
    ? input.method : 'OTHER') as DiagnosticHttpEvent['method'];
  return {
    timestamp: (input.now ?? new Date()).toISOString(),
    code: 'http_completed',
    requestId: input.requestId,
    operation: input.operation,
    ...(input.route ? { route: input.route } : {}),
    ...(safeDiagnosticErrorCode(input.errorCode) ? { errorCode: safeDiagnosticErrorCode(input.errorCode) } : {}),
    ...(input.errorCode === 'WRITER_NOT_AUTHORIZED' &&
      (input.writerDenial === 'SESSION_MISMATCH' ||
       input.writerDenial === 'DEVICE_MISMATCH' ||
       input.writerDenial === 'GENERATION_MISMATCH')
      ? { writerDenial: input.writerDenial } : {}),
    method,
    status,
    durationMs: Math.round(input.durationMs),
    outcome: status === null ? 'network_error' : status >= 500 ? 'server_error'
      : status >= 400 ? 'client_error' : 'ok',
  };
}

export function emitHttpDiagnostic(event: DiagnosticHttpEvent, write: (line: string) => void): void {
  write(JSON.stringify(event));
}

