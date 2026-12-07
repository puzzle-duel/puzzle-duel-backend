/**
 * Canonical series UUID for PZD-63 award source identity.
 * Equivalent spellings (case) collapse to one lowercase dashed form before
 * source lock and ledger insert.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Returns canonical lowercase UUID or null when invalid. */
export function canonicalizeSeriesUuid(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!UUID_RE.test(trimmed)) return null;
  return trimmed;
}

export function assertCanonicalSeriesUuid(raw: string): string {
  const id = canonicalizeSeriesUuid(raw);
  if (!id) throw new Error('PROGRESSION_AWARD_INVALID_SOURCE_ID');
  return id;
}
