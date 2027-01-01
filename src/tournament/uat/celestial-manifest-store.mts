/** Isolated PZD-64 manifest publication and private row plan persistence.
 * Call only from a future feature-gated server-owned transaction. Never export
 * private plans or initial supply state through public HTTP serializers.
 */
import type pg from 'pg';
import { ExactCelestialPlanCache } from '../adjudication/exact-celestial-plan-cache.mts';
import { lockWeeklySettlement } from '../ingress/series-fence.mts';
import { lockUtcManifestPublication } from '../claims/manifest-publication-lock.mts';
import { createHash } from 'node:crypto';
import {
  digestManifestPayload, type PinnedDailyManifest, type PinnedSubgameChallenge,
} from '../claims/pinned-manifest-registry.mts';
import {
  bindCelestialRankedEngine, bindFinalCelestialRankedEngine, celestialRankedStateToJson,
  FINAL_CELESTIAL_RANKED_RULES, celestialGeneratorFor,
  CELESTIAL_RANKED_BALANCE, CELESTIAL_RANKED_GENERATOR,
  CELESTIAL_RANKED_RULES, type CelestialDifficulty, type BoundCelestialRankedEngine,
} from '../../engine/dynamic-fun/celestial-ranked.mts';
import {
  generatePrivateCelestialRowPlan, privateCelestialPlanDigest,
  celestialRankedRowCapacity, CELESTIAL_PRIVATE_ROW_PLAN_VERSION,
  type PrivateCelestialRowPlan, type CelestialRow,
} from '../../engine/dynamic-fun/celestial-row-plan.mts';
import { canonicalJsonV3, type Piece, type Shape, type Direction } from '../../engine/core001v3/index.mts';

const SHAPES: readonly Shape[] = ['circle', 'diamond', 'triangle'];
const DIRECTIONS: readonly Direction[] = ['up', 'right', 'down', 'left'];
const VERSION = 'pzd-daily-celestial-v1';
const FINAL_VERSION = 'pzd-daily-celestial-geometric-v2';
type CelestialEpoch = typeof CELESTIAL_RANKED_RULES | typeof FINAL_CELESTIAL_RANKED_RULES;
function versionFor(rules: CelestialEpoch) { return rules === FINAL_CELESTIAL_RANKED_RULES ? FINAL_VERSION : VERSION; }
function manifestEpoch(contentVersion: string): CelestialEpoch {
  if (contentVersion.startsWith(FINAL_VERSION + ':')) return FINAL_CELESTIAL_RANKED_RULES;
  if (contentVersion.startsWith(VERSION + ':')) return CELESTIAL_RANKED_RULES;
  throw new Error('CELESTIAL_MANIFEST_INVALID');
}
const HEX = /^[a-f0-9]{64}$/;
const DIFFICULTIES = ['easy', 'easy', 'easy', 'medium', 'medium', 'hard'] as const;

export function encodeCelestialRows(plan: PrivateCelestialRowPlan): Buffer {
  if (plan.rows.length !== celestialRankedRowCapacity(plan.moveLimit)) {
    throw new Error('CELESTIAL_ROW_CAPACITY');
  }
  const payload = Buffer.alloc(plan.rows.length * plan.boardSize);
  let index = 0;
  for (const row of plan.rows) {
    if (row.length !== plan.boardSize) throw new Error('CELESTIAL_ROW_WIDTH');
    for (const piece of row) {
      if (piece === null) { payload[index++] = 0; continue; }
      const shape = SHAPES.indexOf(piece.shape);
      const direction = DIRECTIONS.indexOf(piece.direction);
      if (shape < 0 || direction < 0) throw new Error('CELESTIAL_ROW_PIECE');
      payload[index++] = 1 + shape * 4 + direction;
    }
  }
  return payload;
}

