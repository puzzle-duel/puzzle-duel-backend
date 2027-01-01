/**
 * PZD-40 Stage F1 candidate Tournament HTTP surface (node:http).
 *
 * OpenAPI candidate — not an Accepted production contract until owner freeze.
 * No NestJS dependency (repo has none; ADR-005 scaffolding not authorized).
 * Live Apple/Google OAuth credentials are NOT invented here.
 *
 * MemoryVerifiedAuthorizationGateway is never used on these routes.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadCommittedMoveBoard } from './committed-move-board.mts';
import { timeAsync } from '../../diagnostics/request-performance.mts';
import { DiagnosticReportStore } from '../../diagnostics/report-store.mts';
import { safeDiagnosticErrorCode } from '../../diagnostics/http-correlation.mts';
import {
  JwtVerificationError,
  type PinnedRs256JwtVerifier,
} from './pinned-jwt-verifier.mts';
import type { PostgresVerifiedIdentitySessionStore } from './postgres-verified-sessions.mts';
import type { PostgresSameDeviceRecovery } from './postgres-same-device-recovery.mts';
import type { PostgresUnanchoredWriterReclaim } from './unanchored-writer-reclaim.mts';
import type { DeviceRecoveryProofInput } from './device-recovery-proof.mts';
import type { AtomicDailyClaimBootstrap } from '../claims/atomic-claim-bootstrap.mts';
import { loadCelestialPublicBoard } from '../adjudication/celestial-public-board.mts';
import { isCelestialRankedRules } from '../ruleset/ranked-ruleset.mts';
import { stagingCelestialWireEnabled } from '../ruleset/ranked-celestial-flag.mts';
import { resolveActiveSubgameOrdinal } from '../claims/active-ordinal.mts';
import { StagingVerificationApiAuthority } from '../verification/staging-verification-api.mts';
import { readOwnedVerificationStatusCandidate } from '../verification/verification-status.mts';
import type { PostgresSeriesWriterStore } from './series-writer-binding.mts';
import { SessionAuthorizationGateway, type WriterDenialCategory } from './session-authorization-gateway.mts';
import type { TrustedGameplayService } from '../adjudication/trusted-gameplay.mts';
import { validateUntrustedClientCommand } from '../adjudication/client-commands.mts';
import type { SeriesFenceStore } from '../ingress/series-fence.mts';
import type pg from 'pg';
import { OrdinalIntegrityError } from '../claims/active-ordinal.mts';
import { evaluateLeaderboardReadEligibility } from '../results/f2a-publication-schema.mts';
import { CertifiedResultAuthorityCandidate } from '../results/verified-evidence-certificate.mts';
import {
  F2C_CATEGORIES,
  F2C_PAGE_SIZE_LIMIT,
  visibleWeekStarts,
  type F2CCategory,
  type F2CRankingService,
} from '../results/f2c-rankings.mts';
import { loadPlayerBadgeCollection } from '../results/player-badges.mts';
import {
  loadPersonalRecordsSnapshot,
  syncPracticePersonalRecords,
  type PracticeRecordIdentityPolicy,
} from '../results/player-personal-records.mts';
import { recordPracticeCompletionsAndEvaluate } from '../badges/badge-evaluators.mts';
import {
  buildBadgeSyncDiagnostic,
  emitBadgeSyncDiagnostic,
  type BadgeSyncDiagnostic,
} from '../badges/badge-sync-diagnostics.mts';
import {
  RANKED_HTTP_DISABLED_ERROR,
  resolveRankedHttpFeatureGate,
  type RankedHttpGateConfig,
} from './ranked-feature-gate.mts';
import {
  assertExactActiveFamily,
  resolveCanonicalStagingPlayer,
  detectAccountClassColumn,
  GUEST_ISSUER,
} from '../../staging/staging-access-token.mts';
import type { VerifiedJwtIdentity } from './pinned-jwt-verifier.mts';
import { loadWeeklyTournamentOverview } from '../claims/weekly-tournament-overview.mts';
import {
  AVATAR_MAX_BYTES,
  enrichLeaderboardRows,
  handlePublicProfileCall,
  isPublicProfilePath,
} from '../profile/player-public-profile.mts';
import { progressionAwardWireForOfficialSeries } from '../progression/progression-awards.mts';
import {
  LeagueReadError,
  readLeagueStandings,
  readLeagueSummit,
  readLeagueToday,
  summitQueryRejected,
} from '../league/league-store.mts';

const MAX_BODY = 16_384;
export const RANKED_AUTH_REQUIRED_ERROR = 'RANKED_AUTH_REQUIRED' as const;
const PERSONAL_RECORDS_PATH = '/v1/profile/me/personal-records';
const PRACTICE_RECORDS_SYNC_PATH = '/v1/profile/me/personal-records/practice/sync';
const PRACTICE_BADGE_SYNC_PATH = '/v1/profile/me/badges/practice/sync';
const WEEKLY_CALENDAR_PATH = '/v1/tournament/calendar';
const writerDiagnostics = new WeakMap<ServerResponse, WriterDenialCategory>();
/** Staging ingress reads this for correlated privacy-safe HTTP diagnostics only. */
export function writerDenialDiagnostic(res: ServerResponse): WriterDenialCategory | undefined {
  return writerDiagnostics.get(res);
}

/** Account-scoped reads/writes — no tournament gameplay session required. */
export function isAccountScopedReadPath(path: string): boolean {
  return path === '/v1/tournament/me/badges'
    || path === '/v1/profile/me/badges'
    || path === PERSONAL_RECORDS_PATH
    || path === PRACTICE_RECORDS_SYNC_PATH
    || path === PRACTICE_BADGE_SYNC_PATH
    || path === '/v1/diagnostics/reports'
    || path === WEEKLY_CALENDAR_PATH
    || path === '/v1/tournament/league/standings'
    || path === '/v1/tournament/league/today'
    || path === '/v1/tournament/league/summit'
    || isPublicProfilePath(path);
}

/** Official ranked mutations require verified Apple/Google identity (PZD-26). */
export function rankedRouteRequiresVerifiedAccount(path: string): boolean {
  if (path === '/v1/diagnostics/reports') return false;
  if (path.startsWith('/v1/tournament/leaderboards/')) return false;
  if (path === '/v1/tournament/me/badges') return false;
  if (path === '/v1/profile/me/badges') return false;
  if (path === PERSONAL_RECORDS_PATH) return false;
  if (path === PRACTICE_RECORDS_SYNC_PATH) return false;
  if (path === PRACTICE_BADGE_SYNC_PATH) return false;
  if (path === WEEKLY_CALENDAR_PATH) return false;
  if (isPublicProfilePath(path)) return false;
  if (path.startsWith('/v1/tournament/manifests/')) return false;
  return path.startsWith('/v1/tournament/');
}


function send(res: ServerResponse, status: number, data: unknown): void {
  const body = status === 204 ? '' : JSON.stringify(data);
  // The response already contains this protocol error in JSON. Mirror only
  // known safe codes into a staging-only header for request-id correlation.
  // Never log or expose raw response data, tokens, or arbitrary errors.
  const code = process.env.PZD_RUNTIME_PROFILE === 'staging' && status >= 400 &&
    data !== null && typeof data === 'object' && !Array.isArray(data)
    ? safeDiagnosticErrorCode((data as { error?: unknown }).error)
    : undefined;
  // Also retain the header in ServerResponse's header map so that the
  // staging ingress 'finish' diagnostic can access it through getHeader().
  if (code) res.setHeader('x-pzd-error-code', code);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/**
 * Ranked rules the client can render (`x-pzd-ranked-rules`, comma-separated).
 * Absent header = legacy client = `core-001.v3` only. Never authority input:
 * it can only cause an explicit 426, never select or alter a ruleset.
 */
function declaredRankedRules(req: IncomingMessage): readonly string[] {
  const raw = req.headers['x-pzd-ranked-rules'];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof value !== 'string' || value.length > 256) return [];
  return value.split(',').map((v) => v.trim()).filter((v) => /^[a-z0-9.\-]{1,64}$/.test(v));
}

