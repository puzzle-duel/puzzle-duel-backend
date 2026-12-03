/**
 * PZD-61 nickname policy.
 * Length, cooldown and reserved list are the Jira proposal and remain
 * provisional until the owner confirms them. They are not a silent approval.
 */

export const NICKNAME_MIN = 3;
export const NICKNAME_MAX = 20;
export const NICKNAME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const NICKNAME_POLICY_PROVISIONAL = true;

const RESERVED = new Set([
  'admin',
  'administrator',
  'puzzle',
  'puzzleduel',
  'puzzle duel',
  'support',
  'moderator',
  'moderation',
  'system',
  'official',
  'guest',
  'anonymous',
  'null',
  'undefined',
  'player',
]);

export type NicknameDecision =
  | { ok: true; display: string; key: string }
  | { ok: false; code: 'NICKNAME_INVALID' | 'NICKNAME_RESERVED' };

export function codePointLength(value: string): number {
  return [...value].length;
}

/** NFKC + Turkish casefold. İ/i and I/ı fold as pairs. */
export function nicknameKey(display: string): string {
  const nfkc = display.normalize('NFKC');
  return nfkc
    .replaceAll('İ', 'i')
    .replaceAll('I', 'ı')
    .toLocaleLowerCase('tr-TR')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function validateNickname(raw: unknown): NicknameDecision {
  if (typeof raw !== 'string') return { ok: false, code: 'NICKNAME_INVALID' };
  const display = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const length = codePointLength(display);
  if (length < NICKNAME_MIN || length > NICKNAME_MAX) {
    return { ok: false, code: 'NICKNAME_INVALID' };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(display)) return { ok: false, code: 'NICKNAME_INVALID' };
  if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._-]*[\p{L}\p{M}\p{N}]$/u.test(display)) {
    return { ok: false, code: 'NICKNAME_INVALID' };
  }
  const key = nicknameKey(display);
  if (key.length < NICKNAME_MIN || RESERVED.has(key)) {
    return { ok: false, code: 'NICKNAME_RESERVED' };
  }
  return { ok: true, display, key };
}

export function cooldownUntil(
  changeCount: number,
  changedAtMs: number | null,
  nowMs: number,
): number | null {
  if (changeCount < 1 || changedAtMs === null) return null;
  const until = changedAtMs + NICKNAME_COOLDOWN_MS;
  return nowMs >= until ? null : until;
}
