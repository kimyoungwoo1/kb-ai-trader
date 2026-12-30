/** KB account READ-ONLY transport. Never reuse for orders or cancels. */
export type SafeAccountResult =
 {success:true;status:number;data:unknown} |
 {success:false;status:number;issue:'NETWORK'|'TIMEOUT'|'NON_JSON'|'HTTP_ERROR';contentType:string;retried:boolean}
export const isKbGatewayFailure = (status?: number | null) =>
 [502,503,504,522,524].includes(status ?? 0)
export const isKbReadTransportFailure = (error: unknown) =>
 error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error instanceof TypeError)

export type AccountReadFetch = typeof fetchKbObserved

export async function readKbAccountJson(url:string,headers:Record<string,string>,body:unknown,signal?:AbortSignal, retryTransient=true, fetchRead:AccountReadFetch=fetchKbObserved):Promise<SafeAccountResult>{
 const requestId=crypto.randomUUID()
 let retried=false
 for(let attempt=0;attempt<2;attempt++){
  let response:Response
  try{
   signal?.throwIfAborted()
   const timeout=AbortSignal.timeout(20000)
   response=await fetchRead(url,{method:'POST',headers,body:JSON.stringify(body),signal:signal?AbortSignal.any([signal,timeout]):timeout},{requestId,attempt:attempt+1})
  }catch(error){
   const transient=isKbReadTransportFailure(error)
   if(attempt===0&&retryTransient&&transient&&!signal?.aborted){retried=true;continue}
   return {success:false,status:0,issue:error instanceof Error&&error.name==='TimeoutError'?'TIMEOUT':'NETWORK',contentType:'',retried}
  }
  const contentType=(response.headers.get('content-type')||'').split(';')[0].trim().slice(0,60)
  // Some KB/WAF gateway failures return HTML instead of JSON, often with 502/503.
  // Retry only read-only upstream transport failures, never ambiguous 200 responses.
  if(isKbGatewayFailure(response.status)&&retryTransient&&attempt===0){
   retried=true
   await response.body?.cancel().catch(()=>{})
   continue
  }
  let data:unknown
  try{data=await response.json()}
  catch{return {success:false,status:response.status,issue:'NON_JSON',contentType,retried}}
  if(!response.ok)return {success:false,status:response.status,issue:'HTTP_ERROR',contentType,retried}
  return {success:true,status:response.status,data}
 }
 return {success:false,status:0,issue:'NETWORK',contentType:'',retried}
}

/** Log only fixed KB transport metadata. Never log headers, bodies or error messages. */
export async function fetchKbObserved(
 url:string, init:RequestInit, trace={requestId:crypto.randomUUID(),attempt:1}
):Promise<Response>{
 const parsed=new URL(url)
 const kb=parsed.hostname==='developer.kbsec.com'
 const market=parsed.hostname==='opendart.fss.or.kr'?'dart':
  ['www.yna.co.kr','www.hankyung.com','www.mk.co.kr','www.newsis.com'].includes(parsed.hostname)?'rss':
  parsed.hostname==='raw.githubusercontent.com'?'market_data':null
 if(!kb&&!market)return fetch(url,init)
 const path=kb?(/^\/oauth2\/token$|^\/api\/v1\/[a-z0-9]+$/.test(parsed.pathname)?parsed.pathname:'other'):market
 const start=Date.now()
 const base={event:kb?'kb_upstream':'market_external_upstream',request_id:trace.requestId,attempt:trace.attempt,
  started_at:new Date(start).toISOString(),path}
 const emit=(fields:Record<string,unknown>)=>{
  try{console.log(JSON.stringify({...base,...fields,duration_ms:Date.now()-start}))}catch{}
 }
 try{
  const response=await fetch(url,init)
  const ray=response.headers.get('cf-ray')||''
  emit({upstream_status:response.status,
   upstream_cf_ray:/^[a-fA-F0-9]{16,32}-[A-Z]{3}$/.test(ray)?ray:null,error:null})
  return response
 }catch(error){
  const name=error instanceof Error?error.name:''
  emit({upstream_status:null,upstream_cf_ray:null,
   error:error instanceof Error && /too many subrequests|subrequest limit/i.test(error.message)
     ? 'SubrequestLimit' : ['TimeoutError','AbortError','TypeError'].includes(name)?name:'TransportError'})
  throw error
 }
}

const accountReadPaths = new Set(['/api/v1/ssqm1801','/api/v1/ssqm2952','/api/v1/ssqm0004','/api/v1/ssqm1802','/api/v1/ssqm2341'])
export const isKbAccountReadPath = (path: string) => accountReadPaths.has(path)
export type KbAccountEgress = {KB_MARKET_EGRESS?: MarketEgress}

