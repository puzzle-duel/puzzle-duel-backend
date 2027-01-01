/** Worker-only bounded replay primitive for the refill epoch. Checkpoints
 * are produced by the worker and must be loaded exclusively from its
 * lease-fenced durable store, never from HTTP/client JSON. No reward write. */
import {applySharedWomboCelestialMove,startRefillWomboCelestial,
  WOMBO_REFILL_RULESET_ID,WOMBO_REFILL_GENERATOR_ID,WOMBO_REFILL_RULESET_VERSION,
  type SharedWomboCelestialState} from '../engine/wombo/wombo-engine.mts';
import {womboRootDigest,womboChunkDigest,type WomboVerifiedChunk} from './wombo-proof-protocol.mts';
export {WOMBO_VERIFY_SLICE_MAX_MOVES} from './wombo-proof-protocol.mts';
export type {WomboVerifiedChunk} from './wombo-proof-protocol.mts';
export type WomboWorkerCheckpoint=Readonly<{state:SharedWomboCelestialState;sequence:number;digest:string}>;
export type WomboSliceResult=Readonly<{ok:false;error:'WOMBO_CHUNK_INVALID'|'WOMBO_REPLAY_REJECTED'|'WOMBO_TERMINAL_MISMATCH'}>
 |Readonly<{ok:true;checkpoint:WomboWorkerCheckpoint;terminal:boolean}>;
const hex=/^[a-f0-9]{64}$/;

export function startWomboWorkerCheckpoint(seed:number):WomboWorkerCheckpoint{
  if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff)throw new Error('WOMBO_SEED_INVALID');
  return Object.freeze({state:startRefillWomboCelestial(seed),sequence:0,
    digest:womboRootDigest(seed)});
}
export function verifyWomboReplaySlice(checkpoint:WomboWorkerCheckpoint,chunk:WomboVerifiedChunk):WomboSliceResult{
  const board=checkpoint.state.board;
  const digest=womboChunkDigest(chunk);
  if(board.rulesetId!==WOMBO_REFILL_RULESET_ID||board.rulesetVersion!==WOMBO_REFILL_RULESET_VERSION||
    board.generatorId!==WOMBO_REFILL_GENERATOR_ID||board.status!=='in_progress'||
    !Number.isSafeInteger(checkpoint.sequence)||checkpoint.sequence<0||!hex.test(checkpoint.digest)||
    !Number.isSafeInteger(chunk.sequence)||chunk.sequence!==checkpoint.sequence||
    chunk.startTurn!==board.turnsUsed||chunk.previousDigest!==checkpoint.digest||digest==null)
    return {ok:false,error:'WOMBO_CHUNK_INVALID'};
  let state=checkpoint.state;
  for(const move of chunk.moves){
    if(state.board.status==='ended')return {ok:false,error:'WOMBO_TERMINAL_MISMATCH'};
    const result=applySharedWomboCelestialMove(state,move,false);
    if(!result.ok)return {ok:false,error:'WOMBO_REPLAY_REJECTED'};
    state=result.state;
  }
  const terminal=state.board.status==='ended';
  if(terminal!==chunk.final)return {ok:false,error:'WOMBO_TERMINAL_MISMATCH'};
  // A single hash per canonical chunk. No growing prefix or accumulated
  // replay history in memory; actual DB ingestion separately deduplicates
  // chunk identity and checks lease/generation before checkpoint commit.
  return {ok:true,checkpoint:Object.freeze({state,sequence:checkpoint.sequence+1,digest}),terminal};
}
