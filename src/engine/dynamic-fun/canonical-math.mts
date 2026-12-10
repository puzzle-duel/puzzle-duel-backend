/**
 * dfd-math.v1 — canonical floating-point semantics for the ranked Dynamic Fun
 * Director. fdlibm 5.3 `exp`/`log` (the Java StrictMath definition) using
 * IEEE-754 basic operations and bit manipulation only. Host `Math.exp` /
 * `Math.log` are never used for ranked selection.
 */
export const DFD_CANONICAL_MATH_V1 = 'dfd-math.v1' as const;

const scratch = new DataView(new ArrayBuffer(8));

export function fromBits(bits: bigint): number {
  scratch.setBigUint64(0, bits);
  return scratch.getFloat64(0);
}

export function toBits(x: number): bigint {
  scratch.setFloat64(0, x);
  return scratch.getBigUint64(0);
}

function hiWord(x: number): number {
  scratch.setFloat64(0, x);
  return scratch.getUint32(0);
}

function loWord(x: number): number {
  scratch.setFloat64(0, x);
  return scratch.getUint32(4);
}

function withHiWord(x: number, hi: number): number {
  scratch.setFloat64(0, x);
  scratch.setUint32(0, hi >>> 0);
  return scratch.getFloat64(0);
}

/** `0.72^age`, age 0..7. */
const FATIGUE_WEIGHT_BITS: readonly bigint[] = [
  0x3ff0000000000000n,
  0x3fe70a3d70a3d70an,
  0x3fe096bb98c7e282n,
  0x3fd7e34b945308bbn,
  0x3fd133033797f1cen,
  0x3fc8c4568d7ea3e1n,
  0x3fc1d50b1e32388dn,
  0x3fb9ada99c1f5bacn,
];
const FATIGUE_WEIGHTS: readonly number[] = FATIGUE_WEIGHT_BITS.map(fromBits);

/** round(1000 · ln(1+k) / ln 6), k = 0..5. */
const COMBO_UTILITY_MILLI: readonly number[] = [0, 387, 613, 774, 898, 1000];

/** ln 2 = 0x3FE62E42FEFA39EF (identical to Dart `math.ln2`). */
export const DFD_LN2 = fromBits(0x3fe62e42fefa39efn);

export function fatigueWeight(age: number): number {
  const w = FATIGUE_WEIGHTS[age];
  if (w === undefined) throw new RangeError('fatigue age');
  return w;
}

export function comboUtilityMilli(k: number): number {
  const v = COMBO_UTILITY_MILLI[k];
  if (v === undefined) throw new RangeError('combo utility k');
  return v;
}

/** Dart `double.round()` (ties away from zero) for finite values. */
export function dartRound(x: number): number {
  if (!Number.isFinite(x)) throw new RangeError('round of non-finite');
  if (x < 0) return -dartRound(-x);
  const f = Math.floor(x);
  return x - f >= 0.5 ? f + 1 : f;
}

/** Dart `~/` on integers (truncating division). */
export function idiv(a: number, b: number): number {
  return (a - (a % b)) / b;
}

const EXP_HUGE = fromBits(0x7e37e43c8800759cn);
const EXP_TWOM1000 = fromBits(0x0170000000000000n);
const EXP_O_THRESHOLD = fromBits(0x40862e42fefa39efn);
const EXP_U_THRESHOLD = fromBits(0xc0874910d52d3051n);
const LN2_HI = fromBits(0x3fe62e42fee00000n);
const LN2_LO = fromBits(0x3dea39ef35793c76n);
const INV_LN2 = fromBits(0x3ff71547652b82fen);
const P1 = fromBits(0x3fc555555555553en);
const P2 = fromBits(0xbf66c16c16bebd93n);
const P3 = fromBits(0x3f11566aaf25de2cn);
const P4 = fromBits(0xbebbbd41c5d26bf1n);
const P5 = fromBits(0x3e66376972bea4d0n);

