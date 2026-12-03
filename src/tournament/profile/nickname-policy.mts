/**
 * PZD-61 nickname policy.
 * Owner-approved 2026-12-03: 3–20 characters, unique, first custom
 * change free, later changes once every 7 days.
 */

export const NICKNAME_MIN = 3;
export const NICKNAME_MAX = 20;
export const NICKNAME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const NICKNAME_POLICY_PROVISIONAL = false;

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

/** Letters that stay distinct in Unicode but render as Latin. Digits stay in the stored key. */
const LETTER_CONFUSABLES: Record<string, string> = {
  '\u0430': 'a',
  '\u0435': 'e',
  '\u043e': 'o',
  '\u0440': 'p',
  '\u0441': 'c',
  '\u0443': 'y',
  '\u0445': 'x',
  '\u0456': 'i',
  '\u03b1': 'a',
  '\u03bf': 'o',
};

const RESERVED_SKELETONS = new Set([...RESERVED].map((value) => reservedSkeleton(value)));

export type NicknameDecision =
  | { ok: true; display: string; key: string }
  | { ok: false; code: 'NICKNAME_INVALID' | 'NICKNAME_RESERVED' };

export function codePointLength(value: string): number {
  return [...value].length;
}

/** NFKC + Turkish casefold + Latin confusables. İ/i and I/ı fold as pairs. */
export function nicknameKey(display: string): string {
  const folded = display.normalize('NFKC')
    .replaceAll('İ', 'i')
    .replaceAll('I', 'ı')
    .toLocaleLowerCase('tr-TR')
    .replace(/\s+/gu, ' ')
    .trim();
  let key = '';
  for (const char of folded) key += LETTER_CONFUSABLES[char] ?? char;
  return key;
}

/**
 * Reserved words also fold ASCII I to i. Turkish nickname keys still keep I/ı.
 * ADMIN must not survive as admın.
 */
export function latinReservedKey(display: string): string {
  const folded = display.normalize('NFKC')
    .replaceAll('İ', 'i')
    .replaceAll('I', 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/\s+/gu, ' ')
    .trim();
  let key = '';
  for (const char of folded) key += LETTER_CONFUSABLES[char] ?? char;
  return key;
}

const GENERATED_NICKNAME = /^p-[0-9a-f]{6,18}$/;

export function isGeneratedNickname(key: string): boolean {
  return GENERATED_NICKNAME.test(key);
}

/** Separators and digit lookalikes count only for the reserved-name check. */
export function reservedSkeleton(value: string): string {
  const digits: Record<string, string> = {
    '0': 'o',
    '1': 'i',
    '3': 'e',
    '4': 'a',
    '5': 's',
    '7': 't',
  };
  let skeleton = '';
  for (const char of value) {
    if (char === ' ' || char === '.' || char === '_' || char === '-') continue;
    skeleton += digits[char] ?? char;
  }
  return skeleton;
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
  const latin = latinReservedKey(display);
  if (
    key.length < NICKNAME_MIN
    || RESERVED_SKELETONS.has(reservedSkeleton(key))
    || RESERVED_SKELETONS.has(reservedSkeleton(latin))
    || isGeneratedNickname(key)
    || isGeneratedNickname(latin)
  ) {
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