export function decodeCelestialRows(
  payload: Uint8Array,
  metadata: Omit<PrivateCelestialRowPlan, 'rows'>,
): PrivateCelestialRowPlan {
  const capacity = celestialRankedRowCapacity(metadata.moveLimit);
  if (metadata.version !== CELESTIAL_PRIVATE_ROW_PLAN_VERSION ||
      !Number.isInteger(metadata.boardSize) || metadata.boardSize < 5 || metadata.boardSize > 7 ||
      payload.byteLength !== capacity * metadata.boardSize) {
    throw new Error('CELESTIAL_ROW_PAYLOAD_INVALID');
  }
  const rows: CelestialRow[] = [];
  for (let rowIndex = 0; rowIndex < capacity; rowIndex++) {
    const row: (Piece | null)[] = [];
    for (let c = 0; c < metadata.boardSize; c++) {
      const value = payload[rowIndex * metadata.boardSize + c]!;
      if (value > 12) throw new Error('CELESTIAL_ROW_BYTE_INVALID');
      row.push(value === 0 ? null : Object.freeze({
        shape: SHAPES[Math.floor((value - 1) / 4)]!,
        direction: DIRECTIONS[(value - 1) % 4]!,
      }));
    }
    rows.push(Object.freeze(row));
  }
  return Object.freeze({ ...metadata, rows: Object.freeze(rows) });
}

function difficultyAt(ordinal: number): CelestialDifficulty {
  const difficulty = DIFFICULTIES[ordinal - 1];
  if (!Number.isInteger(ordinal) || !difficulty) throw new Error('CELESTIAL_ORDINAL_INVALID');
  return difficulty;
}

function requireDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date + 'T00:00:00Z')) ||
      new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
    throw new Error('CELESTIAL_DATE_INVALID');
  }
}

function initialSeed(manifestId: string, ordinal: number): number {
  return createHash('sha256').update(canonicalJsonV3({
    domain: versionFor(manifestEpoch(manifestId)), manifestId, ordinal, kind: 'initial',
  })).digest().readUInt32BE(0);
}

export function createCelestialManifestCandidate(date: string, secret: Uint8Array, rules: CelestialEpoch = CELESTIAL_RANKED_RULES) {
  requireDate(date);
  const contentVersion = versionFor(rules) + ':' + date;
  const plans: PrivateCelestialRowPlan[] = [];
  const subgames: PinnedSubgameChallenge[] = DIFFICULTIES.map((difficulty, index) => {
    const ordinal = index + 1;
    const balance = CELESTIAL_RANKED_BALANCE[difficulty];
    const plan = generatePrivateCelestialRowPlan(secret, contentVersion, ordinal, balance.boardSize, balance.moveLimit);
    const engine = (rules === FINAL_CELESTIAL_RANKED_RULES ? bindFinalCelestialRankedEngine : bindCelestialRankedEngine)(plan, privateCelestialPlanDigest(plan), difficulty);
    const initialState = celestialRankedStateToJson(engine.start(initialSeed(contentVersion, ordinal)));
    plans.push(plan);
    return { ordinal, challengeId: (rules === FINAL_CELESTIAL_RANKED_RULES ? 'daily-celestial-geometric-v2-' : 'daily-celestial-') + date + '-' + ordinal,
      generatorVersion: celestialGeneratorFor(rules), contentVersion, initialState };
  });
  const manifest: PinnedDailyManifest = {
    contentVersion, subgames, digest: digestManifestPayload(contentVersion, subgames),
  };
  return { manifest, plans: Object.freeze(plans) };
}

function validateManifest(manifest: PinnedDailyManifest): void {
  if (!manifest || typeof manifest.contentVersion !== 'string' ||
      !HEX.test(manifest.digest) ||
      !Array.isArray(manifest.subgames) || manifest.subgames.length !== 6 ||
      digestManifestPayload(manifest.contentVersion, manifest.subgames) !== manifest.digest) {
    throw new Error('CELESTIAL_MANIFEST_INVALID');
  }
  const rules = manifestEpoch(manifest.contentVersion);
  requireDate(manifest.contentVersion.slice(versionFor(rules).length + 1));
  for (const [i, subgame] of manifest.subgames.entries()) {
    const raw = subgame.initialState as Record<string, unknown> | null;
    if (subgame.ordinal !== i + 1 || subgame.contentVersion !== manifest.contentVersion ||
        subgame.generatorVersion !== celestialGeneratorFor(rules) ||
        raw?.contract !== rules || raw.cursor !== 0 ||
        typeof raw.rowPlanDigest !== 'string' || !HEX.test(raw.rowPlanDigest)) {
      throw new Error('CELESTIAL_SUBGAME_INVALID');
    }
  }
}

/** Server-only load: verifies the persisted bytes and manifest binding.
 * No secret required after publication; rotation cannot change a pinned plan.
 */
