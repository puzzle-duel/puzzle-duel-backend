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

// Read the board and all season metadata in one statement snapshot. Even
// during concurrent publication, tier/count/revision and the 20 rows agree.
function indexedSummitSql(mode: "legacy"|"header"|"full"):string{return `
  WITH season AS MATERIALIZED (
    SELECT season_id,week_start,state FROM league_season
    ORDER BY week_start DESC LIMIT 1
  ), meta AS MATERIALIZED (
    SELECT s.season_id,s.week_start,s.state,t.tier_index,t.league_id AS summit_league_id,
      t.division AS summit_division,t.eligible_count,t.revision,highest.tier_index AS actual_tier
      FROM season s LEFT JOIN league_summit_tier t USING(season_id)
      LEFT JOIN LATERAL (
        SELECT tier_index FROM league_weekly_score_projection
         WHERE season_id=s.season_id AND series_count>0
         ORDER BY tier_index DESC LIMIT 1
      ) highest ON TRUE
  ), prefix AS MATERIALIZED (
    SELECT w.*,s.week_start FROM meta s
    CROSS JOIN LATERAL (
      SELECT season_id,player_id,group_id,tier_index,total_score,series_count
        FROM league_weekly_score_projection
       WHERE season_id=s.season_id AND tier_index=s.tier_index AND series_count>0
       ORDER BY total_score DESC,player_id ASC LIMIT $1
    ) w
  ), board AS MATERIALIZED (
    SELECT t.player_id,m.league_id,m.division,t.total_score,t.series_count
      ${mode==="legacy"?"":",v.revision::text AS evidence_revision"}
      ${mode==="header"?"":",e.evidence"}
      FROM prefix t
      JOIN LATERAL (
        SELECT league_id,division FROM league_player_membership m
        WHERE (m.season_id,m.player_id,m.group_id,m.tier_index)
          =(t.season_id,t.player_id,t.group_id,t.tier_index) LIMIT 1
      ) m ON TRUE
      ${mode==="legacy"?"":"LEFT JOIN league_evidence_revision v ON (v.week_start,v.player_id)=(t.week_start,t.player_id)"}
      ${mode==="header"?"":`CROSS JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'series_id',p.series_id::text,'projection_digest',p.projection_digest,
          'score_all',p.score_all::text,'provenance_seal',p.provenance_seal,
          'original_utc_date',to_char(p.original_utc_date,'YYYY-MM-DD'),
          'player_id',p.player_id
        ) ORDER BY p.original_utc_date),'[]'::jsonb) AS evidence
        FROM league_verified_score_projection p
        WHERE p.week_start=t.week_start AND p.player_id=t.player_id
      ) e`}
  )
  SELECT meta.season_id,to_char(meta.week_start,'YYYY-MM-DD') AS week_start,meta.state,
    meta.tier_index,meta.summit_league_id,meta.summit_division,meta.eligible_count,meta.revision,
    meta.actual_tier,board.*
    FROM meta LEFT JOIN board ON TRUE
   ORDER BY board.total_score DESC NULLS LAST,board.player_id ASC
`;}
export const SUMMIT_INDEXED_SEASON_SQL=indexedSummitSql("legacy");
export const SUMMIT_REVISION_HEADER_SQL=indexedSummitSql("header");
export const SUMMIT_REVISION_FULL_SQL=indexedSummitSql("full");

export class SummitProjectionIntegrityError extends Error{
  constructor(){super('PROJECTION_TAMPERED');}
}

export async function readSummitTop20(db:Queryable,input:{seasonId:string;tierIndex:number;weekStart:string;playerId:string},digest:Digest){
  const result=await db.query(SUMMIT_TOP20_SQL,[input.seasonId,input.tierIndex,SUMMIT_LIMIT,input.weekStart]);
  return parseSummitRows(result.rows,input.playerId,digest);
}

export function parseSummitRows(rows:readonly Row[],viewerId:string,digest:Digest){
  if(rows.length>SUMMIT_LIMIT)throw new SummitProjectionIntegrityError();
  for(const row of rows)validateLeagueEvidence(row,digest,false);
  return rankValidatedSummitRows(rows,viewerId);
}

