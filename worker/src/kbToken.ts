import {marketRead,isKbGatewayFailure,type MarketEgress} from './kbAccountRead'
/**
 * KB OAuth token cache: a token is reused for up to 23 hours or its shorter reported lifetime by requests
 * routed to the same Cloudflare Worker isolate. It is NEVER returned to browsers,
 * written to assets, or stored in localStorage. New isolates can reuse the shared encrypted D1 cache.
 */
export type KbCredentials = {
  KB_APP_KEY?: string
  KB_APP_SECRET?: string
  KB_BASE_URL?: string
  KB_MARKET_EGRESS?: MarketEgress // Seoul route; asked for the token before the direct one
  PAPER_DB?: any // optional shared encrypted OAuth token cache
}

type CachedToken = { token: string; key: string; expiresAt: number; checkedAt?: number; shared?: { fingerprint:string; nonce:string } }
let cached: CachedToken | null = null
const SHARED_RECHECK_MS = 5*60_000
let inflight: Promise<string> | null = null
let inflightKey = ''
let rejectedToken: string | null = null
let recentFailure: { key: string; until: number; error: KbAuthError } | null = null

/** Today's issuance record for the live screen. Fixed texts only: never a token, key or KB response body. */
export type KbTokenLog = { day: string; issuedAt: string | null; failures: number; failedAt: string | null; reason: string | null }
const kstDay=(at=Date.now())=>new Date(at+9*3600_000).toISOString().slice(0,10)
const kstClock=(at:string)=>new Date(Date.parse(at)+9*3600_000).toISOString().slice(11,16)
async function recordIssue(env:KbCredentials,reason:string|null){
 if(!env.PAPER_DB)return
 const now=new Date().toISOString()
 try{
  await env.PAPER_DB.prepare(`INSERT INTO kb_oauth_issue_log(id,day,issued_at,failures,failed_at,reason) VALUES(1,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
    issued_at=COALESCE(excluded.issued_at,CASE WHEN kb_oauth_issue_log.day=excluded.day THEN kb_oauth_issue_log.issued_at END),
    failures=excluded.failures+CASE WHEN kb_oauth_issue_log.day=excluded.day THEN kb_oauth_issue_log.failures ELSE 0 END,
    failed_at=COALESCE(excluded.failed_at,CASE WHEN kb_oauth_issue_log.day=excluded.day THEN kb_oauth_issue_log.failed_at END),
    reason=COALESCE(excluded.reason,CASE WHEN kb_oauth_issue_log.day=excluded.day THEN kb_oauth_issue_log.reason END),
    day=excluded.day`)
    .bind(kstDay(),reason?null:now,reason?1:0,reason?now:null,reason).run()
 }catch{/* A missing record must never block authentication. */}
}
export async function readKbTokenLog(db:any):Promise<KbTokenLog|null>{
 try{
  const row=await db.prepare('SELECT day,issued_at,failures,failed_at,reason FROM kb_oauth_issue_log WHERE id=1').first()
  return row&&row.day===kstDay()?{day:row.day,issuedAt:row.issued_at??null,failures:Number(row.failures)||0,
   failedAt:row.failed_at??null,reason:row.reason??null}:null
 }catch{return null}
}

