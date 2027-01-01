/** Bounded, canonical Wombo v6 ingress. No board generation or replay here.
 * Identity is the authenticated internal player, never a request field.
 * Every nonterminal chunk is exactly 16 moves: one transcript has one
 * partition and one final digest, independent of its completion ID. */
import { createHash } from 'node:crypto';
import type { Move } from '../engine/core001v3/types.mts';
import { WOMBO_REFILL_RULESET_ID, WOMBO_REFILL_RULESET_VERSION,
  WOMBO_REFILL_GENERATOR_ID, WOMBO_FINAL_PROFILE } from '../engine/wombo/wombo-engine.mts';

export const WOMBO_VERIFY_SLICE_MAX_MOVES = 16;
const id = /^[A-Za-z0-9._:-]{8,128}$/;
const hex = /^[a-f0-9]{64}$/;

export type WomboVerifiedChunk = Readonly<{
  sequence: number; startTurn: number; previousDigest: string;
  moves: readonly Move[]; final: boolean;
}>;
type WomboChunkHeader = Readonly<{kind:'wombo_chunk_v1'; completionId:string; seed:number}>;
export type WomboChunkRequest = WomboChunkHeader & WomboVerifiedChunk & (
  Readonly<{final:false; claimedScore?:never; claimedBonusMoves?:never}> |
  Readonly<{final:true; claimedScore:number; claimedBonusMoves:number}>
);
export type WomboStatusRequest = Readonly<{kind:'wombo_status_v1'; completionId:string}>;
function object(value:unknown): Record<string,unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : null;
}
function exactKeys(value:Record<string,unknown>, keys:readonly string[]):boolean {
  return Object.keys(value).length === keys.length && keys.every(k=>Object.hasOwn(value,k));
}
function safeNonnegative(value:unknown):value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value,-0);
}
export function womboRootDigest(seed:number):string {
  if (!safeNonnegative(seed) || seed > 0xffffffff) throw new Error('WOMBO_SEED_INVALID');
  return createHash('sha256').update(`pzd.wombo.verify.v1:${WOMBO_REFILL_RULESET_ID}:${WOMBO_REFILL_GENERATOR_ID}:${seed}`).digest('hex');
}
export function canonicalWomboMoves(chunk:WomboVerifiedChunk):Buffer | null {
  if (!safeNonnegative(chunk.sequence) || !safeNonnegative(chunk.startTurn) ||
      chunk.startTurn !== chunk.sequence * WOMBO_VERIFY_SLICE_MAX_MOVES ||
      typeof chunk.previousDigest !== 'string' || !hex.test(chunk.previousDigest) ||
      typeof chunk.final !== 'boolean' || !Array.isArray(chunk.moves) ||
      chunk.moves.length < 1 || chunk.moves.length > WOMBO_VERIFY_SLICE_MAX_MOVES ||
      (!chunk.final && chunk.moves.length !== WOMBO_VERIFY_SLICE_MAX_MOVES) ||
      !Number.isSafeInteger(chunk.startTurn + chunk.moves.length) ||
      !Number.isSafeInteger(chunk.sequence + 1)) return null;
  const bytes=Buffer.alloc(chunk.moves.length*3);
  for (let i=0;i<chunk.moves.length;i++) {
    const m=chunk.moves[i];
    if (!m || !(m.offerIndex===0 || m.offerIndex===1 || m.offerIndex===2) || !m.tap ||
        !safeNonnegative(m.tap.row) || m.tap.row>7 ||
        !safeNonnegative(m.tap.column) || m.tap.column>7) return null;
    bytes[i*3]=m.offerIndex; bytes[i*3+1]=m.tap.row; bytes[i*3+2]=m.tap.column;
  }
  return bytes;
}
export function womboChunkDigest(chunk:WomboVerifiedChunk):string | null {
  const bytes=canonicalWomboMoves(chunk);
  return bytes && createHash('sha256')
    .update(`pzd.wombo.chunk.v1:${chunk.previousDigest}:${chunk.sequence}:${chunk.startTurn}:${chunk.final?1:0}:`)
    .update(bytes).digest('hex');
}
export function parseWomboProofRequest(body:unknown):WomboChunkRequest|WomboStatusRequest|null {
  const o=object(body);
  if (!o || typeof o.completionId !== 'string' || !id.test(o.completionId)) return null;
  if (o.kind==='wombo_status_v1')
    return exactKeys(o,['kind','completionId']) ? {kind:o.kind,completionId:o.completionId} : null;
  if (o.kind!=='wombo_chunk_v1' || typeof o.final!=='boolean' ||
      !exactKeys(o,['kind','completionId','seed','rulesetId','rulesetVersion','generatorId','profileId',
        'sequence','startTurn','previousDigest','moves','final',...(o.final?['claimedScore','claimedBonusMoves']:[])]) ||
      o.rulesetId!==WOMBO_REFILL_RULESET_ID || o.rulesetVersion!==WOMBO_REFILL_RULESET_VERSION ||
      o.generatorId!==WOMBO_REFILL_GENERATOR_ID || o.profileId!==WOMBO_FINAL_PROFILE.id ||
      !safeNonnegative(o.seed) || o.seed>0xffffffff || !safeNonnegative(o.sequence) ||
      !safeNonnegative(o.startTurn) || typeof o.previousDigest!=='string' ||
      !Array.isArray(o.moves) || o.moves.length<1 || o.moves.length>WOMBO_VERIFY_SLICE_MAX_MOVES) return null;
  const moves:Move[]=[];
  for (const item of o.moves) {
    const m=object(item);
    if (!m || !exactKeys(m,['offerIndex','tap']) || !(m.offerIndex===0 || m.offerIndex===1 || m.offerIndex===2) ||
        !Array.isArray(m.tap) || m.tap.length!==2 || !safeNonnegative(m.tap[0]) ||
        m.tap[0]>7 || !safeNonnegative(m.tap[1]) || m.tap[1]>7) return null;
    moves.push({offerIndex:m.offerIndex,tap:{row:m.tap[0],column:m.tap[1]}});
  }
  const base={kind:o.kind,completionId:o.completionId,seed:o.seed,sequence:o.sequence,
    startTurn:o.startTurn,previousDigest:o.previousDigest,moves} as const;
  const chunk={...base,final:o.final};
  if (!canonicalWomboMoves(chunk) || (chunk.sequence===0 && chunk.previousDigest!==womboRootDigest(chunk.seed))) return null;
  if (!o.final) return {...base,final:false};
  if (!safeNonnegative(o.claimedScore) || !safeNonnegative(o.claimedBonusMoves)) return null;
  return {...base,final:true,claimedScore:o.claimedScore,claimedBonusMoves:o.claimedBonusMoves};
}
