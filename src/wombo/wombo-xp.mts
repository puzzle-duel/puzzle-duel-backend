/** Called exclusively with the authoritative replay score at reward commit.
 * Half-up rounding avoids score + 5000 overflowing JSON's integer range. */
export function womboXpForVerifiedScore(score:number):number {
  if (!Number.isSafeInteger(score) || score<0 || Object.is(score,-0)) throw new Error('WOMBO_SCORE_INVALID');
  return Math.floor(score/10_000)+(score%10_000>=5_000?1:0);
}
