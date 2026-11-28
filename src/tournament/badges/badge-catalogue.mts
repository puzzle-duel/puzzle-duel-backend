/**
 * PZD-56 badge catalogue + prestige thresholds (server-side).
 * Localized display names live on the client; IDs are wire contracts.
 */

export const BADGE_IDS = [
  'loyalty',
  'on_time',
  'practice_master',
  'tournament_guru',
  'champion',
  'rising_star',
  'unstoppable',
] as const;

export type BadgeId = (typeof BADGE_IDS)[number];

export const PRESTIGE_IDS = [
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
  'mythic',
] as const;

export type PrestigeId = (typeof PRESTIGE_IDS)[number];

export interface BadgeThresholds {
  readonly bronze: number;
  readonly silver: number;
  readonly gold: number;
  readonly platinum: number;
  readonly diamond: number;
  readonly mythic: number;
}

export const DEFAULT_BADGE_THRESHOLDS: Readonly<Record<BadgeId, BadgeThresholds>> = {
  loyalty: { bronze: 1, silver: 10, gold: 50, platinum: 100, diamond: 250, mythic: 1000 },
  on_time: { bronze: 1, silver: 10, gold: 50, platinum: 100, diamond: 250, mythic: 1000 },
  practice_master: { bronze: 1, silver: 10, gold: 50, platinum: 100, diamond: 250, mythic: 1000 },
  tournament_guru: { bronze: 1, silver: 4, gold: 12, platinum: 26, diamond: 52, mythic: 104 },
  champion: { bronze: 1, silver: 3, gold: 10, platinum: 25, diamond: 50, mythic: 100 },
  rising_star: { bronze: 1, silver: 3, gold: 5, platinum: 10, diamond: 20, mythic: 50 },
  unstoppable: { bronze: 1, silver: 4, gold: 12, platinum: 26, diamond: 52, mythic: 104 },
};

export const GUEST_ELIGIBLE_BADGES: ReadonlySet<BadgeId> = new Set([
  'loyalty',
  'practice_master',
  'unstoppable',
]);

export function isBadgeId(value: string): value is BadgeId {
  return (BADGE_IDS as readonly string[]).includes(value);
}

export function validateThresholds(t: BadgeThresholds): boolean {
  return (
    Number.isSafeInteger(t.bronze) &&
    t.bronze > 0 &&
    t.silver > t.bronze &&
    t.gold > t.silver &&
    t.platinum > t.gold &&
    t.diamond > t.platinum &&
    t.mythic > t.diamond
  );
}

export function resolvePrestige(
  thresholds: BadgeThresholds,
  earnedCount: number,
): {
  prestige: PrestigeId | null;
  nextPrestige: PrestigeId | null;
  nextThreshold: number | null;
  remainingToNext: number;
  visualProgress: number;
  isLocked: boolean;
  isMaxPrestige: boolean;
} {
  const count = earnedCount < 0 ? 0 : earnedCount;
  if (count <= 0) {
    return {
      prestige: null,
      nextPrestige: 'bronze',
      nextThreshold: thresholds.bronze,
      remainingToNext: thresholds.bronze,
      visualProgress: 0,
      isLocked: true,
      isMaxPrestige: false,
    };
  }

  let current: PrestigeId | null = null;
  for (const id of PRESTIGE_IDS) {
    if (count >= thresholds[id]) current = id;
  }
  if (current === null) {
    return {
      prestige: null,
      nextPrestige: 'bronze',
      nextThreshold: thresholds.bronze,
      remainingToNext: Math.max(0, thresholds.bronze - count),
      visualProgress: Math.min(1, count / thresholds.bronze),
      isLocked: true,
      isMaxPrestige: false,
    };
  }
  if (current === 'mythic') {
    return {
      prestige: 'mythic',
      nextPrestige: null,
      nextThreshold: null,
      remainingToNext: 0,
      visualProgress: 1,
      isLocked: false,
      isMaxPrestige: true,
    };
  }
  const idx = PRESTIGE_IDS.indexOf(current);
  const next = PRESTIGE_IDS[idx + 1]!;
  const currentThreshold = thresholds[current];
  const nextThreshold = thresholds[next];
  const span = nextThreshold - currentThreshold;
  const into = count - currentThreshold;
  return {
    prestige: current,
    nextPrestige: next,
    nextThreshold,
    remainingToNext: Math.max(0, nextThreshold - count),
    visualProgress: span <= 0 ? 1 : Math.min(1, Math.max(0, into / span)),
    isLocked: false,
    isMaxPrestige: false,
  };
}

export function practiceMasterOccurrences(completedGames: number): number {
  if (completedGames < 0) return 0;
  return Math.floor(completedGames / 10);
}

export function unstoppableOccurrencesFromStreakDays(days: number): number {
  if (days < 0) return 0;
  return Math.floor(days / 7);
}
