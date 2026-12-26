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