/** fdlibm 5.3 `__ieee754_exp`. */
export function fdlibmExp(input: number): number {
  let x = input;
  let hx = hiWord(x);
  const xsb = (hx >>> 31) & 1;
  hx = hx & 0x7fffffff;

  if (hx >= 0x40862e42) {
    if (hx >= 0x7ff00000) {
      if (((hx & 0xfffff) | loWord(x)) !== 0) return x + x;
      return xsb === 0 ? x : 0.0;
    }
    if (x > EXP_O_THRESHOLD) return EXP_HUGE * EXP_HUGE;
    if (x < EXP_U_THRESHOLD) return EXP_TWOM1000 * EXP_TWOM1000;
  }

  let hi = 0.0;
  let lo = 0.0;
  let k = 0;
  if (hx > 0x3fd62e42) {
    if (hx < 0x3ff0a2b2) {
      hi = xsb === 0 ? x - LN2_HI : x + LN2_HI;
      lo = xsb === 0 ? LN2_LO : -LN2_LO;
      k = 1 - xsb - xsb;
    } else {
      k = Math.trunc(INV_LN2 * x + (xsb === 0 ? 0.5 : -0.5));
      const t = k;
      hi = x - t * LN2_HI;
      lo = t * LN2_LO;
    }
    x = hi - lo;
  } else if (hx < 0x3e300000) {
    if (EXP_HUGE + x > 1.0) return 1.0 + x;
  } else {
    k = 0;
  }

  const t = x * x;
  const c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return 1.0 - ((x * c) / (c - 2.0) - x);
  const y = 1.0 - ((lo - (x * c) / (2.0 - c)) - hi);
  if (k >= -1021) {
    return withHiWord(y, (hiWord(y) + k * 0x100000) >>> 0);
  }
  return withHiWord(y, (hiWord(y) + (k + 1000) * 0x100000) >>> 0) * EXP_TWOM1000;
}

const TWO54 = fromBits(0x4350000000000000n);
const LG1 = fromBits(0x3fe5555555555593n);
const LG2 = fromBits(0x3fd999999997fa04n);
const LG3 = fromBits(0x3fd2492494229359n);
const LG4 = fromBits(0x3fcc71c51d8e78afn);
const LG5 = fromBits(0x3fc7466496cb03den);
const LG6 = fromBits(0x3fc39a09d078c69fn);
const LG7 = fromBits(0x3fc2f112df3e5244n);
const ONE_THIRD = fromBits(0x3fd5555555555555n);

/** fdlibm 5.3 `__ieee754_log`. */
export function fdlibmLog(input: number): number {
  let x = input;
  let hx = hiWord(x) | 0;
  const lx = loWord(x);

  let k = 0;
  if (hx < 0x00100000) {
    if (((hx & 0x7fffffff) | lx) === 0) return -Infinity;
    if (hx < 0) return NaN;
    k -= 54;
    x *= TWO54;
    hx = hiWord(x) | 0;
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  hx &= 0x000fffff;
  const i0 = (hx + 0x95f64) & 0x100000;
  x = withHiWord(x, hx | (i0 ^ 0x3ff00000));
  k += i0 >> 20;
  const f = x - 1.0;
  if ((0x000fffff & (2 + hx)) < 3) {
    if (f === 0.0) {
      if (k === 0) return 0.0;
      const dk = k;
      return dk * LN2_HI + dk * LN2_LO;
    }
    const r = f * f * (0.5 - ONE_THIRD * f);
    if (k === 0) return f - r;
    const dk = k;
    return dk * LN2_HI - ((r - dk * LN2_LO) - f);
  }
  const s = f / (2.0 + f);
  const dk = k;
  const z = s * s;
  let i = hx - 0x6147a;
  const w = z * z;
  const j = 0x6b851 - hx;
  const t1 = w * (LG2 + w * (LG4 + w * LG6));
  const t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
  i |= j;
  const r = t2 + t1;
  if (i > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + r));
    return dk * LN2_HI - ((hfsq - (s * (hfsq + r) + dk * LN2_LO)) - f);
  }
  if (k === 0) return f - s * (f - r);
  return dk * LN2_HI - ((s * (f - r) - dk * LN2_LO) - f);
}
