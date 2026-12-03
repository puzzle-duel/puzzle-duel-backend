/**
 * Stable public ids are UUID v5 over the internal player id.
 * Leaderboard reads never call this to insert a row.
 */
import { createHash } from 'node:crypto';

const PUBLIC_ID_NAMESPACE = Buffer.from('7d9c1a2e61b44f0a9c3e0b5d8a1f6c27', 'hex');

type Queryable = {
  query: (sql: string, params?: readonly unknown[]) => Promise<unknown>;
};

export function stablePublicId(playerId: string): string {
  const hash = createHash('sha1')
    .update(PUBLIC_ID_NAMESPACE)
    .update(playerId, 'utf8')
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 18 hex characters keep the nickname inside 20 characters and apart from a 6-hex collision. */
export function systemNickname(publicId: string, shift = 0): { display: string; key: string } {
  const compact = publicId.replaceAll('-', '');
  const suffix = shift === 0 ? compact.slice(0, 18) : compact.slice(14);
  const display = `P-${suffix}`;
  return { display, key: display.toLocaleLowerCase('tr-TR') };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: string }).code === '23505';
}

/**
 * Insert the stable identity. A nickname_key collision retries once with the
 * other 18-hex window. Existing player rows are left unchanged.
 */
export async function insertPublicIdentity(
  db: Queryable,
  playerId: string,
  avatarKey = 'avatar_01',
): Promise<void> {
  const publicId = stablePublicId(playerId);
  for (const shift of [0, 1]) {
    const nick = systemNickname(publicId, shift);
    try {
      await db.query(
        `INSERT INTO player_public_profile (
           player_id, public_id, nickname, nickname_key, avatar_kind, avatar_key
         ) VALUES ($1, $2, $3, $4, 'bundled', $5)
         ON CONFLICT (player_id) DO NOTHING`,
        [playerId, publicId, nick.display, nick.key, avatarKey],
      );
      return;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new Error('PUBLIC_IDENTITY_CONFLICT');
}