export type CelestialPlanRow = {
  manifest_id: string; row_plan_version: string; board_size: number; move_limit: number;
  row_capacity: number; row_payload: Buffer; row_plan_digest: string;
};

function validateStoredPlan(
  manifest: PinnedDailyManifest, ordinal: number, row: CelestialPlanRow,
): { plan: PrivateCelestialRowPlan; engine: BoundCelestialRankedEngine } {
  const difficulty = difficultyAt(ordinal);
  const initial = manifest.subgames[ordinal - 1]!.initialState as Record<string, unknown>;
  const balance = CELESTIAL_RANKED_BALANCE[difficulty];
  if (row.manifest_id !== manifest.contentVersion ||
      row.row_plan_version !== CELESTIAL_PRIVATE_ROW_PLAN_VERSION ||
      row.board_size !== balance.boardSize || row.move_limit !== balance.moveLimit ||
      row.row_capacity !== celestialRankedRowCapacity(balance.moveLimit) ||
      row.row_plan_digest.trim() !== initial.rowPlanDigest) throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
  const plan = decodeCelestialRows(row.row_payload, {
    version: CELESTIAL_PRIVATE_ROW_PLAN_VERSION, manifestId: row.manifest_id,
    ordinal, boardSize: row.board_size, moveLimit: row.move_limit,
  });
  const engine = (manifestEpoch(manifest.contentVersion) === FINAL_CELESTIAL_RANKED_RULES ? bindFinalCelestialRankedEngine : bindCelestialRankedEngine)(plan, String(initial.rowPlanDigest), difficulty);
  engine.restore(initial, true);
  return { plan, engine };
}

/** Used only with an owned fresh row selected by a caller in its transaction. */
export function validateFreshCelestialPlanRow(manifest:PinnedDailyManifest,ordinal:number,row:CelestialPlanRow):BoundCelestialRankedEngine{
  validateManifest(manifest);
  return validateStoredPlan(manifest,ordinal,row).engine;
}

async function loadValidatedCelestialPlan(
  db: pg.Pool | pg.PoolClient, manifest: PinnedDailyManifest, ordinal: number,
): Promise<{ plan: PrivateCelestialRowPlan; engine: BoundCelestialRankedEngine }> {
  validateManifest(manifest);
  difficultyAt(ordinal);
  const result = await db.query<CelestialPlanRow>(
    `SELECT manifest_id, row_plan_version, board_size, move_limit, row_capacity,
        row_payload, row_plan_digest FROM public.tournament_celestial_row_plan
      WHERE manifest_digest=$1 AND subgame_ordinal=$2`, [manifest.digest, ordinal]);
  const row = result.rows[0];
  if (result.rowCount !== 1 || !row) throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
  return validateStoredPlan(manifest, ordinal, row);
}

export async function loadCelestialPlan(
  db: pg.Pool | pg.PoolClient, manifest: PinnedDailyManifest, ordinal: number,
): Promise<PrivateCelestialRowPlan> {
  return (await loadValidatedCelestialPlan(db, manifest, ordinal)).plan;
}

/** Reuse the engine constructed by the exact same durable single-row checks. */
export async function loadValidatedCelestialEngine(
  db: pg.Pool | pg.PoolClient, manifest: PinnedDailyManifest, ordinal: number,
): Promise<BoundCelestialRankedEngine> {
  return (await loadValidatedCelestialPlan(db, manifest, ordinal)).engine;
}

const proofPlanCompilation = new ExactCelestialPlanCache<BoundCelestialRankedEngine>(48);
/** Every proof reads and validates a fresh manifest and all six durable rows.
 * Only immutable engine compilation is reusable across byte-identical rows;
 * owner, certificate, initial-state and replay checks still run for each proof. */
