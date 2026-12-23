#!/usr/bin/env node
/** Offline ranked Celestial balance study. Uses production candidate engine
 * and the full private plan, but the two move policies see only visible board
 * geometry/offers (never future rows, private pool or simulated cascade rewards).
 * No database, credentials, network or live writes. Fixed synthetic seed/key.
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Pcg32 } from '../src/generator.mts';
import { applyPlacement, clearMatches, pieceOrNull, type Move, type GameState } from '../src/engine/core001v3/index.mts';
import {
  bindCelestialRankedEngine, CELESTIAL_RANKED_BALANCE, celestialRankedStateHash,
  celestialRankedStateToJson, type CelestialDifficulty,
} from '../src/engine/dynamic-fun/celestial-ranked.mts';
import {
  generatePrivateCelestialRowPlan, privateCelestialPlanDigest,
  CELESTIAL_MAX_ROWS_PER_TURN, CELESTIAL_MAX_WAVES_PER_TURN,
} from '../src/engine/dynamic-fun/celestial-row-plan.mts';

const profiles = ['easy','medium','hard'] as const;
const policies = ['random_legal','greedy_visible_match'] as const;
type Policy = typeof policies[number];
type Metric = {seed:number;score:number;turns:number;rows:number;maxCombo:number;maxWaves:number;end:string;comboHistogram:number[];unsafe:Record<string,number>;replayVerified:boolean};
const simulationKey = createHash('sha256').update('PZD-64-SIMULATION-ONLY-NOT-A-SECRET-v1').digest();

function u32(label:string):number {
  return createHash('sha256').update(label).digest().readUInt32BE(0);
}

/** Order choices from visible placement only; no private row simulation. */
function orderedMoves(board:GameState,policy:Policy,rng:Pcg32):Move[] {
  const blocked = new Set(board.blocked.map(c=>c.row+','+c.column));
  const moves:Move[]=[];
  for(const offerIndex of [0,1,2] as const) {
    if(!pieceOrNull(board.offers[offerIndex]!)) continue;
    for(let row=0;row<board.boardSize;row++) {
      for(let column=0;column<board.boardSize;column++) {
        if(board.cells[row]![column]!==null||blocked.has(row+','+column)) continue;
        moves.push({offerIndex,tap:{row,column}});
      }
    }
  }
  // Random tie-breaking without consulting engine-private state.
  for(let i=moves.length-1;i>0;i--){
    const j=rng.randBound(i+1);
    [moves[i],moves[j]]=[moves[j]!,moves[i]!];
  }
  if(policy==='random_legal') return moves;
  return moves.map(move=>{
    const placement=applyPlacement(board,move);
    assert.equal(placement.kind,'applied');
    const score=placement.kind==='applied'?clearMatches(placement.cells).uniqueClearedCount:0;
    return {move,score};
  }).sort((a,b)=>b.score-a.score).map(x=>x.move);
}