export type MarketEgress = { fetch(request: Request): Promise<Response> }
type QuoteTrace = { requestId: string; attempt: number }
export const marketRead = async (
  endpoint: string, init: RequestInit, trace: QuoteTrace, timeoutMs: number, egress?: MarketEgress,
  bindingGraceMs = 0
) => {
  const url = new URL(endpoint)
  const usePrivate = !!egress && trace.attempt === 1 && url.origin === 'https://developer.kbsec.com:32484'
  const timeout = AbortSignal.timeout(timeoutMs + (usePrivate ? bindingGraceMs : 0))
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  if (!usePrivate) {
    if (egress) console.log(JSON.stringify({event:'kb_market_route',request_id:trace.requestId,
      attempt:trace.attempt,route:'direct',path:url.pathname}))
    return fetchKbObserved(endpoint, {...init,signal},trace)
  }
  console.log(JSON.stringify({event:'kb_market_route',request_id:trace.requestId,
    attempt:trace.attempt,route:'private-worker',path:url.pathname}))
  const headers = new Headers(init.headers)
  headers.set('X-KB-Request-ID',trace.requestId)
  headers.set('X-KB-Attempt',String(trace.attempt))
  headers.set('X-KB-Timeout',String(timeoutMs))
  const startedAt = Date.now()
  const report = (stage: 'kb_upstream' | 'service_binding' | 'unclassified', outcome: string, status: number | null) => {
    console.log(JSON.stringify({event:'kb_market_result',request_id:trace.requestId,
      attempt:trace.attempt,route:'private-worker',path:url.pathname,stage,outcome,
      http_status:status,duration_ms:Date.now()-startedAt}))
  }
  let response: Response
  try {
    response = await egress.fetch(new Request('https://market-egress.internal'+url.pathname,{...init,headers,signal}))
  } catch (error) {
    const timeoutError = timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')
    report('service_binding', init.signal?.aborted ? 'cancelled' : timeoutError ? 'timeout' : 'error', null)
    init.signal?.throwIfAborted()
    if (timeoutError) throw new DOMException('KB market egress binding timeout','TimeoutError')
    throw new TypeError('KB market egress binding failed')
  }
  const failure = response.headers.get('X-KB-Egress-Error')
  if (response.status === 502 && failure === 'timeout') {
    report('kb_upstream','timeout',null)
    throw new DOMException('KB market egress timeout','TimeoutError')
  }
  if (response.status === 502 && failure === 'transport') {
    report('kb_upstream','transport_error',null)
    throw new TypeError('KB market egress transport failed')
  }
  // Either hop can produce these statuses without an origin marker.
  report([400,404].includes(response.status) ? 'unclassified' : 'kb_upstream',
    'http_response',response.status)
  return response
}

type ReadOutcome = { response: Response } | { error: unknown }

/** Asks once more when a read-only quote has not answered within delayMs and uses whichever
 * answer arrives first. A read that fails sooner is left to the caller's own retry. */
export async function readWithBackup(
  read: (signal: AbortSignal) => Promise<Response>, delayMs: number, takeBackup: () => boolean,
): Promise<{ response: Response; backupWon: boolean }> {
  const start = (backup: boolean) => {
    const abort = new AbortController()
    const outcome: Promise<ReadOutcome> = read(abort.signal).then(response => ({response}), error => ({error}))
    return {backup, abort, done: outcome.then(value => ({outcome: value, backup}))}
  }
  const finish = (result: {outcome: ReadOutcome; backup: boolean}) => {
    if ('error' in result.outcome) throw result.outcome.error
    return {response: result.outcome.response, backupWon: result.backup}
  }
  const primary = start(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const early = await Promise.race([primary.done, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), delayMs) })])
  clearTimeout(timer!)
  if (early) return finish(early)
  if (!takeBackup()) return finish(await primary.done)
  const second = start(true)
  const first = await Promise.race([primary.done, second.done])
  const other = first.backup ? primary : second
  if ('response' in first.outcome && !isKbGatewayFailure(first.outcome.response.status) && first.outcome.response.status !== 404) {
    other.abort.abort()
    void other.done.then(({outcome}) => 'response' in outcome ? outcome.response.body?.cancel() : undefined).catch(()=>{})
    return finish(first)
  }
  if ('response' in first.outcome) await first.outcome.response.body?.cancel().catch(()=>{})
  return finish(await other.done)
}

export type AccountReadTurn = { route: 'private' | 'direct'; startMs: number; timeoutMs: number }
/** Account screen only. Single KB reads sometimes hang while the next one answers at once, so later
 * turns overlap. All turns end within the 20 s limit of readKbAccountJson, with at most two open. */
