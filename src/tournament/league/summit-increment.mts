/** The open-season writer holds its existing league_season row lock.
 * Membership is pinned for the season; verified daily projections append.
 * A missing summary may be repaired from the canonical tables ONCE; ordinary
 * results and retries never scan other players. */
export type SummitTierState=Readonly<{tierIndex:number;leagueId:string;division:number;eligibleCount:number}>;
export type SummitPlayerChange=Readonly<{tierIndex:number;leagueId:string;division:number;beforeCount:number;afterCount:number;changed:boolean}>;
type Outcome=Readonly<{kind:'repair'}>|Readonly<{kind:'unchanged'}>|Readonly<{kind:'update';tier:SummitTierState}>;
export function nextSummitTier(current:SummitTierState|null,change:SummitPlayerChange):Outcome{
  const valid=(n:number)=>Number.isSafeInteger(n)&&n>=0;
  if(!valid(change.tierIndex)||!valid(change.division)||!valid(change.beforeCount)||!valid(change.afterCount)||
     change.beforeCount>7||change.afterCount>7||change.afterCount<change.beforeCount||change.afterCount===0||
     (current&&(!valid(current.eligibleCount)||current.eligibleCount===0||!valid(current.tierIndex)||!valid(current.division))))
    throw new Error('SUMMIT_PROJECTION_INCONSISTENT');
  if(!current)return {kind:'repair'};
  // Membership is immutable within this season. A score update in a lower
  // tier changes neither the Summit population nor the displayed ranking.
  if(change.tierIndex<current.tierIndex)return {kind:'unchanged'};
  if(change.tierIndex>current.tierIndex){
    // If the player was already eligible in this tier, metadata is corrupt;
    // do not invent a count or silently trust the earlier lower tier.
    if(change.beforeCount!==0)return {kind:'repair'};
    return {kind:'update',tier:{tierIndex:change.tierIndex,leagueId:change.leagueId,division:change.division,eligibleCount:1}};
  }
  if(change.leagueId!==current.leagueId||change.division!==current.division)throw new Error('SUMMIT_PROJECTION_INCONSISTENT');
  if(change.beforeCount!==0&&!change.changed)return {kind:'unchanged'};
  const eligibleCount=current.eligibleCount+(change.beforeCount===0?1:0);
  if(!Number.isSafeInteger(eligibleCount))throw new Error('SUMMIT_PROJECTION_INCONSISTENT');
  return {kind:'update',tier:{...current,eligibleCount}};
}
