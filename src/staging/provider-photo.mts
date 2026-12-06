/**
 * PZD-61 provider profile photo — Google OIDC `picture` claim only.
 * Never downloads, proxies, or stores image bytes. Failures must never
 * break authentication, refresh, linking, or session recovery.
 */
import type pg from 'pg';

/** Exact hosts allowed for verified Google picture URLs. */
export const GOOGLE_PICTURE_HOSTS = new Set([
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
]);

export const PROVIDER_PHOTO_URL_MAX = 2048;
/** Soft-sync must never starve the auth pool. */
export const PROVIDER_PHOTO_SYNC_TIMEOUT_MS = 1_500;

/**
 * Validate an optional Google OIDC picture claim.
 * Returns a bounded https URL or null. Never throws.
 */
export function validateGooglePictureUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PROVIDER_PHOTO_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!GOOGLE_PICTURE_HOSTS.has(host)) return null;
  // Reject redirects / open-proxy shapes: no userinfo, no credentials in query.
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (
      lower.includes('token') ||
      lower.includes('access') ||
      lower.includes('secret') ||
      lower.includes('password') ||
      lower.includes('auth') ||
      lower.includes('redirect') ||
      lower.includes('continue') ||
      lower.includes('url')
    ) {
      return null;
    }
  }
  // Normalize: drop hash; keep pathname + safe search as issued by Google.
  url.hash = '';
  const normalized = url.toString();
  if (normalized.length > PROVIDER_PHOTO_URL_MAX) return null;
  return normalized;
}

async function withSoftSyncTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          // Mark abandoned synchronously before the race settles so a late
          // pool.connect() cannot start a mutation after timeout.
          onTimeout?.();
          reject(new Error('PROVIDER_PHOTO_SYNC_TIMEOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

let providerPhotoColumnReady: boolean | null = null;

/** Test hook — reset the column-presence probe. */
export function resetProviderPhotoColumnProbe(): void {
  providerPhotoColumnReady = null;
}

export async function providerPhotoColumnPresent(
  pool: pg.Pool | pg.PoolClient,
): Promise<boolean> {
  if (providerPhotoColumnReady !== null) return providerPhotoColumnReady;
  try {
    const result = await pool.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'player_public_profile'
           AND column_name = 'provider_photo_url'
       ) AS ok`,
    );
    providerPhotoColumnReady = result.rows[0]?.ok === true;
  } catch {
    providerPhotoColumnReady = false;
  }
  return providerPhotoColumnReady;
}

/**
 * Persist or clear Google picture metadata for a player.
 * Apple auth must not call this — callers only invoke after Google assertion
 * so a linked Google photo is never cleared by Apple login.
 * Never throws to the caller. Timed-out work destroys any held client and
 * abandons late pool.connect() completions so they cannot mutate or leak.
 */
export async function softSyncGoogleProviderPhoto(
  pool: pg.Pool,
  playerId: string,
  pictureClaim: unknown,
  ensureProfile?: (pool: pg.Pool, playerId: string) => Promise<void>,
  timeoutMs: number = PROVIDER_PHOTO_SYNC_TIMEOUT_MS,
): Promise<'updated' | 'unchanged' | 'skipped' | 'failed'> {
  let client: pg.PoolClient | undefined;
  let abandoned = false;
  let released = false;
  const release = (destroy: boolean) => {
    if (!client || released) return;
    released = true;
    try {
      client.release(destroy);
    } catch {
      // ignore double-release / destroy races after timeout
    }
  };
  const destroyLate = (acquired: pg.PoolClient) => {
    try {
      acquired.release(true);
    } catch {
      // ignore
    }
  };

  try {
    return await withSoftSyncTimeout(
      (async () => {
        if (!/^[0-9a-f-]{36}$/i.test(playerId)) return 'skipped' as const;
        if (!(await providerPhotoColumnPresent(pool))) return 'skipped' as const;
        const nextUrl = validateGooglePictureUrl(pictureClaim);
        if (ensureProfile) {
          try {
            await ensureProfile(pool, playerId);
          } catch {
            return 'failed' as const;
          }
        }
        // Checkout may complete after the outer timeout. Never mutate then.
        const acquired = await pool.connect();
        if (abandoned) {
          destroyLate(acquired);
          return 'failed' as const;
        }
        client = acquired;
        if (abandoned) {
          release(true);
          return 'failed' as const;
        }
        try {
          await client.query('BEGIN');
          if (abandoned) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // ignore
            }
            return 'failed' as const;
          }
          const locked = await client.query<{
            provider_photo_url: string | null;
            profile_revision: number;
          }>(
            `SELECT provider_photo_url, profile_revision
             FROM player_public_profile
             WHERE player_id = $1
             FOR UPDATE`,
            [playerId],
          );
          if (abandoned) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // ignore
            }
            return 'failed' as const;
          }
          if (locked.rowCount !== 1) {
            await client.query('ROLLBACK');
            return 'skipped' as const;
          }
          const current = locked.rows[0]!.provider_photo_url;
          if (current === nextUrl) {
            await client.query('ROLLBACK');
            return 'unchanged' as const;
          }
          await client.query(
            `UPDATE player_public_profile
             SET provider_photo_url = $2,
                 profile_revision = profile_revision + 1,
                 updated_at = clock_timestamp()
             WHERE player_id = $1`,
            [playerId, nextUrl],
          );
          if (abandoned) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // ignore
            }
            return 'failed' as const;
          }
          await client.query('COMMIT');
          return 'updated' as const;
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch {
            // ignore rollback failure during fail-soft path
          }
          void error;
          return 'failed' as const;
        }
      })(),
      timeoutMs,
      () => {
        abandoned = true;
      },
    );
  } catch {
    abandoned = true;
    return 'failed';
  } finally {
    release(abandoned);
  }
}
