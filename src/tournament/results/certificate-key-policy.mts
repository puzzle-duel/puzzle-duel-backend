/** Dormant PZD-66 key policy for the next certificate format.
 * No environment reads, DB writes, secret logging or runtime activation.
 * Key IDs are immutable identities, not aliases for changing secret bytes.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

type KeyState = 'active' | 'retired' | 'revoked';
export type CertificateKeyConfig = Readonly<{id:string;state:KeyState;secretHex?:string}>;
const KEY_ID=/^cert-v[1-9][0-9]{0,8}$/;
const SECRET=/^[0-9a-f]{64}$/;
const SIGNATURE=/^[0-9a-f]{64}$/;

export class CertificateKeyPolicy {
  readonly #keys=new Map<string,{state:KeyState;secret?:Buffer}>();
  readonly #activeId:string;
  constructor(config:readonly CertificateKeyConfig[], provenanceSecret:string){
    if(typeof provenanceSecret!=='string'||Buffer.byteLength(provenanceSecret,'utf8')<32||
      !Array.isArray(config)||config.length<1||config.length>32)throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
    const active:string[]=[];
    const seenSecrets=new Set<string>();
    for(const item of config){
      if(!item||typeof item.id!=='string'||!KEY_ID.test(item.id)||this.#keys.has(item.id)||
        !['active','retired','revoked'].includes(item.state))throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
      if(item.state==='revoked'){
        if(item.secretHex!==undefined)throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
        this.#keys.set(item.id,{state:item.state});
        continue;
      }
      if(typeof item.secretHex!=='string'||!SECRET.test(item.secretHex)||seenSecrets.has(item.secretHex))
        throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
      const secret=Buffer.from(item.secretHex,'hex');
      if(secret.equals(Buffer.from(provenanceSecret,'utf8'))||item.secretHex===provenanceSecret)
        throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
      seenSecrets.add(item.secretHex);
      this.#keys.set(item.id,{state:item.state,secret});
      if(item.state==='active')active.push(item.id);
    }
    if(active.length!==1)throw new Error('CERTIFICATE_KEY_CONFIG_INVALID');
    this.#activeId=active[0]!;
  }
  get activeKeyId():string{return this.#activeId;}
  // No public signing primitive: the actual issuer must remain private to
  // the replay-authorized publication module when this policy is integrated.
  canIssueWith(id:string):boolean{return id===this.#activeId;}
  canVerifyWith(id:string):boolean{
    const k=this.#keys.get(id);
    return k!==undefined&&k.state!=='revoked'&&k.secret!==undefined;
  }
  /** Domain-separated verification only; never try a second key. */
  verify(id:string,payload:string,signature:string):boolean{
    const k=this.#keys.get(id);
    if(!k||k.state==='revoked'||!k.secret||typeof payload!=='string'||
       typeof signature!=='string'||!SIGNATURE.test(signature))return false;
    const expected=createHmac('sha256',k.secret).update(JSON.stringify(['pzd-certificate-key-policy-v1',id,payload]),'utf8').digest();
    return timingSafeEqual(expected,Buffer.from(signature,'hex'));
  }
}