function simulate(profile:CelestialDifficulty,policy:Policy,seed:number):Metric {
  const balance=CELESTIAL_RANKED_BALANCE[profile];
  const ordinal=profile==='easy'?1:profile==='medium'?4:6;
  const manifestId='pzd64-celestial-simulation-v1:'+profile+':'+seed;
  const plan=generatePrivateCelestialRowPlan(simulationKey,manifestId,ordinal,balance.boardSize,balance.moveLimit);
  const engine=bindCelestialRankedEngine(plan,privateCelestialPlanDigest(plan),profile);
  const initialSeed=u32('initial:'+manifestId);
  const rng=new Pcg32();
  rng.seed32(u32('policy:'+policy+':'+manifestId));
  let state=engine.start(initialSeed);
  const initial=celestialRankedStateToJson(state);
  const moves:Move[]=[];
  const comboHistogram=Array<number>(7).fill(0);
  const unsafe:Record<string,number>={};
  let maxCombo=0,maxWaves=0,score=0;
  let end:string='stalled_no_safe_move';
  while(state.board.status==='in_progress'){
    const previous=state;
    let selected=false;
    for(const move of orderedMoves(state.board,policy,rng)){
      const result=engine.apply(previous,move);
      if(result.result.kind!=='applied'){
        assert.equal(result.state,previous,'atomic rejection');
        assert.equal(result.events.length,0,'rejected trace leaks rows');
        const reason=result.result.kind==='unsafe'?result.result.reason:'rejected:'+result.result.code;
        unsafe[reason]=(unsafe[reason]??0)+1;
        continue;
      }
      const applied=result.result;
      const rows=result.events.filter(e=>e.kind==='row');
      const waves=result.events.filter(e=>e.kind==='wave');
      assert.equal(rows.length,result.comboCount);
      assert.equal(waves.reduce((sum,e)=>sum+e.matchGroupCount,0),result.comboCount);
      assert.equal(waves.reduce((sum,e)=>sum+e.wave.scoreDelta,0),applied.scoreDelta);
      assert.equal(result.state.cursor-previous.cursor,result.comboCount);
      assert.equal(result.state.board.turnsUsed,previous.board.turnsUsed+1);
      assert.ok(result.comboCount<=CELESTIAL_MAX_ROWS_PER_TURN);
      assert.ok(waves.length<=CELESTIAL_MAX_WAVES_PER_TURN);
      for(const [index,row] of rows.entries()){
        assert.equal(row.rowIndex,previous.cursor+index);
        assert.deepEqual(row.entered,plan.rows[row.rowIndex]);
        assert.deepEqual(row.preview,plan.rows.slice(row.rowIndex+1,row.rowIndex+5));
      }
      assert.equal(engine.publicSnapshot(result.state).preview.length,4);
      assert.ok(result.state.cursor+4<=plan.rows.length);
      score+=applied.scoreDelta;
      assert.equal(result.state.board.score,score);
      comboHistogram[Math.min(result.comboCount,6)]!++;
      maxCombo=Math.max(maxCombo,result.comboCount);
      maxWaves=Math.max(maxWaves,waves.length);
      moves.push(move);
      state=result.state;
      selected=true;
      break;
    }
    if(!selected) break;
    assert.ok(moves.length<=balance.moveLimit);
  }
  if(state.board.status==='ended') end=state.board.terminalReason??'invalid_terminal';
  const replay=engine.replayPinned(initial,moves);
  assert.equal(replay.stateHash,celestialRankedStateHash(state),'pinned replay mismatch');
  return {seed,score,turns:moves.length,rows:state.cursor,maxCombo,maxWaves,end,comboHistogram,unsafe,replayVerified:true};
}
function distribution(values:number[]){
  const sorted=[...values].sort((a,b)=>a-b);
  const quantile=(q:number)=>sorted[Math.max(0,Math.ceil(sorted.length*q)-1)]!;
  return {min:sorted[0],mean:values.reduce((a,b)=>a+b,0)/values.length,p50:quantile(.5),
    p90:quantile(.9),p95:quantile(.95),p99:quantile(.99),max:sorted.at(-1)};
}
function parseArgs(){
  const args=Object.fromEntries(process.argv.slice(2).map(a=>{
    const m=/^--([a-z]+)=(.+)$/.exec(a);if(!m)throw new Error('invalid arg '+a);return [m[1]!,m[2]!];
  }));
  const profile=(args.profile??'easy') as CelestialDifficulty;
  const policy=(args.policy??'random_legal') as Policy;
  const start=Number(args.start??0),count=Number(args.count??100);
  if(!profiles.includes(profile)||!policies.includes(policy)||!Number.isInteger(start)||start<0||
    !Number.isInteger(count)||count<1||count>10000||start+count>0xffffffff)throw new Error('invalid simulation range');
  return {profile,policy,start,count,out:args.out??'celestial-simulation.json'};
}
const args=parseArgs();
const games:Metric[]=[];
const failures:{seed:number;error:string}[]=[];
for(let seed=args.start;seed<args.start+args.count;seed++){
  try{games.push(simulate(args.profile,args.policy,seed));}
  catch(error){failures.push({seed,error:error instanceof Error?error.message:String(error)});}
  if((seed-args.start+1)%250===0)console.log('progress',args.profile,args.policy,seed-args.start+1,'/',args.count);
}
const histogram=Array<number>(7).fill(0);
const terminal:Record<string,number>={};
const unsafe:Record<string,number>={};
for(const g of games){
  for(let i=0;i<7;i++)histogram[i]!+=g.comboHistogram[i]!;
  terminal[g.end]=(terminal[g.end]??0)+1;
  for(const [k,v] of Object.entries(g.unsafe))unsafe[k]=(unsafe[k]??0)+v;
}
const totalMoves=histogram.reduce((a,b)=>a+b,0);
const report={
  contract:'pzd64-celestial-balance-study.v1',...args,
  engine:'core-001.v3.celestial-flow.v1',gamesCompleted:games.length,
  failures,terminal,unsafe,totalMoves,comboHistogram:histogram,
  comboLabels:['0','1','2','3','4','5','6+'],
  gamesWithCombo2Plus:games.filter(g=>g.maxCombo>=2).length,
  gamesWithCombo6Plus:games.filter(g=>g.maxCombo>=6).length,
  score:games.length?distribution(games.map(g=>g.score)):null,
  rows:games.length?distribution(games.map(g=>g.rows)):null,
  turns:games.length?distribution(games.map(g=>g.turns)):null,
  maxCombo:games.length?distribution(games.map(g=>g.maxCombo)):null,
  maxWaves:games.length?distribution(games.map(g=>g.maxWaves)):null,
  replayVerified:games.filter(g=>g.replayVerified).length,
};
writeFileSync(args.out,JSON.stringify({report,games},null,2)+'\n');
console.log(JSON.stringify(report));
// No arbitrary product balance threshold. Technical correctness must hold.
if(failures.length||terminal.stalled_no_safe_move||terminal.invalid_terminal||
  Object.keys(unsafe).some(k=>k!=='cascade_bound_exceeded'))process.exitCode=1;
