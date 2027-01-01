/** Fixed, global Top 20 within the highest eligible tier. No paging,
 * lower-tier fill, or per-competitor COUNT query. */
export const SUMMIT_LIMIT=20;
type Row=Record<string,unknown>;
type Queryable={query(text:string,params?:readonly unknown[]):Promise<{rows:Row[]}>};
type Digest=(input:{seriesId:string;playerId:string;originalUtcDate:string;scoreAll:number;provenanceSeal:string})=>string;

// Take the top 20 before joining the weekly evidence. Only those players'
// existing integrity evidence is checked, within the same SQL snapshot.
export const SUMMIT_TOP20_SQL=`
  WITH top AS MATERIALIZED (
    SELECT m.player_id,m.league_id,m.division,w.total_score,w.series_count
      FROM league_player_membership m
      JOIN league_weekly_score_projection w
        ON w.season_id=m.season_id AND w.player_id=m.player_id
     WHERE m.season_id=$1 AND m.tier_index=$2 AND w.series_count>0
     ORDER BY w.total_score DESC,m.player_id ASC
     LIMIT $3
  )
  SELECT t.player_id,t.league_id,t.division,t.total_score,t.series_count,
         COALESCE(jsonb_agg(jsonb_build_object(
           'series_id',p.series_id::text,'projection_digest',p.projection_digest,
           'score_all',p.score_all::text,'provenance_seal',p.provenance_seal,
           'original_utc_date',to_char(p.original_utc_date,'YYYY-MM-DD'),
           'player_id',p.player_id
         ) ORDER BY p.original_utc_date) FILTER (WHERE p.series_id IS NOT NULL),'[]'::jsonb) AS evidence
    FROM top t LEFT JOIN league_verified_score_projection p
      ON p.player_id=t.player_id AND p.week_start=$4::date
   GROUP BY t.player_id,t.league_id,t.division,t.total_score,t.series_count
   ORDER BY t.total_score DESC,t.player_id ASC
`;

export class SummitProjectionIntegrityError extends Error{
  constructor(){super('PROJECTION_TAMPERED');}
}

export async function readSummitTop20(db:Queryable,input:{seasonId:string;tierIndex:number;weekStart:string;playerId:string},digest:Digest){
  const result=await db.query(SUMMIT_TOP20_SQL,[input.seasonId,input.tierIndex,SUMMIT_LIMIT,input.weekStart]);
  if(result.rows.length>SUMMIT_LIMIT)throw new SummitProjectionIntegrityError();
  let previousScore:number|undefined,rank=0;
  const seen=new Set<string>();
  return result.rows.map((row,index)=>{
    const playerId=String(row.player_id),score=Number(row.total_score),count=Number(row.series_count);
    if(seen.has(playerId)||!Number.isSafeInteger(score)||score<0||
        !Number.isSafeInteger(count)||count<1||count>7||!Array.isArray(row.evidence)||
        row.evidence.length!==count||(previousScore!==undefined&&score>previousScore))
      throw new SummitProjectionIntegrityError();
    seen.add(playerId);
    validateLeagueEvidence(row,digest,false);
    // The first 20 are a complete prefix of the ordered board. There cannot
    // be a higher scored player outside that prefix, even at a tied boundary.
    if(score!==previousScore)rank=index+1;
    previousScore=score;
    return {playerId,score,rank,displayPosition:rank,self:playerId===input.playerId,
      leagueId:String(row.league_id),division:Number(row.division)};
  });
}

/** Same integrity contract for each displayed row. No trust in supplied score. */
export function validateLeagueEvidence(row:Row,digest:Digest,allowInactive:boolean):void{
  const playerId=String(row.player_id),score=Number(row.total_score),count=Number(row.series_count);
  if(!Number.isSafeInteger(score)||score<0||!Number.isSafeInteger(count)||count<(allowInactive?0:1)||count>7||
    !Array.isArray(row.evidence)||row.evidence.length!==count)throw new SummitProjectionIntegrityError();
    let recomputed=0;
    const seriesIds=new Set<string>();
    for(const item of row.evidence as Row[]){
      const seriesId=String(item.series_id),scoreAll=Number(item.score_all);
      if(seriesIds.has(seriesId)||String(item.player_id)!==playerId||!Number.isSafeInteger(scoreAll)||scoreAll<0||
        digest({seriesId,playerId,originalUtcDate:String(item.original_utc_date).slice(0,10),scoreAll,provenanceSeal:String(item.provenance_seal)})!==String(item.projection_digest))
        throw new SummitProjectionIntegrityError();
      seriesIds.add(seriesId);
      recomputed+=scoreAll;
    }
    if(recomputed!==score||!Number.isSafeInteger(recomputed))throw new SummitProjectionIntegrityError();

}

// Limit the group before joining at most seven verified days per member;
// one statement snapshot replaces N separate per-player SQL calls.
export const LEAGUE_GROUP_EVIDENCE_SQL=`
  WITH members AS MATERIALIZED (
    SELECT m.player_id,COALESCE(w.total_score,0)::bigint AS total_score,
      COALESCE(w.series_count,0)::int AS series_count
      FROM league_player_membership m LEFT JOIN league_weekly_score_projection w
        ON w.season_id=m.season_id AND w.player_id=m.player_id
     WHERE m.season_id=$1 AND m.group_id=$2
     ORDER BY COALESCE(w.total_score,0) DESC,m.player_id ASC
     LIMIT $3
  )
  SELECT m.player_id,m.total_score,m.series_count,
    COALESCE(jsonb_agg(jsonb_build_object(
      'series_id',p.series_id::text,'projection_digest',p.projection_digest,
      'score_all',p.score_all::text,'provenance_seal',p.provenance_seal,
      'original_utc_date',to_char(p.original_utc_date,'YYYY-MM-DD'),'player_id',p.player_id
    ) ORDER BY p.original_utc_date) FILTER (WHERE p.series_id IS NOT NULL),'[]'::jsonb) AS evidence
    FROM members m LEFT JOIN league_verified_score_projection p
      ON p.player_id=m.player_id AND p.week_start=$4::date
   GROUP BY m.player_id,m.total_score,m.series_count
   ORDER BY m.total_score DESC,m.player_id ASC
`;

export class LeagueGroupBoundError extends Error{
  constructor(){super('GROUP_BOUND_EXCEEDED');}
}
export async function readLeagueGroupEvidence(
  db:Queryable,input:{seasonId:string;groupId:string;weekStart:string;limit:number},digest:Digest
):Promise<{rows:Row[]}>{
  if(!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>20)throw new LeagueGroupBoundError();
  const {rows}=await db.query(LEAGUE_GROUP_EVIDENCE_SQL,[input.seasonId,input.groupId,input.limit+1,input.weekStart]);
  if(rows.length>input.limit)throw new LeagueGroupBoundError();
  const seen=new Set<string>();
  for(const row of rows){
    const playerId=String(row.player_id);
    if(seen.has(playerId))throw new SummitProjectionIntegrityError();
    seen.add(playerId);
    validateLeagueEvidence(row,digest,true);
  }
  return {rows};
}