// A fresh Cloudflare isolate used to contact KB OAuth for every first request.
// Store only AES-GCM encrypted access tokens in the existing server-side D1.
// Encryption uses the KB app secret already held by Workers; D1 alone cannot
// decrypt or expose the token. A failed/unavailable D1 never disables OAuth.
const bytesToB64=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes))
const b64ToBytes=(value:string)=>Uint8Array.from(atob(value),char=>char.charCodeAt(0))
async function sharedCrypto(env:KbCredentials,version='v2'){
 const material=new TextEncoder().encode('kb-ai-trader:oauth:'+version+'\n'+env.KB_APP_KEY+'\n'+env.KB_APP_SECRET+'\n'+kbBaseUrl(env))
 const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',material))
 const aes=await crypto.subtle.importKey('raw',digest,'AES-GCM',false,['encrypt','decrypt'])
 return {aes,fingerprint:bytesToB64(digest)}
}
async function loadSharedToken(env:KbCredentials,key:string):Promise<string|null>{
 if(!env.PAPER_DB)return null
 try{
  const row=await env.PAPER_DB.prepare('SELECT key_fingerprint,nonce_b64,token_b64,expires_at FROM kb_oauth_token_cache WHERE id=1').first()
  if(!row||typeof row.expires_at!=='number'||row.expires_at<=Date.now()+30_000||
     typeof row.key_fingerprint!=='string'||typeof row.nonce_b64!=='string'||typeof row.token_b64!=='string')return null
  let keyMaterial=await sharedCrypto(env)
  let expiresAt=row.expires_at
  if(row.key_fingerprint!==keyMaterial.fingerprint){
   // V1 bounded reuse at 24 hours. Shorten its stored deadline by an hour
   // so a legacy token cannot exceed the revised 23-hour cap.
   expiresAt-=60*60*1000
   if(expiresAt<=Date.now()+30_000)return null
   keyMaterial=await sharedCrypto(env,'v1')
   if(row.key_fingerprint!==keyMaterial.fingerprint)return null
  }
  const {aes,fingerprint}=keyMaterial
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64ToBytes(row.nonce_b64)},aes,b64ToBytes(row.token_b64))
  const token=new TextDecoder().decode(plain)
  if(!token||token===rejectedToken)return null
  cached={key,token,expiresAt,checkedAt:Date.now(),shared:{fingerprint,nonce:row.nonce_b64}}
  return token
 }catch{return null}
}
async function saveSharedToken(env:KbCredentials,token:string,expiresAt:number):Promise<CachedToken['shared']>{
 if(!env.PAPER_DB)return
 try{
  const {aes,fingerprint}=await sharedCrypto(env)
  const nonce=crypto.getRandomValues(new Uint8Array(12))
  const payload=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce},aes,new TextEncoder().encode(token)))
  const nonce64=bytesToB64(nonce)
  await env.PAPER_DB.prepare(`INSERT INTO kb_oauth_token_cache(id,key_fingerprint,nonce_b64,token_b64,expires_at)
    VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    key_fingerprint=excluded.key_fingerprint,nonce_b64=excluded.nonce_b64,
    token_b64=excluded.token_b64,expires_at=excluded.expires_at`)
    .bind(fingerprint,nonce64,bytesToB64(payload),expiresAt).run()
  return {fingerprint,nonce:nonce64}
 }catch{/* Never fail a successful KB authentication due to D1. */}
}


export class KbAuthError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly rateLimited = false, readonly upstreamStatus?: number) {
    super(message)
    this.name = 'KbAuthError'
  }
}

export const kbBaseUrl = (env: KbCredentials): string =>
  (env.KB_BASE_URL || 'https://developer.kbsec.com:32484').replace(/\/$/, '')

export function clearKbAccessToken(token: string): void {
  if (cached?.token !== token) return
  rejectedToken = token
  cached = null
}

// Only an explicit HTTP 401 can revoke the shared copy. The nonce condition
// protects a newer token saved by a concurrent invocation.
export async function revokeKbAccessToken(env: KbCredentials, token: string): Promise<void> {
  const current = cached?.token === token ? cached : null
  clearKbAccessToken(token)
  if (!current?.shared || !env.PAPER_DB) return
  try {
    await env.PAPER_DB.prepare('DELETE FROM kb_oauth_token_cache WHERE id=1 AND key_fingerprint=? AND nonce_b64=?')
      .bind(current.shared.fingerprint,current.shared.nonce).run()
  } catch { /* The local rejection still prevents reuse in this isolate. */ }
}

// The Korean opening window is on the previous UTC date.
export function isKbOpeningWarmup(scheduledAt:Date,now:Date):boolean {
  const scheduled=scheduledAt.getTime(), actual=now.getTime()
  return scheduledAt.getUTCDay()<=4 && scheduledAt.getUTCHours()===23 &&
    scheduledAt.getUTCMinutes()>=50 &&
    actual>=scheduled && actual-scheduled<120_000 &&
    now.getUTCHours()===23
}

/** One token request over both routes. KB answers with the token that is still valid and its remaining
 * lifetime, so asking early never moves the expiry. */
