/**
 * Shared persisted certificate codec. No signing API; server issuers remain
 * private to existing replay-authorized modules.
 */
import type { LeaderboardReadEligibility } from './f2a-publication-schema.mts';
import type { CertificateKeyPolicy } from './certificate-key-policy.mts';
type Eligible = Extract<LeaderboardReadEligibility, { authorized: true }>;
type Certificate = Readonly<{ version: 2; keyId: 'prototype-v1'; evidence: string; result: Eligible; seal: string }>;
const HEX = /^[0-9a-f]{64}$/;

export function decodeStoredCertificate(row: Record<string,unknown>): Certificate | null {
  const value = row.result_json;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = value as Record<string,unknown>;
  const fields = ['authorized','seriesId','playerId','originalUtcDate','revision','easy','medium','hard','all','onTimeAwarded'];
  if (Object.keys(x).length !== fields.length || fields.some(f=>!Object.hasOwn(x,f))) return null;
  if (x.authorized !== true || typeof x.seriesId !== 'string' || x.seriesId !== row.series_id ||
      typeof x.playerId !== 'string' || !x.playerId ||
      typeof x.originalUtcDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.originalUtcDate) ||
      x.revision !== 1 || String(row.revision) !== '1' || typeof x.onTimeAwarded !== 'boolean' ||
      row.certificate_version !== 2 || row.key_id !== 'prototype-v1' ||
      typeof row.evidence_digest !== 'string' || !HEX.test(row.evidence_digest) ||
      typeof row.certificate_seal !== 'string' || !HEX.test(row.certificate_seal)) return null;
  const nums = [x.easy,x.medium,x.hard,x.all];
  if (nums.some(n=>typeof n !== 'number' || !Number.isSafeInteger(n) || n<0)) return null;
  const total = Number(x.easy)+Number(x.medium)+Number(x.hard);
  if (!Number.isSafeInteger(total) || total !== x.all) return null;
  return {version:2,keyId:'prototype-v1',evidence:row.evidence_digest,
    result:{authorized:true,seriesId:x.seriesId,playerId:x.playerId,originalUtcDate:x.originalUtcDate,
      revision:1,easy:Number(x.easy),medium:Number(x.medium),hard:Number(x.hard),all:Number(x.all),onTimeAwarded:x.onTimeAwarded},
    seal:row.certificate_seal};
}

export function rotationPayload(evidence:string,result:Eligible):string{
  return JSON.stringify(['pzd-verified-evidence-certificate',3,evidence,
    result.seriesId,result.playerId,result.originalUtcDate,result.revision,
    result.easy,result.medium,result.hard,result.all,result.onTimeAwarded]);
}

/** Detached value decoded and authenticated from one SQL statement snapshot.
 * Consumers must not treat a caller-supplied instance as an authority token. */
export interface CertifiedResultSnapshot {
  readonly result: Eligible;
  readonly completedAtMs: number;
  readonly provenanceSeal: string;
  readonly subgameScores: readonly Readonly<{ordinal:number;score:number}>[];
}

function exactNonNegative(value:unknown): number|null {
  if(typeof value!=='number' && (typeof value!=='string'||!/^\d+$/.test(value))) return null;
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>=0?n:null;
}

/** Verify the existing v3 HMAC, current evidence digest AND result projections.
 * Rows are from the server-owned query; never take them from a request. */
export function decodeCertifiedResultSnapshot(
  row:Record<string,unknown>,policy:CertificateKeyPolicy,keyId:string,
):CertifiedResultSnapshot|null {
  if(row.certificate_version!==3||row.key_id!==keyId||row.digest!==row.evidence_digest) return null;
  const certificate=decodeStoredCertificate({...row,certificate_version:2,key_id:'prototype-v1'});
  if(!certificate || !policy.verify(keyId,rotationPayload(certificate.evidence,certificate.result),certificate.seal)) return null;
  const result=certificate.result;
  if(row.completion_player_id!==result.playerId||row.completion_utc_date!==result.originalUtcDate||
    String(row.completion_revision)!==String(result.revision)||
    typeof row.provenance_seal!=='string'||!HEX.test(row.provenance_seal))return null;
  const completedAtMs=exactNonNegative(row.completed_at_ms);
  if(completedAtMs===null || !Array.isArray(row.subgame_scores)||row.subgame_scores.length!==6)return null;
  const games:{ordinal:number;score:number}[]=[];
  for(const [i,entry] of row.subgame_scores.entries()){
    if(!Array.isArray(entry)||entry.length!==2||entry[0]!==i+1)return null;
    const score=exactNonNegative(entry[1]);
    if(score===null)return null;
    games.push(Object.freeze({ordinal:i+1,score}));
  }
  const easy=games.slice(0,3).reduce((sum,g)=>sum+g.score,0);
  const medium=games.slice(3,5).reduce((sum,g)=>sum+g.score,0);
  const hard=games[5]!.score;
  if(easy!==result.easy||medium!==result.medium||hard!==result.hard||
     !Number.isSafeInteger(easy+medium+hard)||easy+medium+hard!==result.all)return null;
  return Object.freeze({result:Object.freeze(result),completedAtMs,provenanceSeal:row.provenance_seal,
    subgameScores:Object.freeze(games)});
}
