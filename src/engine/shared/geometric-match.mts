// PZD-79 candidate; no RNG, score, runtime mode or replay version mutation.
export type GeometricMatch = Readonly<{ indices: readonly number[] }>;

export function scanGeometricMatches<T extends string>(
  board: readonly (readonly (T | null)[])[],
): readonly GeometricMatch[] {
  const n = board.length;
  if (n === 0 || board.some(row => row.length !== n)) {
    throw new RangeError('Expected nonempty square board');
  }
  const at = (i: number): T | null => board[Math.floor(i / n)]![i % n]!;
  function* neighbors(i: number): Iterable<number> {
    const r = Math.floor(i / n);
    const c = i % n;
    if (r > 0) yield i - n;
    if (c > 0) yield i - 1;
    if (c + 1 < n) yield i + 1;
    if (r + 1 < n) yield i + n;
  }

  const seen = new Set<number>();
  const candidates: Set<number>[] = [];
  for (let i = 0; i < n * n; i++) {
    const shape = at(i);
    if (shape === null || seen.has(i)) continue;
    seen.add(i);
    const component = new Set([i]);
    const pending = [i];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const next of neighbors(current)) {
        if (at(next) === shape && !seen.has(next)) {
          seen.add(next);
          component.add(next);
          pending.push(next);
        }
      }
    }
    if (isFamily(component, n, neighbors)) candidates.push(component);
  }

  for (let axis = 0; axis < 2; axis++) {
    for (let line = 0; line < n; line++) {
      const index = (offset: number) => axis === 0
        ? line * n + offset
        : offset * n + line;
      let start = 0;
      while (start < n) {
        const shape = at(index(start));
        if (shape === null) {
          start++;
          continue;
        }
        let end = start + 1;
        while (end < n && at(index(end)) === shape) end++;
        if (end - start >= 3) {
          const run = new Set<number>();
          for (let k = start; k < end; k++) run.add(index(k));
          candidates.push(run);
        }
        start = end;
      }
    }
  }

  const merged: Set<number>[] = [];
  for (const candidate of candidates) {
    const group = new Set(candidate);
    for (let i = merged.length - 1; i >= 0; i--) {
      if ([...merged[i]!].some(cell => group.has(cell))) {
        for (const cell of merged.splice(i, 1)[0]!) group.add(cell);
      }
    }
    merged.push(group);
  }
  return Object.freeze(merged.map(group => Object.freeze({
    indices: Object.freeze([...group].sort((a, b) => a - b)),
  })).sort((a, b) => a.indices[0]! - b.indices[0]!));
}

function isFamily(
  cells: Set<number>,
  n: number,
  neighbors: (i: number) => Iterable<number>,
): boolean {
  if (cells.size < 4) return false;
  const rows = [...cells].map(i => Math.floor(i / n));
  const cols = [...cells].map(i => i % n);
  const h = Math.max(...rows) - Math.min(...rows) + 1;
  const w = Math.max(...cols) - Math.min(...cols) + 1;
  if (h === w && h >= 2 && cells.size === h * w) return true;

  const adjacent = new Map([...cells].map(i => [
    i, [...neighbors(i)].filter(j => cells.has(j)),
  ] as const));
  const joints = [...cells].filter(i => adjacent.get(i)!.length >= 3);
  if (joints.length === 1) {
    const joint = joints[0]!;
    return [...cells].every(i =>
      Math.floor(i / n) === Math.floor(joint / n) || i % n === joint % n);
  }
  if (joints.length !== 0) return false;

  const endpoints = [...cells].filter(i => adjacent.get(i)!.length === 1);
  if (endpoints.length !== 2) return false;
  let current = endpoints[0]!;
  let previous: number | undefined;
  let direction: number | undefined;
  let bends = 0;
  let visited = 1;
  for (;;) {
    const next = adjacent.get(current)!.filter(i => i !== previous);
    if (next.length === 0) break;
    if (next.length !== 1) return false;
    const step = next[0]! - current;
    if (direction !== undefined && direction !== step) bends++;
    direction = step;
    previous = current;
    current = next[0]!;
    visited++;
    if (visited > cells.size || bends > 2) return false;
  }
  return visited === cells.size && (bends === 1 || bends === 2);
}

