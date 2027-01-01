/** Bounded computation cache, not an authorization/data cache.
 * Every hit must compare the exact freshly read DB bytes and binding fields.
 * Never serves a row if the DB lookup was absent/corrupt or owner was wrong. */
export type ExactPlanEvidence=Readonly<{key:string;manifestText:string;planBytes:Buffer;bindingIdentity:string;rowIdentity:string}>;
export class ExactCelestialPlanCache<T>{
  readonly #entries=new Map<string,{evidence:ExactPlanEvidence;value:T}>();
  readonly #limit:number;
  constructor(limit=48){
    if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new Error('CELESTIAL_CACHE_LIMIT_INVALID');
    this.#limit=limit;
  }
  resolve(evidence:ExactPlanEvidence,validate:()=>T):T{
    if(!Buffer.isBuffer(evidence.planBytes))throw new Error('CELESTIAL_PLAN_BINDING_INVALID');
    const entry=this.#entries.get(evidence.key);
    if(entry&&entry.evidence.manifestText===evidence.manifestText&&
      entry.evidence.bindingIdentity===evidence.bindingIdentity&&entry.evidence.rowIdentity===evidence.rowIdentity&&
      entry.evidence.planBytes.equals(evidence.planBytes)){
      this.#entries.delete(evidence.key);this.#entries.set(evidence.key,entry);
      return entry.value;
    }
    // Invalid changed bytes must not retain/reuse the older entry.
    this.#entries.delete(evidence.key);
    const value=validate();
    if(evidence.manifestText.length<=131_072&&evidence.planBytes.length<=65_536&&
      evidence.bindingIdentity.length<=32_768&&evidence.rowIdentity.length<=2_048&&evidence.key.length<=128){
      this.#entries.set(evidence.key,{evidence:{...evidence,planBytes:Buffer.from(evidence.planBytes)},value});
      if(this.#entries.size>this.#limit)this.#entries.delete(this.#entries.keys().next().value!);
    }
    return value;
  }
}