async function requestKbToken(env:KbCredentials,timeoutMs:number):Promise<{token:string;lifetime:number;reported:boolean}>{
  const requestId=crypto.randomUUID()
  let response: Response | undefined
  // The direct Cloudflare-KB path hung for over an hour on 2026-12-28 while KB itself was up,
  // so the Seoul route goes first. A gateway or transport failure is retried once on the direct
  // route. The whole attempt sequence is shared by concurrent callers.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await marketRead(kbBaseUrl(env) + '/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dataHeader: { ipAddr: '127.0.0.1', macAddr: '00:00:00:00:00:00' },
          dataBody: { appKey: env.KB_APP_KEY, appSecret: env.KB_APP_SECRET, grantType: 'client_credentials' },
        }),
      },{requestId,attempt:attempt+1},timeoutMs,env.KB_MARKET_EGRESS)
      // 404: the Seoul Worker does not allow the token path yet.
      if (attempt === 0 && (response.status === 522 ||
          (env.KB_MARKET_EGRESS && (response.status === 404 || isKbGatewayFailure(response.status))))) {
        await response.body?.cancel().catch(() => {})
        await new Promise(resolve => setTimeout(resolve, 400))
        continue
      }
      break
    } catch (error) {
      if (attempt === 0) {
        await new Promise(resolve => setTimeout(resolve, 400))
        continue
      }
      const reason = error instanceof Error && error.name === 'TimeoutError' ? '응답 시간 초과' : '네트워크 연결 실패'
      throw new KbAuthError('KB 인증 서버 '+reason+' (재시도 2회 실패)', 502)
    }
  }
  if (!response) throw new KbAuthError('KB 인증 서버 응답 없음', 502)
  if (!response.ok) {
    const status = response.status
    await response.body?.cancel().catch(() => {})
    throw new KbAuthError('KB 토큰 발급 실패 (HTTP ' + status + ')',
      status === 429 ? 429 : 502, status === 429, status)
  }
  let data: any
  try { data = await response.json() } catch { throw new KbAuthError('KB 인증 응답 형식 오류', 502) }
  const token = data?.dataBody?.access_token
  if (typeof token !== 'string' || token.length === 0)
    throw new KbAuthError('KB 토큰 발급 실패 (HTTP 200)', 502)
  const reported = Number(data?.dataBody?.expires_in ?? data?.expires_in)
  // Honor explicit expiry. If absent, conservatively reuse for only 5 minutes.
  const lifetime = Number.isFinite(reported) && reported > 0 ? reported : 300
  return {token,lifetime,reported:lifetime===reported}
}