function rankedStateRequiresCapability(
  stateJson: unknown,
  declared: readonly string[],
  celestialWire = false,
): boolean {
  if (stateJson === null || typeof stateJson !== 'object' || Array.isArray(stateJson)) return false;
  const contract = (stateJson as { contract?: unknown }).contract;
  if (isCelestialRankedRules(contract) && !celestialWire) return true;
  if (contract === undefined) return false;
  return typeof contract !== 'string' || !declared.includes(contract);
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const lengthHeader = req.headers['content-length'];
  if (req.headers['transfer-encoding'] !== undefined) return null;
  const length =
    lengthHeader === undefined ? 0 : Number.parseInt(String(lengthHeader), 10);
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BODY) {
    return null;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY) return null;
    chunks.push(buf);
  }
  if (lengthHeader !== undefined && total !== length) return null;
  return Buffer.concat(chunks);
}

async function readLimitedBody(
  req: IncomingMessage,
  max: number,
): Promise<Buffer | null | 'too_large'> {
  const lengthHeader = req.headers['content-length'];
  if (req.headers['transfer-encoding'] !== undefined) return null;
  const length = lengthHeader === undefined ? 0 : Number.parseInt(String(lengthHeader), 10);
  if (!Number.isSafeInteger(length) || length < 0) return null;
  if (length > max) return 'too_large';
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > max) return 'too_large';
    chunks.push(buf);
  }
  if (lengthHeader !== undefined && total !== length) return null;
  return Buffer.concat(chunks);
}

export interface TournamentHttpDeps {
  verifier: PinnedRs256JwtVerifier;
  sessions: PostgresVerifiedIdentitySessionStore;
  claims: AtomicDailyClaimBootstrap;
  writers: PostgresSeriesWriterStore;
  /** Optional, server-controlled candidate; absent means all recovery routes deny. */
  sameDeviceRecovery?: PostgresSameDeviceRecovery;
  /**
   * Verified-account reclaim for legacy unanchored writers only.
   * Independent of device-crypto recovery; never backfills device anchors.
   */
  unanchoredWriterReclaim?: PostgresUnanchoredWriterReclaim;
  fence: SeriesFenceStore;
  /** Pool used for canonical ordinal resolution (P1-F14). */
  pool: pg.Pool;
  /**
   * Factory: build a TrustedGameplayService bound to this verified session.
   * Must use SessionAuthorizationGateway — never MemoryVerifiedAuthorizationGateway.
   */
  gameplayForSession: (
    gateway: SessionAuthorizationGateway,
  ) => TrustedGameplayService;
  /** Simple in-process rate limit: max requests per player per window. */
  rateLimit?: {
    maxPerWindow: number;
    windowMs: number;
  };
  /**
   * Server-side ranked HTTP gate config. Defaults to process env.
   * Never derived from request headers/query/body.
   * Cannot override NODE_ENV=production hard deny (P0-FG01).
   */
  /**
   * Present only when this process is allowed to read F2 rankings.
   * The UAT server sets it. Production does not construct that server.
   */
  rankings?: F2CRankingService;
  /** Server HMAC key. Never read from the request. */
  provenanceKey?: string;
  /** Test-only server-constructed certificate read authority; never request-configurable. */
  testOnlyCertificateAuthorityCandidate?: CertifiedResultAuthorityCandidate;
  /** Server-constructed runtime capability, never request-controlled. */
  stagingVerification?: Readonly<{ authority: StagingVerificationApiAuthority; certificates: CertifiedResultAuthorityCandidate }>;
  /** Accepted Practice record identities; absent = legacy `gen-001.v1` only. */
  practiceRecordPolicy?: PracticeRecordIdentityPolicy;
  /** Staging-only durable persistence hook for validated diagnostic events. */
  diagnosticReportPersist?: (reportId: string, events: readonly unknown[]) => void;
  /**
   * Staging centralized diagnostic sink (same file as http_completed).
   * Non-fatal: write failures must never fail the HTTP response.
   */
  diagnosticSink?: (line: string) => void;
  rankedHttpGate?: RankedHttpGateConfig;
  /** Test harness only; not wired to staging or production bootstraps. */
  celestialWireTestEnabled?: boolean;
  /**
   * Optional injected runtime env that may ONLY tighten denial (P0-FG02).
   * Never overrides a real `process.env.NODE_ENV=production|prod` veto.
   * Production omits this; harnesses may inject a synthetic production-like
   * env to force deny, but cannot use NODE_ENV=test to enable under prod.
   */
  actualRuntimeEnv?: NodeJS.ProcessEnv;
}

function celestialWireEnabled(deps: TournamentHttpDeps): boolean {
  // Real staging config must satisfy both independent server gates.
  if (deps.rankedHttpGate?.runtimeProfile === 'staging' &&
      stagingCelestialWireEnabled() &&
      resolveRankedHttpFeatureGate(deps.rankedHttpGate, { injectedRuntimeEnv: deps.actualRuntimeEnv }).enabled) {
    return true;
  }
  // Explicit test harness opt-in, never from an HTTP header or public config.
  return deps.celestialWireTestEnabled === true &&
    deps.rankedHttpGate?.runtimeProfile === 'test' &&
    deps.actualRuntimeEnv?.NODE_ENV === 'test' &&
    process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'prod' &&
    process.env.PZD_RUNTIME_PROFILE !== 'production' && process.env.PZD_RUNTIME_PROFILE !== 'staging' &&
    resolveRankedHttpFeatureGate(deps.rankedHttpGate, { injectedRuntimeEnv: deps.actualRuntimeEnv }).enabled;
}

function certificateAuthority(deps: TournamentHttpDeps): CertifiedResultAuthorityCandidate | undefined {
  return deps.stagingVerification?.certificates ?? deps.testOnlyCertificateAuthorityCandidate;
}

type RateBucket = { count: number; resetAt: number };