/** Caller must first prove exact evidence or match its transactional revision. */
export function rankValidatedSummitRows(rows:readonly Row[],viewerId:string){
  if(rows.length>SUMMIT_LIMIT)throw new SummitProjectionIntegrityError();
  let previousScore:number|undefined,rank=0;
  const seen=new Set<string>();
  return rows.map((row,index)=>{
    const playerId=String(row.player_id),score=Number(row.total_score),count=Number(row.series_count);
    if(seen.has(playerId)||!Number.isSafeInteger(score)||score<0||
        !Number.isSafeInteger(count)||count<1||count>7||(previousScore!==undefined&&score>previousScore))
      throw new SummitProjectionIntegrityError();
    seen.add(playerId);
    // The first 20 are a complete prefix of the ordered board. There cannot
    // be a higher scored player outside that prefix, even at a tied boundary.
    if(score!==previousScore)rank=index+1;
    previousScore=score;
    return {playerId,score,rank,displayPosition:rank,self:playerId===viewerId,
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

// One snapshot for current season, owned group, bounded group board and
// final movement. The app enriches identity/privacy separately per viewer.
function ownedGroupSql(mode: "legacy"|"header"|"full"):string{return `
 WITH season AS MATERIALIZED (
   SELECT season_id,week_start,state FROM league_season ORDER BY week_start DESC LIMIT 1
 ), owned AS MATERIALIZED (
   SELECT s.*,m.group_id,m.tier_index,m.league_id,m.division,
     CASE WHEN r.player_id IS NULL THEN NULL ELSE jsonb_build_object(
       'zone',r.zone,'movement_kind',r.movement_kind,'from_tier_index',r.from_tier_index,
       'to_tier_index',r.to_tier_index,'competition_rank',r.competition_rank,'weekly_score',r.weekly_score::text
     ) END AS final_result
     FROM season s LEFT JOIN league_player_membership m ON m.season_id=s.season_id AND m.player_id=$1
     LEFT JOIN league_season_result r ON r.season_id=s.season_id AND r.player_id=m.player_id
 ), members AS MATERIALIZED (
   SELECT m.*,s.week_start FROM owned s
   CROSS JOIN LATERAL (
     SELECT m.player_id,COALESCE(w.total_score,0)::bigint AS total_score,
       COALESCE(w.series_count,0)::int AS series_count
       FROM league_player_membership m LEFT JOIN league_weekly_score_projection w
        ON (w.season_id,w.player_id)=(m.season_id,m.player_id)
       WHERE m.season_id=s.season_id AND m.group_id=s.group_id
       ORDER BY COALESCE(w.total_score,0) DESC,m.player_id ASC LIMIT $2
   ) m
 ), board AS MATERIALIZED (
   SELECT m.player_id,m.total_score,m.series_count
    ${mode==="legacy"?"":",v.revision::text AS evidence_revision"}
    ${mode==="header"?"":",e.evidence"} FROM members m
    ${mode==="legacy"?"":"LEFT JOIN league_evidence_revision v ON (v.week_start,v.player_id)=(m.week_start,m.player_id)"}
   ${mode==="header"?"":`CROSS JOIN LATERAL (
     SELECT COALESCE(jsonb_agg(jsonb_build_object(
       'series_id',p.series_id::text,'projection_digest',p.projection_digest,
       'score_all',p.score_all::text,'provenance_seal',p.provenance_seal,
       'original_utc_date',to_char(p.original_utc_date,'YYYY-MM-DD'),'player_id',p.player_id
     ) ORDER BY p.original_utc_date),'[]'::jsonb) AS evidence
     FROM league_verified_score_projection p WHERE p.week_start=m.week_start AND p.player_id=m.player_id
   ) e`}
 )
 SELECT owned.season_id,to_char(owned.week_start,'YYYY-MM-DD') AS week_start,
   owned.state,owned.group_id,owned.tier_index,owned.league_id,owned.division,owned.final_result,board.*
 FROM owned LEFT JOIN board ON TRUE ORDER BY board.total_score DESC NULLS LAST,board.player_id ASC
`;}
export const LEAGUE_OWNED_GROUP_SQL=ownedGroupSql("legacy");
export const LEAGUE_GROUP_REVISION_HEADER_SQL=ownedGroupSql("header");
export const LEAGUE_GROUP_REVISION_FULL_SQL=ownedGroupSql("full");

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