// Opening warmup needs a token that covers the close reconciliation at 15:35 KST.
// Normal quote/account/order callers keep the original expiry and reuse policy.
// holdFailureMs lets the later KB reads of the same server run reuse one failed attempt
// instead of each asking KB again.
export async function getKbAccessToken(env: KbCredentials, minimumValidUntil=0,
  {timeoutMs=12_000,holdFailureMs=0}: {timeoutMs?:number;holdFailureMs?:number} = {}): Promise<string> {
  if (!env.KB_APP_KEY || !env.KB_APP_SECRET) throw new KbAuthError('KB 인증키가 없습니다.', 503)
  const key = env.KB_APP_KEY + '\n' + kbBaseUrl(env)
  // The token can be replaced after the close, so an isolate follows the shared copy instead of trusting its own for hours.
  if (cached?.key === key && Date.now() < cached.expiresAt && env.PAPER_DB && Date.now()-(cached.checkedAt??0) >= SHARED_RECHECK_MS) {
    cached.checkedAt = Date.now()
    await loadSharedToken(env, key)
  }
  if (cached?.key === key && Date.now() < cached.expiresAt && cached.expiresAt >= minimumValidUntil) return cached.token
  if (inflight?.then && inflightKey === key) return inflight
  const load = async (): Promise<string> => {
    const shared=await loadSharedToken(env,key)
    if(shared && cached?.key===key && cached.expiresAt>=minimumValidUntil)return shared
    if(recentFailure?.key===key&&Date.now()<recentFailure.until)throw recentFailure.error
    // Cross-isolate lease: wait briefly for the issuer's encrypted result.
    // Older/missing schema or a D1 failure preserves the original fallback.
    const db=env.PAPER_DB
    const owner=crypto.randomUUID()
    let scope:string|undefined,ownsLease=false
    if(db){
      try{
        scope=bytesToB64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['oauth-lease',env.KB_APP_KEY,kbBaseUrl(env)])))))
        for(let n=0;n<5;n++){
          const at=Date.now()
          const claim=await db.prepare("INSERT INTO kb_oauth_issue_lease(scope,owner,expires_at) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE kb_oauth_issue_lease.expires_at<=?")
            .bind(scope,owner,at+45_000,at).run()
          if(Number(claim?.meta?.changes)===1){ownsLease=true;break}
          await new Promise(resolve=>setTimeout(resolve,500))
          const ready=await loadSharedToken(env,key)
          if(ready&&cached?.key===key&&cached.expiresAt>=minimumValidUntil)return ready
        }
        if(!ownsLease){
          const log=await readKbTokenLog(db)
          throw new KbAuthError('다른 서버의 KB 토큰 발급 진행 중 · 다음 조회에서 재사용'+
            (log?.reason&&log.failedAt&&(!log.issuedAt||log.failedAt>log.issuedAt)?' · 직전 실패 '+kstClock(log.failedAt)+' '+log.reason:''),503)
        }
      }catch(error){
        if(error instanceof KbAuthError)throw error
        scope=undefined
      }
    }
    try{
    if(ownsLease){
      const ready=await loadSharedToken(env,key)
      if(ready&&cached?.key===key&&cached.expiresAt>=minimumValidUntil)return ready
    }
    const {token,lifetime}=await requestKbToken(env,timeoutMs)
    const expiresAt=Date.now() + Math.min(23 * 60 * 60, Math.max(1, lifetime - 60)) * 1000
    const entry:CachedToken = { token, key, expiresAt, checkedAt: Date.now() }
    entry.shared = await saveSharedToken(env,token,expiresAt)
    cached = entry
    rejectedToken=null
    recentFailure=null
    await recordIssue(env,null)
    return token
    }catch(error){
      if(error instanceof KbAuthError){
        if(holdFailureMs>0)recentFailure={key,until:Date.now()+holdFailureMs,error}
        await recordIssue(env,error.message)
      }
      throw error
    }finally{
      if(ownsLease&&scope)try{
        await db.prepare('DELETE FROM kb_oauth_issue_lease WHERE scope=? AND owner=?').bind(scope,owner).run()
      }catch{/* Lease expires automatically. */}
    }
  }
  const promise = load()
  inflight = promise
  inflightKey = key
  try {
    return await promise
  } finally {
    if (inflight === promise) { inflight = null; inflightKey = '' }
  }
}

// Two attempts of 20 s still end inside the 45 s issue lease and before the next minute's run.
const KB_TOKEN_SERVER_TIMEOUT_MS=20_000

/** During market hours: retry a missing token every minute, not only when a scan is due. */
export async function ensureKbToken(env:KbCredentials):Promise<boolean>{
  try{await getKbAccessToken(env,0,{timeoutMs:KB_TOKEN_SERVER_TIMEOUT_MS,holdFailureMs:15_000});return true}
  catch{return false}
}

// Return metadata only; a warmup is ready only if its token covers the session
// and is available in the encrypted shared cache for a different Worker isolate.
export async function prepareKbOpeningToken(env:KbCredentials, now=new Date()) {
  const closeKst=new Date(now.getTime()+9*3600_000)
  closeKst.setUTCHours(15,35,0,0)
  const minimumValidUntil=closeKst.getTime()-9*3600_000
  const token=await getKbAccessToken(env,minimumValidUntil,{timeoutMs:KB_TOKEN_SERVER_TIMEOUT_MS})
  const entry=cached
  if(!entry || entry.token!==token || entry.key!==env.KB_APP_KEY+'\n'+kbBaseUrl(env))
    throw new KbAuthError('장 시작 전 토큰 상태 확인 실패',502)
  // Do not discard a still-valid token if an early renewal failed. A token
  // returned by KB with a genuinely short lifetime may still serve normal reads.
  if(entry.expiresAt<minimumValidUntil)
    return {ready:false,reason:'short_lifetime',expiresAt:entry.expiresAt}
  if(!entry.shared && env.PAPER_DB)
    entry.shared=await saveSharedToken(env,entry.token,entry.expiresAt)
  return {ready:!!entry.shared,reason:entry.shared?'ready':'shared_cache_unavailable',expiresAt:entry.expiresAt}
}

