/**
 * Combo bonus-move grants for core-001.v4.
 * The grant is the completed wave-count tier, not the cumulative 1+2+3 sum.
 */

export function requestedBonusForWaves(waveCount: number): number {
  if (waveCount >= 5) return 3;
  if (waveCount === 4) return 2;
  if (waveCount === 3) return 1;
  return 0;
}

export function grantBonus(args: {
  waveCount: number;
  bonusCap: number;
  bonusGranted: number;
}): number {
  const requested = requestedBonusForWaves(args.waveCount);
  const remaining = args.bonusCap - args.bonusGranted;
  if (remaining <= 0) return 0;
  return requested < remaining ? requested : remaining;
}