// PZD-79 final candidate v2. The original candidate scanner above remains
// immutable for old replay evidence. Callers must pin a new rules identity.
export function scanGeometricMatchesV2<T extends string>(
  board: readonly (readonly (T | null)[])[],
): readonly GeometricMatch[] {
  const n = board.length;
  const original = scanGeometricMatches(board);
  const hits = new Set(original.flatMap(g => g.indices));
  const candidates = original.map(g => new Set(g.indices));
  const at = (i: number) => board[Math.floor(i / n)]![i % n];
  const dr = [-1, 0, 1, 0] as const;
  const dc = [0, 1, 0, -1] as const;
  const step = (i: number, d: number) => {
    const r = Math.floor(i / n) + dr[d]!;
    const c = i % n + dc[d]!;
    return r < 0 || r >= n || c < 0 || c >= n ? -1 : r * n + c;
  };
  const neighbors = (i: number) => [0, 1, 2, 3].map(d => step(i, d)).filter(j => j >= 0);
  const visited = new Set<number>();
  for (let i = 0; i < n * n; i++) {
    const shape = at(i);
    if (shape === null) continue;
    if (visited.has(i)) continue;
    visited.add(i);
    const component = new Set([i]);
    const queue = [i];
    for (const p of queue) {
      for (const next of neighbors(p)) {
        if (at(next) === shape && !visited.has(next)) {
          visited.add(next); component.add(next); queue.push(next);
        }
      }
    }
    if (component.size < 4 || isFamily(component, n, neighbors)) continue;
    // Canonicalize the original component (translation + D4). An asymmetric
    // component gets the same ordering after rotation/reflection. Truly
    // symmetric ties still need an absolute row-major final discriminator.
    const compare = (a: readonly number[], b: readonly number[]) => {
      for (let k = 0; k < Math.min(a.length, b.length); k++) {
        if (a[k] !== b[k]) return a[k]! - b[k]!;
      }
      return a.length - b.length;
    };
    let canonical: number[] | undefined;
    let transforms: Map<number, number>[] = [];
    for (let t = 0; t < 8; t++) {
      const points = [...component].map(p => {
        let r = Math.floor(p / n), c = p % n;
        if (t >= 4) c = -c;
        for (let k = 0; k < t % 4; k++) [r,c] = [c,-r];
        return {p,r,c};
      });
      const minR = Math.min(...points.map(x => x.r)), minC = Math.min(...points.map(x => x.c));
      const map = new Map(points.map(x => [x.p,(x.r-minR)*n+x.c-minC]));
      const key = [...map.values()].sort((a,b) => a-b);
      const order = canonical === undefined ? -1 : compare(key, canonical);
      if (order < 0) { canonical = key; transforms = [map]; }
      else if (order === 0) transforms.push(map);
    }
    const canonicalKey = (p: readonly number[]) => transforms
      .map(t => p.map(i => t.get(i)!).sort((a,b) => a-b))
      .sort(compare)[0]!;
    // Select the largest valid non-overlapping geometric candidates repeatedly.
    // Straight runs are immutable candidates on the original snapshot.
    // Equal size: prefer the shape covering more existing straight-run hits,
    // then T/plus, square, S/Z/U, L, staircase, then canonical component-relative indices, then absolute row-major only
    // for a symmetric tie. Both runtimes use exactly this order.
    while (component.size >= 4) {
      let best: number[] = [];
      let bestOverlap = -1;
      let bestFamily = -1;
      let bestKey: number[] | undefined;
      const consider = (raw: number[], family: number) => {
        if (raw.length < 4 || raw.length < best.length) return;
        const sorted = [...raw].sort((a, b) => a - b);
        const overlap = sorted.filter(p => hits.has(p)).length;
        if (sorted.length === best.length) {
          if (overlap < bestOverlap) return;
          if (overlap === bestOverlap && family < bestFamily) return;
          if (overlap === bestOverlap && family === bestFamily) {
            const key = canonicalKey(sorted);
            bestKey ??= canonicalKey(best);
            const order = compare(key, bestKey);
            if (order > 0 || (order === 0 && compare(sorted,best) >= 0)) return;
          }
        }
        best = sorted; bestOverlap = overlap; bestFamily = family; bestKey = undefined;
      };
      const ray = (p: number, d: number): number[] => {
        const out: number[] = [];
        for (let q = step(p, d); component.has(q); q = step(q, d)) out.push(q);
        return out;
      };
      const rays = new Map([...component].map(p => [p, [0,1,2,3].map(d => ray(p,d))]));
      for (const p of component) {
        const arms = rays.get(p)!;
        // Maximal filled squares, one per top-left anchor.
        const square = [p];
        for (let k = 1; Math.floor(p / n) + k < n && p % n + k < n; k++) {
          const edge: number[] = [];
          for (let t = 0; t <= k; t++) edge.push(p + k*n + t);
          for (let t = 0; t < k; t++) edge.push(p + t*n + k);
          if (!edge.every(q => component.has(q))) break;
          square.push(...edge); consider(square, 4);
        }
        // L, T, plus. Full contiguous arms; off-arm neighbors do not veto.
        for (let d = 0; d < 4; d++) {
          const other = (d + 1) % 4;
          if (arms[d]!.length && arms[other]!.length) consider([p,...arms[d]!,...arms[other]!], 2);
        }
        if (arms.filter(a => a.length > 0).length >= 3) consider([p,...arms.flat()], 5);
        // A contiguous center segment and two perpendicular end arms (S/Z/U).
        // Same-side arms separated by one cell make a cycle, not a U.
        for (const d of [1, 2]) {
          const middle = [p];
          for (const q of arms[d]!) {
            middle.push(q);
            for (const a of [(d+1)%4,(d+3)%4]) for (const b of [(d+1)%4,(d+3)%4]) {
              if (a === b && middle.length === 2) continue;
              const first = arms[a]!, last = rays.get(q)![b]!;
              if (first.length && last.length) consider([...first,...middle,...last], 3);
            }
          }
        }
        // Scalable monotone staircase, fixed directions and alternating axes.
        for (const h of [1,3]) for (const v of [0,2]) for (const first of [h,v]) {
          let q = p, d = first;
          const path = [p];
          for (;;) {
            q = step(q,d);
            if (!component.has(q)) break;
            path.push(q); d = d === h ? v : h;
          }
          consider(path, 1);
        }
      }
      if (best.length === 0) break;
      candidates.push(new Set(best));
      for (const p of best) component.delete(p);
    }
  }
  const merged: Set<number>[] = [];
  for (const c of candidates) {
    const g = new Set(c);
    for (let i = merged.length - 1; i >= 0; i--) {
      if ([...merged[i]!].some(p => g.has(p))) for (const p of merged.splice(i,1)[0]!) g.add(p);
    }
    merged.push(g);
  }
  return Object.freeze(merged.map(g => Object.freeze({
    indices: Object.freeze([...g].sort((a,b) => a-b)),
  })).sort((a,b) => a.indices[0]! - b.indices[0]!));
}