const KST_MS=9*3600_000,DAY_MS=24*3600_000
/** True when a token that expires at this moment would run out during the next weekday's session,
 * or too late in the pre-open window for a renewal before the open. */
export function expiresDuringNextSession(expiresAt:number,now=new Date()):boolean{
  const next=new Date(now.getTime()+KST_MS+DAY_MS)
  if(next.getUTCDay()===0||next.getUTCDay()===6)return false // It lapses over the weekend anyway.
  const midnight=Date.UTC(next.getUTCFullYear(),next.getUTCMonth(),next.getUTCDate())-KST_MS
  return expiresAt>midnight+(8*60+57)*60_000&&expiresAt<midnight+(15*60+35)*60_000
}

export function isKbTokenRealign(scheduledAt:Date,now:Date):boolean{
  const at=new Date(scheduledAt.getTime()+KST_MS)
  return at.getUTCDay()>=1&&at.getUTCDay()<=5&&at.getUTCHours()===15&&[40,45].includes(at.getUTCMinutes())&&
    now.getTime()>=scheduledAt.getTime()&&now.getTime()-scheduledAt.getTime()<120_000
}

// KB's published samples do not show this body, so the likely token fields are tried in turn.
async function revokeAtKb(env:KbCredentials,token:string):Promise<boolean>{
  for(const field of ['token','accessToken','access_token'])try{
    const init={method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      dataHeader:{ipAddr:'127.0.0.1',macAddr:'00:00:00:00:00:00'},
      dataBody:{appKey:env.KB_APP_KEY,appSecret:env.KB_APP_SECRET,[field]:token}})}
    const response=await marketRead(kbBaseUrl(env)+'/oauth2/revoke',init,{requestId:crypto.randomUUID(),attempt:1},10_000,env.KB_MARKET_EGRESS)
    const reply:any=await response.json().catch(()=>null)
    if(response.ok&&reply&&reply.dataHeader?.processFlag!=='B')return true
  }catch{/* The next request shows whether the old token is really gone. */}
  return false
}

/** After the close: replaces a token that would otherwise expire while the market is open tomorrow. */
export async function realignKbToken(env:KbCredentials,now=new Date()):Promise<'kept'|'replaced'|'unchanged'|'lost'>{
  if(!env.KB_APP_KEY||!env.KB_APP_SECRET||!env.PAPER_DB)return 'kept'
  const key=env.KB_APP_KEY+'\n'+kbBaseUrl(env)
  const store=async(token:string,lifetime:number)=>{
    const expiresAt=Date.now()+Math.min(23*60*60,Math.max(1,lifetime-60))*1000
    const shared=await saveSharedToken(env,token,expiresAt)
    cached={token,key,expiresAt,checkedAt:Date.now(),shared}
  }
  const old=await requestKbToken(env,KB_TOKEN_SERVER_TIMEOUT_MS)
  if(!old.reported)return 'kept'
  await store(old.token,old.lifetime)
  if(!expiresDuringNextSession(Date.now()+old.lifetime*1000,now))return 'kept'
  await revokeAtKb(env,old.token)
  let next:Awaited<ReturnType<typeof requestKbToken>>
  try{next=await requestKbToken(env,KB_TOKEN_SERVER_TIMEOUT_MS)}
  catch(error){
    // The old token may be dead. Drop it so that every later caller asks for a new one.
    await revokeKbAccessToken(env,old.token)
    await recordIssue(env,error instanceof KbAuthError?error.message:'KB 토큰 교체 실패')
    return 'lost'
  }
  if(next.token===old.token)return 'unchanged'
  await store(next.token,next.lifetime)
  await recordIssue(env,null)
  return 'replaced'
}
