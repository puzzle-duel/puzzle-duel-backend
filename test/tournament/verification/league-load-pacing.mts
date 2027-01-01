/** Test traffic only. Preserve the real HTTP rate limiter (1000 per player
 * per minute in this isolated fixture). At most 600 measured reads per
 * rolling minute leaves headroom for that player's six-board ingress,
 * preflight reads and window overlap. No change to server policy. */
export const LEAGUE_LOAD_MIN_INTERVAL_MS = 100;
export class LeagueLoadPacer {
  readonly #lastStarted=new Map<string,number>();
  readonly #now:()=>number;
  readonly #sleep:(ms:number)=>Promise<void>;
  constructor(now:()=>number,sleep:(ms:number)=>Promise<void>){
    this.#now=now;this.#sleep=sleep;
  }
  async beforeRequest(playerId:string):Promise<number>{
    const started=this.#now();
    for(;;){
      const current=this.#now();
      const previous=this.#lastStarted.get(playerId);
      const delay=previous===undefined?0:previous+LEAGUE_LOAD_MIN_INTERVAL_MS-current;
      if(delay<=0){
        this.#lastStarted.set(playerId,current);
        return current-started;
      }
      // Round up fractional monotonic durations, and recalculate on wake.
      // Multiple lanes sharing a player still cannot reserve the same slot.
      await this.#sleep(Math.max(1,Math.ceil(delay)));
    }
  }
}