export function createTournamentHttpHandler(deps: TournamentHttpDeps) {
  if(deps.testOnlyCertificateAuthorityCandidate &&
     (!(deps.testOnlyCertificateAuthorityCandidate instanceof CertifiedResultAuthorityCandidate) ||
       deps.rankedHttpGate?.runtimeProfile!=='test' || !celestialWireEnabled(deps))) {
    throw new Error('CERTIFICATE_TEST_ONLY_REQUIRED');
  }
  if (deps.stagingVerification) {
    if (deps.testOnlyCertificateAuthorityCandidate ||
        !(deps.stagingVerification.authority instanceof StagingVerificationApiAuthority) ||
        !(deps.stagingVerification.certificates instanceof CertifiedResultAuthorityCandidate) ||
        !deps.stagingVerification.certificates.usesPublishedQueue ||
        deps.rankedHttpGate?.runtimeProfile !== 'staging' || !celestialWireEnabled(deps))
      throw new Error('VERIFICATION_API_AUTHORITY_REQUIRED');
    deps.stagingVerification.authority.assertFor(deps.pool);
  }
  const buckets = new Map<string, RateBucket>();
  const diagnosticReports = new DiagnosticReportStore(Date.now, deps.diagnosticReportPersist);
  const rate = deps.rateLimit ?? { maxPerWindow: 120, windowMs: 60_000 };

  function checkRate(playerId: string): boolean {
    const now = Date.now();
    const b = buckets.get(playerId);
    if (!b || now >= b.resetAt) {
      buckets.set(playerId, { count: 1, resetAt: now + rate.windowMs });
      return true;
    }
    if (b.count >= rate.maxPerWindow) return false;
    b.count += 1;
    return true;
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // P0 ranked gate: before any JWT verify, session, claim, or gameplay work.
    // Client enable/bypass headers/query/body are intentionally ignored.
    // P0-FG01/FG02: real process.env.NODE_ENV=production hard-denies even if
    // rankedHttpGate or actualRuntimeEnv claim test/development enablement.
    const gate = resolveRankedHttpFeatureGate(deps.rankedHttpGate, {
      injectedRuntimeEnv: deps.actualRuntimeEnv,
    });
    if (!gate.enabled) {
      send(res, 503, {
        error: RANKED_HTTP_DISABLED_ERROR,
        reason: gate.denyReason,
      });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    try {
      if (path === '/v1/tournament/session') {
        return await handleSession(req, res, method, deps);
      }

      const identity = deps.verifier.verifyAuthorizationHeader(
        req.headers.authorization,
      );

      // Account-scoped profile/diagnostics: Bearer + exact-family (when present).
      // Does not require an active tournament gameplay session secret.
      if (isAccountScopedReadPath(path)) {
        const account = await timeAsync('request_account_auth', () => authenticateAccountScoped(deps, identity));
        if (!account) {
          send(res, 401, { error: 'UNAUTHENTICATED' });
          return;
        }
        if (!checkRate(account.playerId)) {
          send(res, 429, { error: 'RATE_LIMITED' });
          return;
        }
        if (isPublicProfilePath(path)) {
          const verified = accountScopedRequiresVerified(identity);
          let body: Buffer | null = null;
          if (path === '/v1/profile/me/avatar' && method === 'PUT') {
            const read = await readLimitedBody(req, AVATAR_MAX_BYTES);
            if (read === 'too_large') {
              send(res, 413, { error: 'AVATAR_TOO_LARGE' });
              return;
            }
            if (read === null) {
              send(res, 400, { error: 'MALFORMED_REQUEST' });
              return;
            }
            body = read;
          } else if (method === 'PATCH' || method === 'POST') {
            body = await readBody(req);
            if (body === null) {
              send(res, 400, { error: 'MALFORMED_REQUEST' });
              return;
            }
          }
          const result = await handlePublicProfileCall({
            pool: deps.pool,
            playerId: account.playerId,
            verified,
            method,
            path,
            body,
            avatarSize: url.searchParams.get('size') === 'thumb' ? 'thumb' : 'profile',
          });
          if (result.bytes) {
            res.writeHead(result.status, {
              'content-type': 'image/jpeg',
              'cache-control': 'private, no-store',
              'x-content-type-options': 'nosniff',
              'content-length': result.bytes.length,
            });
            res.end(result.bytes);
            return;
          }
          send(res, result.status, result.body);
          return;
        }
        if (path === '/v1/diagnostics/reports' && method === 'POST') {
          if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'prod') {
            send(res, 404, { error: 'NOT_FOUND' });
            return;
          }
          const raw = await readBody(req);
          if (!raw) {
            send(res, 400, { error: 'MALFORMED_REQUEST' });
            return;
          }
          let payload: unknown;
          try { payload = JSON.parse(raw.toString('utf8')); }
          catch { send(res, 400, { error: 'MALFORMED_REQUEST' }); return; }
          const result = diagnosticReports.submit(account.playerId, payload);
          send(res, result.ok ? 201 : result.status,
            result.ok ? { reportId: result.reportId } : { error: result.error });
          return;
        }
        if ((path === '/v1/tournament/me/badges' || path === '/v1/profile/me/badges')
            && method === 'GET') {
          await sendPlayerBadges(res, deps, account.playerId, url);
          return;
        }
        if (path === PERSONAL_RECORDS_PATH && method === 'GET') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          await sendPersonalRecords(res, deps, account.playerId);
          return;
        }
        if (path === PRACTICE_RECORDS_SYNC_PATH && method === 'POST') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          const raw = await readBody(req);
          if (!raw) {
            send(res, 400, { error: 'MALFORMED_REQUEST' });
            return;
          }
          let payload: unknown;
          try { payload = JSON.parse(raw.toString('utf8')); }
          catch { send(res, 400, { error: 'MALFORMED_REQUEST' }); return; }
          const result = await syncPracticePersonalRecords(
            deps.pool,
            account.playerId,
            payload,
            deps.practiceRecordPolicy,
          );
          if (!result.ok) {
            send(res, result.status, { error: result.error });
            return;
          }
          send(res, 200, {
            records: result.snapshot.records,
            schemaReady: result.snapshot.schemaReady,
            acknowledgements: result.acknowledgements,
            rejections: result.rejections,
          });
          return;
        }
        if (path === PRACTICE_BADGE_SYNC_PATH && method === 'POST') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          const syncStarted = process.hrtime.bigint();
          const requestIdHeader = res.getHeader('x-request-id');
          const requestId =
            typeof requestIdHeader === 'string' ? requestIdHeader : undefined;
          const emitSyncDiag = (event: BadgeSyncDiagnostic): void => {
            try {
              emitBadgeSyncDiagnostic(event, (line) => {
                if (deps.diagnosticSink) deps.diagnosticSink(line);
              });
            } catch {
              // Diagnostic I/O must never fail a committed sync response.
            }
          };
          const raw = await readBody(req);
          if (!raw) {
            emitSyncDiag(buildBadgeSyncDiagnostic('badge_sync_failed', {
              requestId,
              httpStatus: 400,
              durationMs: Number(process.hrtime.bigint() - syncStarted) / 1_000_000,
              errorCategory: 'MALFORMED_REQUEST',
            }));
            send(res, 400, { error: 'MALFORMED_REQUEST' });
            return;
          }
          let payload: unknown;
          try { payload = JSON.parse(raw.toString('utf8')); }
          catch {
            emitSyncDiag(buildBadgeSyncDiagnostic('badge_sync_failed', {
              requestId,
              httpStatus: 400,
              durationMs: Number(process.hrtime.bigint() - syncStarted) / 1_000_000,
              errorCategory: 'MALFORMED_REQUEST',
            }));
            send(res, 400, { error: 'MALFORMED_REQUEST' });
            return;
          }
          const submittedCount = Array.isArray(
            payload && typeof payload === 'object' && !Array.isArray(payload)
              ? (payload as { completions?: unknown }).completions
              : undefined,
          )
            ? ((payload as { completions: unknown[] }).completions.length)
            : undefined;
          emitSyncDiag(buildBadgeSyncDiagnostic('badge_sync_received', {
            requestId,
            submittedCount,
          }));
          try {
            const syncResult = await syncPracticeBadgeEvidence(
              deps.pool,
              account.playerId,
              payload,
            );
            const durationMs = Number(process.hrtime.bigint() - syncStarted) / 1_000_000;
            emitSyncDiag(buildBadgeSyncDiagnostic('practice_completion_persisted', {
              requestId,
              acceptedCount: syncResult.insertedCompletions,
              duplicateCount: syncResult.completionDuplicates,
              lifetimeCompletionCount: syncResult.lifetimeCompletionCount,
            }));
            if (syncResult.practiceMasterNewlyGranted > 0) {
              emitSyncDiag(buildBadgeSyncDiagnostic('practice_master_awarded', {
                requestId,
                newlyAwardedMilestoneCount: syncResult.practiceMasterNewlyGranted,
                practiceMasterEarnedCount: syncResult.practiceMasterEarnedCount,
              }));
            }
            emitSyncDiag(buildBadgeSyncDiagnostic('badge_sync_completed', {
              requestId,
              submittedCount,
              acceptedCount: syncResult.insertedCompletions,
              duplicateCount: syncResult.completionDuplicates,
              lifetimeCompletionCount: syncResult.lifetimeCompletionCount,
              practiceMasterEarnedCount: syncResult.practiceMasterEarnedCount,
              newlyAwardedMilestoneCount: syncResult.practiceMasterNewlyGranted,
              httpStatus: 200,
              durationMs,
            }));
            send(res, 200, {
              ok: syncResult.ok,
              insertedCompletions: syncResult.insertedCompletions,
              awardsGranted: syncResult.awardsGranted,
              duplicatesPrevented: syncResult.duplicatesPrevented,
            });
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : '';
            const pgCode =
              typeof err === 'object' && err !== null && 'code' in err
                ? String((err as { code?: unknown }).code ?? '')
                : '';
            const allowlisted = new Set([
              'MALFORMED_REQUEST',
              'BATCH_TOO_LARGE',
              'INVALID_UTC_DATE',
              'INVALID_COMPLETED_AT_MS',
              'SCHEMA_NOT_READY',
            ]);
            const code = pgCode === '42P01'
              ? 'SCHEMA_NOT_READY'
              : allowlisted.has(rawMsg) ? rawMsg : 'BADGE_SYNC_FAILED';
            const status =
              code === 'MALFORMED_REQUEST' ||
              code === 'BATCH_TOO_LARGE' ||
              code === 'INVALID_UTC_DATE' ||
              code === 'INVALID_COMPLETED_AT_MS'
                ? 400
                : 503;
            emitSyncDiag(buildBadgeSyncDiagnostic('badge_sync_failed', {
              requestId,
              submittedCount,
              httpStatus: status,
              durationMs: Number(process.hrtime.bigint() - syncStarted) / 1_000_000,
              errorCategory: code,
            }));
            send(res, status, { error: code });
          }
          return;
        }
        if (path === '/v1/tournament/league/standings' && method === 'GET') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          await timeAsync('league_read', () => sendLeagueStandings(res, deps, account.playerId));
          return;
        }
        if (path === '/v1/tournament/league/today' && method === 'GET') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          await timeAsync('league_read', () => sendLeagueToday(res, deps, account.playerId, url));
          return;
        }
        if (path === '/v1/tournament/league/summit' && method === 'GET') {
          if (!accountScopedRequiresVerified(identity)) {
            send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
            return;
          }
          await timeAsync('league_read', () => sendLeagueSummit(res, deps, account.playerId, url));
          return;
        }
        if (path === WEEKLY_CALENDAR_PATH && method === 'GET') {
          const verified = accountScopedRequiresVerified(identity);
          const overview = await timeAsync('calendar_overview', () => loadWeeklyTournamentOverview(deps.pool, {
            playerId: account.playerId,
            accountScoped: verified,
            testOnlyDeferredVerificationCandidate:!!certificateAuthority(deps),
          }));
          send(res, 200, {
            weekStartUtc: overview.weekStartUtc,
            weekEndUtc: overview.weekEndUtc,
            serverNowMs: overview.serverNowMs,
            currentTournamentDate: overview.currentTournamentDate,
            completedDayCount: overview.completedDayCount,
            playablePastDayCount: overview.playablePastDayCount,
            accountScoped: overview.accountScoped,
            days: overview.days,
          });
          return;
        }
        send(res, 404, { error: 'NOT_FOUND' });
        return;
      }

      const secret = req.headers['x-pzd-session-secret'];
      if (typeof secret !== 'string') {
        send(res, 401, { error: 'UNAUTHENTICATED' });
        return;
      }
      const session = await timeAsync('request_session_auth', () => deps.sessions.authenticateVerifiedSession(
        identity,
        secret,
      ));
      if (!session) {
        send(res, 401, { error: 'UNAUTHENTICATED' });
        return;
      }
      if (!checkRate(session.playerId)) {
        send(res, 429, { error: 'RATE_LIMITED' });
        return;
      }
      // Reject staging guest bearers before claim/writer/gameplay mutation.
      // Non-staging verifiers omit accountType and already reject guest claims.
      if (identity.accountType === 'guest' && rankedRouteRequiresVerifiedAccount(path)) {
        send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
        return;
      }

      // Candidate only: UAT server opts in explicitly after schema migration.
      // Existing ranked gate and verified JWT/session checks run before this.
      const recovery = deps.sameDeviceRecovery;
      if (path === '/v1/tournament/devices/register' && method === 'POST') {
        if (!recovery) {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const raw = await readBody(req);
        if (!raw) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        let payload: unknown;
        try { payload = JSON.parse(raw.toString('utf8')); }
        catch { send(res, 400, { error: 'MALFORMED_REQUEST' }); return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const args = payload as Record<string, unknown>;
        if (typeof args.spkiBase64Url !== 'string' ||
            typeof args.signatureBase64Url !== 'string') {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const outcome = await recovery.registerKey({
          session,
          spkiBase64Url: args.spkiBase64Url,
          signatureBase64Url: args.signatureBase64Url,
        });
        send(res, outcome.ok ? 200 : 409,
          outcome.ok ? outcome.data : { error: outcome.reason });
        return;
      }

      const challengeMatch =
        /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/recovery-challenge$/.exec(path);
      if (challengeMatch && method === 'POST') {
        if (!recovery) {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        if (req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined &&
             req.headers['content-length'] !== '0')) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const outcome = await recovery.issueChallenge({
          session, seriesId: challengeMatch[1]!,
        });
        send(res, outcome.ok ? 200 : 409,
          outcome.ok ? outcome.data : { error: outcome.reason });
        return;
      }

      const recoveryMatch =
        /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/recover-writer$/.exec(path);
      if (recoveryMatch && method === 'POST') {
        if (!recovery) {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const raw = await readBody(req);
        if (!raw) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        let payload: unknown;
        try { payload = JSON.parse(raw.toString('utf8')); }
        catch { send(res, 400, { error: 'MALFORMED_REQUEST' }); return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const data = payload as Record<string, unknown>;
        if (!data.proof || typeof data.proof !== 'object' ||
            Array.isArray(data.proof) ||
            typeof data.signatureBase64Url !== 'string') {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const outcome = await recovery.recover({
          session, seriesId: recoveryMatch[1]!,
          proof: data.proof as DeviceRecoveryProofInput,
          signatureBase64Url: data.signatureBase64Url,
        });
        send(res, outcome.ok ? 200 : 409,
          outcome.ok ? outcome.data : { error: outcome.reason });
        return;
      }

      const reclaimMatch =
        /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/reclaim-writer$/.exec(path);
      if (reclaimMatch && method === 'POST') {
        const reclaim = deps.unanchoredWriterReclaim;
        if (!reclaim) {
          send(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        if (req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined &&
             req.headers['content-length'] !== '0')) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const outcome = await reclaim.reclaim({
          session, seriesId: reclaimMatch[1]!,
        });
        send(res, outcome.ok ? 200 : 409,
          outcome.ok ? outcome.data : { error: outcome.reason });
        return;
      }

      if (path === '/v1/tournament/claims/daily' && method === 'POST') {
        const raw = await readBody(req);
        if (!raw) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          Object.keys(parsed as object).some((k) => k !== 'originalUtcDate')
        ) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const originalUtcDate = (parsed as { originalUtcDate?: unknown })
          .originalUtcDate;
        if (typeof originalUtcDate !== 'string') {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        // Reject client authority fields if smuggled somehow.
        const result = await timeAsync('claim_bootstrap', () => deps.claims.claimAndBootstrap({
          session,
          originalUtcDate,
          clientRankedRules: declaredRankedRules(req),
          celestialWireTestAllowed: celestialWireEnabled(deps),
        }));
        if (!result.ok) {
          const status =
            result.reason === 'CLAIM_WINDOW_CLOSED'
              ? 403
              : result.reason === 'INVALID_DATE'
                ? 400
                : result.reason === 'CLIENT_UPGRADE_REQUIRED'
                  ? 426
                  : 503;
          if(result.reason==='VERIFICATION_QUEUE_BUSY')res.setHeader('retry-after','30');
          send(res, status, { error: result.reason });
          return;
        }
        send(res, result.original ? 201 : 200, {
          seriesId: result.claim.seriesId,
          originalUtcDate: result.claim.originalUtcDate,
          startedAtMs: result.claim.startedAtMs,
          manifestDigest: result.claim.manifestDigest,
          status: result.claim.status,
          original: result.original,
          writerGeneration: result.writerGeneration,
        });
        return;
      }

      const seriesMatch = /^\/v1\/tournament\/series\/([0-9a-f-]{36})$/.exec(
        path,
      );
      if (seriesMatch && method === 'GET') {
        const seriesId = seriesMatch[1]!;
        const claim = await deps.claims.getClaimForPlayer(
          session.playerId,
          seriesId,
        );
        if (!claim) {
          send(res, 404, { error: 'SERIES_NOT_OWNED' });
          return;
        }
        const fence = await deps.fence.get(seriesId);
        const writer = await deps.writers.get(seriesId);
        // GET must not renew inactivity — fence is read-only here.
        send(res, 200, {
          seriesId: claim.seriesId,
          originalUtcDate: claim.originalUtcDate,
          startedAtMs: claim.startedAtMs,
          manifestDigest: claim.manifestDigest,
          status: claim.status,
          boardRevision: fence?.boardRevision ?? null,
          writerGeneration: writer?.writerGeneration ?? null,
          idleDeadlineAtMs: fence?.idleDeadlineAt.getTime() ?? null,
          thinkingExtensionConsumed: fence?.thinkingExtensionConsumed ?? null,
        });
        return;
      }

      const cmdMatch =
        /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/commands$/.exec(path);
      if (cmdMatch && method === 'POST') {
        const seriesId = cmdMatch[1]!;
        const raw = await readBody(req);
        if (!raw) {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          send(res, 400, { error: 'MALFORMED_REQUEST' });
          return;
        }
        const validated = validateUntrustedClientCommand(parsed);
        if (!validated.ok) {
          send(res, 400, { error: validated.reason });
          return;
        }

        // A client header cannot enable Celestial. An owned Celestial series
        // is rejected before command admission unless the test gate and
        // capability both hold. Non-owned series retain existing auth behavior.
        const celestialClaim = await deps.pool.query<{ rules_version: string }>(
          `SELECT DISTINCT rules_version FROM trusted_challenge_binding
           WHERE series_key=$1 AND player_id=$2`,
          [seriesId, session.playerId],
        );
        if (celestialClaim.rows.some(row => isCelestialRankedRules(row.rules_version) &&
            (!celestialWireEnabled(deps) || !declaredRankedRules(req).includes(row.rules_version)))) {
          send(res, 426, { error: 'CLIENT_UPGRADE_REQUIRED' });
          return;
        }

        // P0-F11/F12/P1-F15: no writer mutation before authoritative admission.
        // device_handoff goes through TrustedGameplayService → AtomicDeviceHandoffUnitOfWork.
        const gateway = new SessionAuthorizationGateway({
          session,
          writers: deps.writers,
          loadOwnedClaim: (playerId, key) =>
            deps.claims.getClaimForPlayer(playerId, key),
          resolveActiveOrdinal: (key, playerId) =>
            resolveActiveSubgameOrdinal(deps.pool, key, playerId, !!certificateAuthority(deps)),
        });
        const gameplay = deps.gameplayForSession(gateway);
        const writerHint =
          validated.command.commandType === 'move' && validated.command.move
            ? validated.command.move.writerGeneration
            : validated.command.commandType === 'device_handoff'
              ? validated.command.expectedWriterGeneration
              : undefined;
        const decision = await timeAsync('command', () => gameplay.handleClientCommand(validated.command, {
          seriesKeyHint: seriesId,
          playerIdHint: session.playerId,
          writerGenerationHint: writerHint,
        }));
        if (decision.decision === 'unavailable') {
          send(res, 503, { error: decision.reason });
          return;
        }
        if (decision.decision === 'reject') {
          if (process.env.PZD_RUNTIME_PROFILE === 'staging' &&
              decision.reason === 'WRITER_NOT_AUTHORIZED' && gateway.writerDenialCategory) {
            writerDiagnostics.set(res, gateway.writerDenialCategory);
          }
          send(res, 409, {
            error: decision.reason,
            admissionResult: decision.admissionResult ?? null,
            ...(decision.advanceAdmission
              ? { advanceAdmission: decision.advanceAdmission }
              : {}),
          });
          return;
        }
        // Move admission remains committed and authoritative. Include an
        // independently read, owned snapshot in the SAME response so clients
        // don't have to wait for another network round-trip before animation.
        // If the read fails or revision/hash differ, omit the snapshot and
        // allow clients to use the unchanged GET /board recovery path.
        let authoritativeBoard: Record<string, unknown> | null = null;
        if (validated.command.commandType === 'move') {
          try {
            const latest = await timeAsync('board_projection', async () => {
              const fast = await timeAsync('board_projection_receipt', () => loadCommittedMoveBoard(deps.pool, {
                decision, seriesId, playerId: session.playerId, sessionId: session.sessionId,
                celestialWire: celestialWireEnabled(deps), declaredRules: declaredRankedRules(req),
              })).catch(() => null);
              return fast === null
                ? timeAsync('board_projection_fallback', () => loadOwnedBoard(deps, session.playerId, seriesId, session.sessionId, declaredRankedRules(req)))
                : { status: 200, body: fast };
            });
            if (latest.status === 200 &&
                latest.body.boardRevision === decision.boardRevision &&
                latest.body.stateHash === decision.stateHash) {
              authoritativeBoard = latest.body;
            }
          } catch {
            // A committed command must never become a reported HTTP failure
            // merely because a supplementary board read failed.
          }
        }
        send(res, 200, {
          decision: 'apply',
          boardRevision: decision.boardRevision,
          score: decision.score,
          scoreDelta: decision.scoreDelta,
          stateHash: decision.stateHash,
          terminal: decision.terminal,
          awaitAdvance: decision.awaitAdvance,
          duplicateReplay: decision.duplicateReplay ?? false,
          admissionResult: decision.admissionResult ?? null,
          ...(decision.progressionAward === undefined
            ? {}
            : { progressionAward: decision.progressionAward }),
          ...(authoritativeBoard == null ? {} : { authoritativeBoard }),
        });
        return;
      }

      const boardMatch = /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/board$/.exec(path);
      if (boardMatch && method === 'GET') {
        await sendOwnedBoard(
          res, deps, session.playerId, boardMatch[1]!, session.sessionId, declaredRankedRules(req),
        );
        return;
      }
      const resultsMatch = /^\/v1\/tournament\/series\/([0-9a-f-]{36})\/results$/.exec(path);
      if (resultsMatch && method === 'GET') {
        await sendOwnedResults(res, deps, session.playerId, resultsMatch[1]!);
        return;
      }
      if (path === '/v1/tournament/leaderboards/weeks' && method === 'GET') {
        await sendVisibleWeeks(res, deps);
        return;
      }
      if (path === '/v1/tournament/leaderboards/daily' && method === 'GET') {
        await sendLeaderboard(res, deps, session.playerId, 'daily', url, identity.accountType !== 'guest');
        return;
      }
      if (path === '/v1/tournament/leaderboards/weekly' && method === 'GET') {
        await sendLeaderboard(res, deps, session.playerId, 'weekly', url, identity.accountType !== 'guest');
        return;
      }
      if (path === '/v1/tournament/league/standings' && method === 'GET') {
        if (identity.accountType === 'guest') {
          send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
          return;
        }
        await timeAsync('league_read', () => sendLeagueStandings(res, deps, session.playerId));
        return;
      }
      if (path === '/v1/tournament/league/today' && method === 'GET') {
        if (identity.accountType === 'guest') {
          send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
          return;
        }
        await timeAsync('league_read', () => sendLeagueToday(res, deps, session.playerId, url));
        return;
      }
      if (path === '/v1/tournament/league/summit' && method === 'GET') {
        if (identity.accountType === 'guest') {
          send(res, 403, { error: RANKED_AUTH_REQUIRED_ERROR });
          return;
        }
        await timeAsync('league_read', () => sendLeagueSummit(res, deps, session.playerId, url));
        return;
      }
      send(res, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      if (
        error instanceof JwtVerificationError ||
        (error instanceof Error && error.message === 'UNAUTHENTICATED')
      ) {
        send(res, 401, { error: 'UNAUTHENTICATED' });
        return;
      }
      send(res, 503, { error: 'AUTH_UNAVAILABLE' });
    }
  };
}

const ORDINAL_LABEL = ['', 'E1', 'E2', 'E3', 'M1', 'M2', 'H1'] as const;

function parseCategory(value: string | null): F2CCategory | null {
  if (!value) return null;
  return (F2C_CATEGORIES as readonly string[]).includes(value) ? (value as F2CCategory) : null;
}

function parsePageSize(value: string | null): number | null {
  if (value === null || value === '') return 50;
  if (!/^[1-9][0-9]{0,3}$/.test(value)) return null;
  const size = Number(value);
  if (size < 1 || size > F2C_PAGE_SIZE_LIMIT) return null;
  return size;
}

async function loadOwnedBoard(

  deps: TournamentHttpDeps,
  playerId: string,
  seriesId: string,
  sessionId: string,
  clientRankedRules: readonly string[] = [],
): Promise<{ status: number; body: Record<string, unknown> }> {
  const claim = await deps.claims.getClaimForPlayer(playerId, seriesId);
  if (!claim) {
    return { status: 404, body: { error: 'SERIES_NOT_OWNED' } };
  }
  let ordinal: number;
  try {
    ordinal = await resolveActiveSubgameOrdinal(deps.pool, seriesId, playerId, !!certificateAuthority(deps));
  } catch (error) {
    if (error instanceof OrdinalIntegrityError) {
      return { status: 409, body: { error: 'SERIES_STATE_INCONSISTENT' } };
    }
    throw error;
  }
  const snap = await deps.pool.query(
    `SELECT state_json, board_revision, score, status, terminal_reason, state_hash
     FROM authoritative_game_snapshot
     WHERE series_key = $1 AND player_id = $2 AND subgame_ordinal = $3`,
    [seriesId, playerId, ordinal],
  );
  const fence = await deps.fence.get(seriesId);
  const writer = await deps.writers.get(seriesId);
  const now = await deps.pool.query(
    `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
  );
  if (!snap.rowCount || !fence || !writer) {
    return { status: 409, body: { error: 'SERIES_STATE_INCONSISTENT' } };
  }
  const row = snap.rows[0]!;
  if (rankedStateRequiresCapability(row.state_json, clientRankedRules, celestialWireEnabled(deps))) {
    return { status: 426, body: { error: 'CLIENT_UPGRADE_REQUIRED' } };
  }
  let publicState: unknown = row.state_json;
  if (isCelestialRankedRules(row.state_json?.contract)) {
    // Fence and checkpoint must be from the same revision; never fall back to
    // a raw private state when a concurrent write or integrity check fails.
    if (Number(row.board_revision) !== fence.boardRevision) {
      return { status: 409, body: { error: 'SERIES_STATE_INCONSISTENT' } };
    }
    try {
      publicState = await loadCelestialPublicBoard(deps.pool, {
        seriesKey: seriesId, playerId, ordinal,
        expectedRevision: Number(row.board_revision), expectedHash: String(row.state_hash),
      });
    } catch {
      return { status: 409, body: { error: 'SERIES_STATE_INCONSISTENT' } };
    }
  }
  const verificationState=certificateAuthority(deps) && ordinal===6 &&
    fence.status==='AWAIT_ADVANCE' && !fence.resultsPublished
    ? await readOwnedVerificationStatusCandidate(deps.pool,seriesId,playerId):null;
  return { status: 200, body: {
    seriesId,
    ...(verificationState?{verificationState}:{}),
    ordinal,
    ordinalLabel: ORDINAL_LABEL[ordinal] ?? String(ordinal),
    status: claim.status,
    fenceStatus: fence.status,
    boardRevision: fence.boardRevision,
    score: Number(row.score),
    seriesScore: fence.score,
    gameStatus: String(row.status),
    terminalReason: row.terminal_reason === null ? null : String(row.terminal_reason),
    stateHash: String(row.state_hash),
    state: publicState,
    writerGeneration: writer.writerGeneration,
    writerSessionMatches: writer.sessionId === sessionId && writer.playerId === playerId,
    idleDeadlineAtMs: fence.idleDeadlineAt.getTime(),
    serverNowMs: Number(now.rows[0]?.ms),
    awaitAdvance: fence.status === 'AWAIT_ADVANCE',
    resultsPublished: fence.resultsPublished,
  } };
}

async function sendOwnedBoard(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  seriesId: string,
  sessionId: string,
  clientRankedRules: readonly string[] = [],
): Promise<void> {
  const result = await timeAsync('board_projection', () => loadOwnedBoard(deps, playerId, seriesId, sessionId, clientRankedRules));
  send(res, result.status, result.body);
}

/**
 * Resolve the account player for profile/diagnostics without a gameplay session.
 *
 * - Staging issuer JWTs (`GUEST_ISSUER`): require familyId + accountType and
 *   exact active refresh-family ownership. Missing claims fail closed (cannot
 *   skip family validation by omitting fields).
 * - Non-staging / legacy JWTs: no family claims expected; skip family check.
 * - Tournament player id comes from `tournament_verified_identity` when present
 *   (same mapping session open uses) so badge grants stay consistent.
 * - Never trusts a client-supplied player id. Never opens/mutates a session.
 */
async function authenticateAccountScoped(
  deps: TournamentHttpDeps,
  identity: VerifiedJwtIdentity,
): Promise<{ playerId: string } | null> {
  try {
    const isStagingIssuer = identity.issuer === GUEST_ISSUER;
    if (isStagingIssuer&&deps.stagingVerification) {
      deps.stagingVerification.authority.assertFor(deps.pool);
      if(!identity.familyId||!identity.accountType)return null;
      return {playerId:await resolveCanonicalStagingPlayer({pool:deps.pool,playerId:identity.subject,
        familyId:identity.familyId,expectedAccountType:identity.accountType})};
    }
    if (isStagingIssuer) {
      if (!identity.familyId || !identity.accountType) {
        return null;
      }
      const accountClassEnabled = await detectAccountClassColumn(deps.pool);
      await assertExactActiveFamily({
        pool: deps.pool,
        playerId: identity.subject,
        familyId: identity.familyId,
        expectedAccountType: identity.accountType,
        accountClassEnabled,
      });
    } else if (identity.familyId && identity.accountType) {
      // Non-staging tokens normally omit family claims; if present, enforce.
      const accountClassEnabled = await detectAccountClassColumn(deps.pool);
      await assertExactActiveFamily({
        pool: deps.pool,
        playerId: identity.subject,
        familyId: identity.familyId,
        expectedAccountType: identity.accountType,
        accountClassEnabled,
      });
    }
    const mapped = await deps.pool.query<{ player_id: string }>(
      `SELECT player_id FROM tournament_verified_identity
       WHERE issuer=$1 AND subject=$2`,
      [identity.issuer, identity.subject],
    );
    if (mapped.rowCount === 1) {
      return { playerId: String(mapped.rows[0]!.player_id) };
    }
    // No tournament identity yet: use JWT subject (empty badge collection /
    // diagnostic ownership key). Does not create tournament_verified_identity.
    if (typeof identity.subject === 'string' && identity.subject.length > 0) {
      return { playerId: identity.subject };
    }
    return null;
  } catch (error) {
    if (error instanceof Error && error.message === 'UNAUTHENTICATED') {
      return null;
    }
    throw error;
  }
}

/**
 * Personal-record cloud APIs require a verified account class.
 * Guests keep local-only practice records and never read another account's remote rows.
 */
function accountScopedRequiresVerified(identity: VerifiedJwtIdentity): boolean {
  if (identity.accountType === 'guest') return false;
  if (identity.issuer === GUEST_ISSUER) {
    return identity.accountType === 'verified';
  }
  // Non-staging verified JWTs may omit accountType; guest already denied above.
  return true;
}

async function practiceBadgeSchemaReady(pool: pg.Pool): Promise<boolean> {
  const result = await pool.query<{ ready: boolean }>(
    `SELECT
       to_regclass('public.player_practice_completion') IS NOT NULL
       AND to_regclass('public.player_badge_award') IS NOT NULL AS ready`,
  );
  return result.rows[0]?.ready === true;
}

/**
 * PZD-56: sync practice completion evidence only.
 * Server derives Loyalty / Practice Master / Unstoppable.
 * Never accepts client award keys. Not cryptographically trustworthy.
 * Tournament Guru is evaluated on authoritative tournament completion, not here.
 * Milestone counts come from the committed transaction result — never racing before/after queries.
 */
async function syncPracticeBadgeEvidence(
  pool: pg.Pool,
  playerId: string,
  payload: unknown,
): Promise<{
  ok: true;
  insertedCompletions: number;
  awardsGranted: number;
  duplicatesPrevented: number;
  completionDuplicates: number;
  lifetimeCompletionCount: number;
  practiceMasterEarnedCount: number;
  practiceMasterNewlyGranted: number;
}> {
  if (!(await practiceBadgeSchemaReady(pool))) {
    throw new Error('SCHEMA_NOT_READY');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('MALFORMED_REQUEST');
  }
  const body = payload as Record<string, unknown>;
  // Reject legacy / unsafe award-key payloads explicitly.
  if ('evidence' in body || 'weekMondayUtc' in body || 'awards' in body) {
    throw new Error('MALFORMED_REQUEST');
  }
  if (!('completions' in body)) {
    throw new Error('MALFORMED_REQUEST');
  }
  const result = await recordPracticeCompletionsAndEvaluate(
    pool,
    playerId,
    body.completions,
  );
  return {
    ok: true,
    insertedCompletions: result.insertedCompletions,
    awardsGranted: result.awardsGranted,
    duplicatesPrevented: result.duplicatesPrevented,
    completionDuplicates: result.completionDuplicates,
    lifetimeCompletionCount: result.lifetimeCompletionCount,
    practiceMasterEarnedCount: result.practiceMasterEarnedCount,
    practiceMasterNewlyGranted: result.practiceMasterNewlyGranted,
  };
}

async function sendPlayerBadges(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  url: URL,
): Promise<void> {
  const limitRaw = url.searchParams.get('grantLimit');
  let grantLimit: number | undefined;
  if (limitRaw !== null && limitRaw !== '') {
    if (!/^[1-9][0-9]{0,3}$/.test(limitRaw)) {
      send(res, 400, { error: 'MALFORMED_REQUEST' });
      return;
    }
    grantLimit = Number(limitRaw);
  }
  const payload = await loadPlayerBadgeCollection(deps.pool, playerId, {
    grantLimit,
  });
  send(res, 200, payload);
}

/** PZD-53: coherent account-scoped personal-record snapshot (no session required). */
async function sendPersonalRecords(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
): Promise<void> {
  const payload = await loadPersonalRecordsSnapshot(deps.pool, playerId);
  send(res, 200, {
    records: payload.records,
    schemaReady: payload.schemaReady,
  });
}

async function sendOwnedResults(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  seriesId: string,
): Promise<void> {
  const claim = await deps.claims.getClaimForPlayer(playerId, seriesId);
  if (!claim) {
    send(res, 404, { error: 'SERIES_NOT_OWNED' });
    return;
  }
  if (!deps.provenanceKey) {
    send(res, 404, { error: 'NOT_FOUND' });
    return;
  }
  const provenanceKey = deps.provenanceKey;
  if(certificateAuthority(deps) && claim.status!=='COMPLETED'){
    const verificationState=await readOwnedVerificationStatusCandidate(deps.pool,seriesId,playerId);
    if(verificationState){
      // HTTP 202 is durable admission, not a verified result. Delayed and
      // rejected states deliberately remain non-successful.
      send(res,verificationState==='pending'?202:409,{seriesId,verificationState});
      return;
    }
  }
  const authority = certificateAuthority(deps);
  const certified = authority
    ? await timeAsync('results_authorization', () => authority.readOne(deps.pool,seriesId))
    : null;
  const eligibility = authority
    ? certified?.result ?? {authorized:false as const,reason:'F2B_PROVENANCE_SEAL_UNVERIFIED' as const}
    : await timeAsync('results_authorization', () => evaluateLeaderboardReadEligibility(deps.pool, seriesId, {
      provenanceKey,
    }));
  if (!eligibility.authorized) {
    send(res, 409, { error: eligibility.reason });
    return;
  }
  if (eligibility.playerId !== playerId) {
    send(res, 404, { error: 'SERIES_NOT_OWNED' });
    return;
  }
  // Candidate already authenticated completion and all six scores in one
  // statement. Legacy read path deliberately remains unchanged.
  const games = certified ? certified.subgameScores.map(game=>({
    ordinal:game.ordinal,label:ORDINAL_LABEL[game.ordinal]??String(game.ordinal),score:game.score,
  })) : (await timeAsync('results_score_read', () => deps.pool.query(
    `SELECT subgame_ordinal, score
     FROM tournament_verified_subgame_score
     WHERE series_id = $1
     ORDER BY subgame_ordinal`,
    [seriesId],
  ))).rows.map(row=>({
    ordinal:Number(row.subgame_ordinal),
    label:ORDINAL_LABEL[Number(row.subgame_ordinal)]??String(row.subgame_ordinal),
    score:Number(row.score),
  }));
  let progressionAward: Awaited<ReturnType<typeof progressionAwardWireForOfficialSeries>>;
  try {
    progressionAward = await timeAsync('results_progression_read', () => progressionAwardWireForOfficialSeries(
      deps.pool,
      playerId,
      seriesId,
    ));
  } catch {
    progressionAward = undefined;
  }
  send(res, 200, {
    seriesId,
    originalUtcDate: eligibility.originalUtcDate,
    easy: eligibility.easy,
    medium: eligibility.medium,
    hard: eligibility.hard,
    all: eligibility.all,
    onTimeAwarded: eligibility.onTimeAwarded,
    games,
    ...(progressionAward === undefined ? {} : { progressionAward }),
  });
}

async function sendVisibleWeeks(res: ServerResponse, deps: TournamentHttpDeps): Promise<void> {
  if (!deps.rankings) {
    send(res, 404, { error: 'NOT_FOUND' });
    return;
  }
  const now = await deps.pool.query(
    `SELECT floor(extract(epoch from clock_timestamp()) * 1000)::bigint AS ms`,
  );
  const nowMs = Number(now.rows[0]?.ms);
  send(res, 200, { weeks: visibleWeekStarts(nowMs), serverNowMs: nowMs });
}

async function sendLeagueStandings(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
): Promise<void> {
  try {
    const payload = await readLeagueStandings(deps.pool, playerId);
    const rows = Array.isArray(payload.rows) ? payload.rows as Array<Record<string, unknown>> : [];
    const enriched = await enrichLeaderboardRows(
      deps.pool,
      playerId,
      rows.map((row) => ({
        playerId: String(row.playerId),
        score: Number(row.score),
        rank: Number(row.rank),
        displayPosition: Number(row.displayPosition),
        onTimeAwarded: false,
        self: row.self === true,
      })),
      true,
      true, // one fresh viewer-specific identity/visibility/progression snapshot
    );
    payload.rows = enriched.map((row, index) => ({
      ...row,
      zone: rows[index]?.zone,
    }));
    const enrichedSelf = (payload.rows as Array<Record<string, unknown>>).find(
      (row) => row.self === true,
    );
    if (enrichedSelf) {
      payload.self = enrichedSelf;
    } else if (payload.self && typeof payload.self === 'object') {
      const self = { ...(payload.self as Record<string, unknown>) };
      delete self.playerId;
      payload.self = self;
    }
    send(res, 200, payload);
  } catch (error) {
    if (error instanceof LeagueReadError) {
      const status = error.code === 'SCHEMA_NOT_READY' ? 404 : 409;
      send(res, status, { error: error.code });
      return;
    }
    throw error;
  }
}

async function sendLeagueSummit(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  url: URL,
): Promise<void> {
  if (summitQueryRejected(url)) {
    send(res, 400, { error: 'MALFORMED_REQUEST' });
    return;
  }
  try {
    const payload = await readLeagueSummit(
      deps.pool,
      playerId,
      url.searchParams.get('cursor'),
    );
    const rows = Array.isArray(payload.rows) ? payload.rows as Array<Record<string, unknown>> : [];
    const leagueByPlayer = new Map(
      rows.map((row) => [String(row.playerId), {
        leagueId: String(row.leagueId),
        division: Number(row.division),
      }]),
    );
    const enriched = await enrichLeaderboardRows(
      deps.pool,
      playerId,
      rows.map((row) => ({
        playerId: String(row.playerId),
        score: Number(row.score),
        rank: Number(row.rank),
        displayPosition: Number(row.displayPosition),
        onTimeAwarded: false,
        self: row.self === true,
      })),
      true,
      true, // one fresh viewer-specific identity/visibility/progression snapshot
    );
    payload.rows = enriched.map((row, index) => {
      const source = rows[index]!;
      const league = leagueByPlayer.get(String(source.playerId));
      return {
        ...row,
        leagueId: league?.leagueId,
        division: league?.division,
      };
    });
    send(res, 200, payload);
  } catch (error) {
    if (error instanceof LeagueReadError) {
      const status = error.code === 'SCHEMA_NOT_READY'
        ? 404
        : error.code === 'MALFORMED_REQUEST'
          ? 400
          : 409;
      send(res, status, { error: error.code });
      return;
    }
    throw error;
  }
}

async function sendLeagueToday(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  url: URL,
): Promise<void> {
  const date = url.searchParams.get('date');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    send(res, 400, { error: 'MALFORMED_REQUEST' });
    return;
  }
  try {
    const payload = await readLeagueToday(deps.pool, playerId, date);
    const rows = Array.isArray(payload.rows) ? payload.rows as Array<Record<string, unknown>> : [];
    payload.rows = await enrichLeaderboardRows(
      deps.pool,
      playerId,
      rows.map((row) => ({
        playerId: String(row.playerId),
        score: Number(row.score),
        rank: Number(row.displayPosition),
        displayPosition: Number(row.displayPosition),
        onTimeAwarded: row.onTimeAwarded === true,
        self: row.self === true,
      })),
      true,
    );
    send(res, 200, payload);
  } catch (error) {
    if (error instanceof LeagueReadError) {
      const status = error.code === 'SCHEMA_NOT_READY' ? 404 : 409;
      send(res, status, { error: error.code });
      return;
    }
    throw error;
  }
}

async function sendLeaderboard(
  res: ServerResponse,
  deps: TournamentHttpDeps,
  playerId: string,
  board: 'daily' | 'weekly',
  url: URL,
  includeIdentity: boolean,
): Promise<void> {
  if (!deps.rankings) {
    send(res, 404, { error: 'NOT_FOUND' });
    return;
  }
  const category = parseCategory(url.searchParams.get('category'));
  const pageSize = parsePageSize(url.searchParams.get('pageSize'));
  if (!category || pageSize === null) {
    send(res, 400, { error: 'MALFORMED_REQUEST' });
    return;
  }
  const cursor = url.searchParams.get('cursor') ?? undefined;
  const period = board === 'daily'
    ? url.searchParams.get('date')
    : url.searchParams.get('weekStart');
  if (!period || !/^\d{4}-\d{2}-\d{2}$/.test(period)) {
    send(res, 400, { error: 'MALFORMED_REQUEST' });
    return;
  }
  const rankings = deps.rankings;
  const result = await timeAsync('ranking_read', () => board === 'daily'
    ? rankings.readDaily({ date: period, category, pageSize, cursor })
    : rankings.readWeekly({ weekStart: period, category, pageSize, cursor }));
  if (!result.ok) {
    send(res, result.reason === 'SNAPSHOT_CHANGED' ? 409 : 400, { error: result.reason });
    return;
  }
  const self = result.rows.find((row) => row.playerId === playerId) ?? null;
  const plainRows = result.rows.map((row) => ({
    playerId: row.playerId,
    score: row.score,
    rank: row.rank,
    displayPosition: row.displayPosition,
    onTimeAwarded: row.onTimeAwarded,
    self: row.playerId === playerId,
  }));
  const rows = await timeAsync('ranking_enrichment', () => enrichLeaderboardRows(deps.pool, playerId, plainRows, includeIdentity));
  send(res, 200, {
    board: result.board,
    period: result.period,
    category: result.category,
    state: result.state,
    revision: result.revision,
    settlementId: result.settlementId,
    pageSize: result.pageSize,
    cursor: result.cursor,
    nextCursor: result.nextCursor,
    self: self
      ? { score: self.score, rank: self.rank, onTimeAwarded: self.onTimeAwarded }
      : null,
    rows,
  });
}

async function handleSession(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  deps: TournamentHttpDeps,
): Promise<void> {
  if (!['POST', 'GET', 'DELETE', 'PATCH'].includes(method)) {
    send(res, 404, { error: 'NOT_FOUND' });
    return;
  }
  if (method === 'POST') {
    const length = req.headers['content-length'];
    if (
      req.headers['transfer-encoding'] !== undefined ||
      (length !== undefined && length !== '0')
    ) {
      send(res, 400, { error: 'MALFORMED_REQUEST' });
      return;
    }
  } else {
    const length = req.headers['content-length'];
    if (
      req.headers['transfer-encoding'] !== undefined ||
      (length !== undefined && length !== '0')
    ) {
      send(res, 400, { error: 'MALFORMED_REQUEST' });
      return;
    }
  }
  const identity = deps.verifier.verifyAuthorizationHeader(
    req.headers.authorization,
  );
  if (method === 'POST') {
    const session = await deps.sessions.openAfterVerifiedJwt(identity);
    send(res, 201, {
      // Caller-owned internal player id only — never another player's id.
      playerId: session.playerId,
      sessionSecret: session.sessionSecret,
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      expiresAtMs: session.expiresAtMs,
    });
    return;
  }
  const secret = req.headers['x-pzd-session-secret'];
  if (typeof secret !== 'string') {
    send(res, 401, { error: 'UNAUTHENTICATED' });
    return;
  }
  const verified = await deps.sessions.authenticateVerifiedSession(
    identity,
    secret,
  );
  if (!verified) {
    send(res, 401, { error: 'UNAUTHENTICATED' });
    return;
  }
  if (method === 'DELETE') {
    await deps.sessions.revokeSession(identity, secret);
    send(res, 204, null);
    return;
  }
  if (method === 'PATCH') {
    // No new writer binding or device handoff: only the same active session
    // is extended, subject to the existing verified JWT expiration ceiling.
    const renewed = await deps.sessions.renewActiveSession(identity, secret);
    if (!renewed) {
      send(res, 401, { error: 'UNAUTHENTICATED' });
      return;
    }
    send(res, 200, {
      playerId: renewed.playerId,
      sessionId: renewed.sessionId,
      deviceId: renewed.deviceId,
      expiresAtMs: renewed.expiresAtMs,
    });
    return;
  }
  send(res, 200, {
    playerId: verified.playerId,
    sessionId: verified.sessionId,
    deviceId: verified.deviceId,
    expiresAtMs: verified.expiresAtMs,
  });
}

/** Backward-compatible alias for earlier internal session path tests. */
export { createInternalSessionHttpHandler } from './internal-session-http.mts';