export const accountScreenTurns: readonly AccountReadTurn[] = [
  {route:'private', startMs:0, timeoutMs:6_000},
  {route:'direct', startMs:1_500, timeoutMs:8_000},
  {route:'private', startMs:7_000, timeoutMs:8_000},
  {route:'direct', startMs:10_000, timeoutMs:9_000},
]

/** Uses the first usable answer and cancels the rest. The second turn starts early when the first
 * one fails; later turns keep their start time so that a failing KB is not hit in a burst. */
async function readInTurns(
  turns: readonly AccountReadTurn[],
  read: (turn: AccountReadTurn, signal: AbortSignal) => Promise<Response>,
  parentSignal: AbortSignal | null | undefined,
): Promise<Response> {
  const startedAt = Date.now()
  const running = new Map<number, {abort: AbortController; done: Promise<{index: number; outcome: ReadOutcome}>}>()
  let next = 0
  let last: ReadOutcome = {error: new TypeError('KB account read not started')}
  let stop = () => {}
  const stopped = new Promise<null>(resolve => { stop = () => resolve(null) })
  parentSignal?.addEventListener('abort', stop, {once:true})
  try {
    while (true) {
      parentSignal?.throwIfAborted()
      const wait = next < turns.length ? turns[next].startMs - (Date.now() - startedAt) : null
      if (wait !== null && (wait <= 0 || (next === 1 && !running.size))) {
        const index = next++
        const abort = new AbortController()
        const signal = parentSignal ? AbortSignal.any([parentSignal, abort.signal]) : abort.signal
        running.set(index, {abort, done: read(turns[index], signal)
          .then(response => ({index, outcome: {response}}), error => ({index, outcome: {error}}))})
        continue
      }
      if (wait === null && !running.size) {
        if ('response' in last) return last.response
        throw last.error
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const settled = await Promise.race([
        stopped, ...[...running.values()].map(item => item.done),
        ...(wait === null ? [] : [new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), wait) })]),
      ])
      clearTimeout(timer!)
      if (!settled) continue
      running.delete(settled.index)
      const {outcome} = settled
      if ('error' in outcome) {
        if (!isKbReadTransportFailure(outcome.error)) throw outcome.error
      } else if (!isKbGatewayFailure(outcome.response.status) &&
        (turns[settled.index].route === 'direct' || outcome.response.status !== 404)) {
        return outcome.response
      }
      if ('response' in last) await last.response.body?.cancel().catch(()=>{})
      last = outcome
    }
  } finally {
    parentSignal?.removeEventListener('abort', stop)
    for (const item of running.values()) {
      item.abort.abort()
      void item.done.then(({outcome}) => 'response' in outcome ? outcome.response.body?.cancel() : undefined).catch(()=>{})
    }
  }
}

// Route only explicitly permitted, read-only account APIs through the private Worker.
export const accountRead = (egress?: MarketEgress, turns?: readonly AccountReadTurn[]): typeof fetchKbObserved | undefined => {
  if (!egress) return undefined
  return async (endpoint, init, trace = {requestId:crypto.randomUUID(),attempt:1}) => {
    const url = new URL(endpoint)
    if (url.origin !== 'https://developer.kbsec.com:32484' || init.method !== 'POST' || !isKbAccountReadPath(url.pathname))
      return fetchKbObserved(endpoint, init, trace)
    if (turns) {
      return readInTurns(turns, ({route,timeoutMs}, signal) => route === 'private'
        ? marketRead(endpoint, {...init,signal,redirect:'manual'}, {...trace,attempt:1}, timeoutMs, egress, 750)
        : fetchKbObserved(endpoint, {...init,signal:AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]),redirect:'manual'},
          {...trace,attempt:2}), init.signal)
    }
    try {
      const response = await marketRead(endpoint, {...init, redirect:'manual'}, { ...trace, attempt:1 }, 6000, egress, 750)
      if (!isKbGatewayFailure(response.status) && response.status !== 404)
        return response
      await response.body?.cancel().catch(()=>{})
    } catch (error) {
      if (!isKbReadTransportFailure(error)) throw error
    }
    init.signal?.throwIfAborted()
    return fetchKbObserved(endpoint,{...init,redirect:'manual'},{...trace,attempt:2})
  }
}

/** Says in plain words what failed; KB sends no HTTP status when it never answers. */
export const accountReadFailureText = (name: string, result: Extract<SafeAccountResult,{success:false}>) =>
  'KB ' + name + ' ' + (result.issue === 'TIMEOUT' ? '조회 실패 · KB가 제한 시간 안에 응답하지 않음'
    : result.issue === 'NETWORK' ? '조회 실패 · KB 서버 연결 끊김'
    : '응답 오류 · ' + result.issue + (result.status ? ' (KB HTTP ' + result.status + ')' : ''))