export async function loadCelestialEnginesForProof(
  db: pg.Pool | pg.PoolClient, manifest: PinnedDailyManifest,
): Promise<readonly BoundCelestialRankedEngine[]> {
  validateManifest(manifest);
  const result = await db.query<CelestialPlanRow & { subgame_ordinal: number }>(
    `SELECT subgame_ordinal, manifest_id, row_plan_version, board_size, move_limit,
        row_capacity, row_payload, row_plan_digest FROM public.tournament_celestial_row_plan
      WHERE manifest_digest=$1 ORDER BY subgame_ordinal`, [manifest.digest]);
  if (result.rowCount !== 6 || result.rows.length !== 6) {
    throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
  }
  const manifestText = JSON.stringify(manifest);
  return Object.freeze(result.rows.map((row, index) => {
    const ordinal = index + 1;
    if (row.subgame_ordinal !== ordinal) throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
    return proofPlanCompilation.resolve({
      key: manifest.digest + ':' + ordinal,
      manifestText,
      bindingIdentity: 'proof-plan-compile-v1',
      rowIdentity: JSON.stringify([ordinal,row.manifest_id,row.row_plan_version,row.board_size,
        row.move_limit,row.row_capacity,row.row_plan_digest]),
      planBytes: row.row_payload,
    }, () => validateStoredPlan(manifest, ordinal, row).engine);
  }));
}

/** Server-only lookup. Returns null only for a genuinely absent day.
 * A stored legacy day or corrupt manifest is never silently replaced.
 */
export async function readPinnedCelestialDay(
  client: pg.PoolClient, date: string, verifyPlans = true,
): Promise<PinnedDailyManifest | null> {
  requireDate(date);
  const result = await client.query<{ manifest_text: string; manifest_digest: string; content_version: string }>(
    'SELECT manifest_text, manifest_digest, content_version FROM public.tournament_utc_daily_manifest WHERE utc_date=$1::date',
    [date]);
  const row = result.rows[0];
  if (!row) return null;
  const manifest = JSON.parse(row.manifest_text) as PinnedDailyManifest;
  validateManifest(manifest);
  if (manifest.digest !== row.manifest_digest.trim() || manifest.contentVersion !== row.content_version ||
      manifest.contentVersion !== versionFor(manifestEpoch(manifest.contentVersion)) + ':' + date) throw new Error('CELESTIAL_MANIFEST_BINDING_INVALID');
  if (verifyPlans) for (let ordinal = 1; ordinal <= 6; ordinal++) await loadCelestialPlan(client, manifest, ordinal);
  return manifest;
}

/** Caller owns transaction and publication locks. No commit here. */
export async function insertCelestialDayInTransaction(
  client: pg.PoolClient, date: string, secret: Uint8Array, rules: CelestialEpoch = CELESTIAL_RANKED_RULES,
): Promise<PinnedDailyManifest> {
  const existing = await readPinnedCelestialDay(client, date);
  if (existing) {
    if (manifestEpoch(existing.contentVersion) !== rules) throw new Error('CELESTIAL_EPOCH_CONFLICT');
    return existing;
  }
  const { manifest, plans } = createCelestialManifestCandidate(date, secret, rules);
  const inserted = await client.query(
    `INSERT INTO public.tournament_utc_daily_manifest (utc_date, manifest_digest, content_version, manifest_text)
     VALUES ($1::date,$2,$3,$4) ON CONFLICT (utc_date) DO NOTHING`,
    [date, manifest.digest, manifest.contentVersion, JSON.stringify(manifest)]);
  if (inserted.rowCount === 0) {
    const winner = await readPinnedCelestialDay(client, date);
    if (!winner || manifestEpoch(winner.contentVersion) !== rules) throw new Error('CELESTIAL_MANIFEST_RACE');
    return winner;
  }
  for (const plan of plans) {
    await client.query(
      `INSERT INTO public.tournament_celestial_row_plan
       (manifest_digest,subgame_ordinal,row_plan_version,manifest_id,board_size,move_limit,row_capacity,row_payload,row_plan_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [manifest.digest, plan.ordinal, plan.version, plan.manifestId, plan.boardSize, plan.moveLimit,
        plan.rows.length, encodeCelestialRows(plan), privateCelestialPlanDigest(plan)]);
  }
  return manifest;
}

/** Isolated single-day test publication. Staging operator uses the whole-week
 * helper instead; no single-day production/staging activation path. */
export async function publishCelestialManifest(
  pool: pg.Pool, date: string, secret: Uint8Array, rules: CelestialEpoch = CELESTIAL_RANKED_RULES,
): Promise<PinnedDailyManifest> {
  requireDate(date);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockWeeklySettlement(client);
    await lockUtcManifestPublication(client);
    const manifest = await insertCelestialDayInTransaction(client, date, secret, rules);
    await client.query('COMMIT');
    return manifest;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
