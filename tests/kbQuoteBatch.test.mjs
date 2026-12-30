import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const bundle = await build({ stdin: {
  contents: readFileSync('worker/src/index.ts','utf8') + '\nexport { service }',
  resolveDir: resolve('worker/src'), sourcefile: 'index.ts', loader: 'ts',
}, bundle: true, platform: 'node', format: 'esm', write: false })
const {default: worker,service} = await import('data:text/javascript;base64,'
  + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const base = 'https://kb-ai-trader.ksmsy1.workers.dev/api/kb/quotes'
const mkEnv = (key) => ({
  KB_APP_KEY: key, KB_APP_SECRET: 'never-expose-secret',
  DASHBOARD_API_KEY: 'dashboard-pass', KB_BASE_URL: 'https://developer.kbsec.com:32484',
})
const stocks = Array.from({ length: 5 }, (_, index) => ({
  code: String(100001 + index), name: 'STOCK' + (index + 1),
}))
const req = (list = stocks, password = 'dashboard-pass') => new Request(base, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + password },
  body: JSON.stringify({ stocks: list }),
})
test('one OAuth grant and five concurrent KB quotes, then reused on the second thirty-second poll', async () => {
  const oldFetch = globalThis.fetch
  let auths = 0, quoted = 0, active = 0, simultaneous = 0
  globalThis.fetch = async (target, options) => {
    if (String(target).endsWith('/oauth2/token')) {
      auths++
      return Response.json({ dataBody: { access_token: 'private-kb-token', expires_in: 86400 } })
    }
    quoted++
    active++
    simultaneous = Math.max(simultaneous, active)
    assert.equal(options.headers.Authorization, 'bearer private-kb-token')
    await Promise.resolve()
    active--
    return Response.json({ dataHeader: { resultCode: '0' },
      dataBody: { now_prc: '12345' } })
  }
  try {
    const env = mkEnv('quote-batch-1')
    const first = await service.fetch(req(), env)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('Cache-Control'), 'no-store')
    const result = await first.json()
    assert.equal(result.requested, 5)
    assert.equal(result.received, 5)
    assert.equal(result.results.length, 5)
    assert.ok(result.results.every(item => item.price === 12345 && Number.isFinite(Date.parse(item.checked_at))))
    assert.ok(simultaneous >= 2, 'stocks should be checked concurrently rather than serially')
    assert.ok(!JSON.stringify(result).includes('private-kb-token'))
    const second = await service.fetch(req(), env)
    assert.equal((await second.json()).received, 5)
    assert.equal(auths, 1)
    assert.equal(quoted, 10)
  } finally { globalThis.fetch = oldFetch }
})
test('one failing quote does not obscure other valid prices', async () => {
  const oldFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (target, options) => {
    if (String(target).endsWith('/oauth2/token'))
      return Response.json({ dataBody: { access_token: 'token', expires_in: 86400 } })
    const code = JSON.parse(options.body).dataBody.shrt_cd
    calls++
    if (code === stocks[1].code) return Response.json({
      dataHeader: { resultCode: '429', processMessage: '호출 제한 초과' },
    }, { status: 429 })
    if (code === stocks[2].code) throw new Error('network disconnected')
    return Response.json({ dataHeader: { resultCode: '0' },
      dataBody: { now_prc: 12300 } })
  }
  try {
    const result = await (await service.fetch(req(), mkEnv('quote-batch-2'))).json()
    assert.equal(calls, 5)
    assert.equal(result.success, true)
    assert.equal(result.received, 3)
    assert.equal(result.rate_limited, true)
    assert.equal(result.results[1].rate_limited, true)
    assert.match(result.results[2].error, /연결 실패/)
    assert.equal(result.results[0].price, 12300)
    assert.equal(result.results[3].price, 12300)
  } finally { globalThis.fetch = oldFetch }
})
test('authentication is required, and invalid/too many codes are rejected before calling KB', async () => {
  const oldFetch = globalThis.fetch
  let count = 0
  globalThis.fetch = async () => { count++; throw Error('unexpected KB request') }
  try {
    const env = mkEnv('quote-batch-3')
    const invalidAuth = await worker.fetch(req(stocks, 'dashboard-pass'), env)
    assert.equal(invalidAuth.status, 401)
    const dup = await service.fetch(req([stocks[0], stocks[0]]), env)
    assert.equal(dup.status, 400)
    const tooMany = await service.fetch(req([...stocks, { code: '100010', name: 'extra' }]), env)
    assert.equal(tooMany.status, 400)
    assert.equal(count, 0)
  } finally { globalThis.fetch = oldFetch }
})
test('persistent HTML 522 allows one scan retry and stops before the next symbol or investor-flow read', async () => {
  const oldFetch = globalThis.fetch
  const requestedCodes = []
  globalThis.fetch = async (target, options) => {
    if (String(target).endsWith('/oauth2/token'))
      return Response.json({ dataBody: { access_token: 'mock-token', expires_in: 86400 } })
    assert.ok(String(target).endsWith('/ivu10140'))
    requestedCodes.push(JSON.parse(options.body).dataBody.shrt_cd)
    return new Response('<html>Gateway timeout</html>', { status: 522 })
  }
  try {
    const env = mkEnv('quote-batch-522')
    const batch = await (await service.fetch(req([stocks[0]]), env)).json()
    assert.equal(batch.results[0].upstream_status, 522)
    assert.match(batch.results[0].error, /HTTP 522/)
    assert.deepEqual(requestedCodes.splice(0), [stocks[0].code, stocks[0].code])
    const scan = await service.fetch(new Request(base.replace('/kb/quotes', '/market/investor-flow'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dashboard-pass' },
      body: JSON.stringify({ stocks, stopOnUpstream: true }),
    }), env)
    assert.equal(scan.status, 502)
    const failure = await scan.json()
    assert.equal(failure.stage, 'kb_upstream')
    assert.match(failure.message, /HTTP 522/)
    assert.deepEqual(requestedCodes, [stocks[0].code, stocks[0].code])
  } finally { globalThis.fetch = oldFetch }
})

test('intermittent 522 retries only failed symbols and a sustained outage gets one probe',async()=>{
 const saved=globalThis.fetch
 let recover=true
 const calls=new Map()
 globalThis.fetch=async(url,options)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:86400}})
  const code=JSON.parse(options.body).dataBody.shrt_cd
  const count=(calls.get(code)||0)+1
  calls.set(code,count)
  if(recover&&(code===stocks[2].code||count===2))
   return Response.json({dataHeader:{resultCode:'0'},dataBody:{now_prc:'12300'}})
  return new Response('gateway timeout',{status:522})
 }
 try{
  const sample=stocks.slice(0,3)
  const first=await (await service.fetch(req(sample),mkEnv('quote-recover'))).json()
  assert.equal(first.received,3)
  assert.deepEqual(sample.map(({code})=>calls.get(code)),[2,2,1])
  recover=false
  calls.clear()
  const second=await (await service.fetch(req(sample),mkEnv('quote-sustained-522'))).json()
  assert.equal(second.received,0)
  assert.deepEqual(sample.map(({code})=>calls.get(code)),[2,1,1])
  assert.ok(second.results.every(item=>item.upstream_status===522))
 }finally{globalThis.fetch=saved}
})

test('scan retains a verified quote when investor flow times out on both attempts',async()=>{
 const original=globalThis.fetch
 const calls=[]
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:3600}})
  calls.push(path)
  if(path.endsWith('/ivu10140'))return Response.json({dataBody:{now_prc:'12300'}})
  throw new DOMException('upstream timed out','TimeoutError')
 }
 try{
  const response=await service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
   method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
   body:JSON.stringify({stocks:stocks.slice(0,2),stopOnUpstream:true}),
  }),mkEnv('quote-preserve-on-flow-timeout'))
  const result=await response.json()
  assert.equal(result.partial,true)
  assert.equal(result.results[0].price,12300)
  assert.match(result.results[0].investorError,/수급 타임아웃/)
  assert.equal(result.results.length,1)
  assert.deepEqual(calls,['/api/v1/ivu10140','/api/v1/ivu10430','/api/v1/ivu10430'])
 }finally{globalThis.fetch=original}
})

test('scheduled flow can recover late in the scan when the fallback itself still fits',async ctx=>{
 const start=new Date()
 ctx.mock.timers.enable({apis:['Date'],now:start})
 const original=globalThis.fetch
 let directFlows=0
 const egress={async fetch(request){
  if(new URL(request.url).pathname.endsWith('/ivu10140'))
   return Response.json({dataBody:{now_prc:'12300'}})
  ctx.mock.timers.setTime(start.getTime()+32_000)
  return new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
 }}
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:3600}})
  assert.match(path,/\/ivu10430$/)
  directFlows++
  return Response.json({dataBody:{out:[]}})
 }
 try{
  const response=await service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
   method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
   body:JSON.stringify({stocks:stocks.slice(0,1),stopOnUpstream:true}),
  }),mkEnv('scheduled-late-flow-recovery'),egress,new Map())
  const result=await response.json()
  assert.equal(result.success,true)
  assert.notEqual(result.partial,true)
  assert.equal(result.results[0].investorError,'')
  assert.equal(directFlows,1)
 }finally{globalThis.fetch=original}
})

test('a successful server watch still retries other failed quotes when the first retry times out',async()=>{
 const original=globalThis.fetch
 const sample=stocks.slice(0,3)
 const retried=[]
 const egress={async fetch(request){
  const code=(await request.json()).dataBody.shrt_cd
  return code===sample[2].code ? Response.json({dataBody:{now_prc:'12300'}}) :
   new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
 }}
 globalThis.fetch=async (url,init)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:3600}})
  const code=JSON.parse(init.body).dataBody.shrt_cd
  retried.push(code)
  if(code===sample[0].code)throw new DOMException('simulated deadline','TimeoutError')
  return Response.json({dataBody:{now_prc:'12300'}})
 }
 try{
  const response=await service.fetch(req(sample),mkEnv('watch-partial-independent'),egress,new Map())
  const result=await response.json()
  assert.equal(result.received,2)
  assert.deepEqual(retried,[sample[0].code,sample[1].code])
  assert.equal(result.results[0].price,null)
 }finally{globalThis.fetch=original}
})

test('Cron watch bounds the first-pass burst and starts the next quote as soon as a slot frees up',async()=>{
 const original=globalThis.fetch
 let releaseFirst
 const held=new Promise(resolve=>{releaseFirst=resolve})
 let active=0, peak=0, firstFinished=false, thirdPassedFirst=false
 const egress={async fetch(request){
  const code=(await request.json()).dataBody.shrt_cd
  assert.equal(request.headers.get('X-KB-Timeout'),'8000')
  peak=Math.max(peak,++active)
  try{
   if(code===stocks[0].code){await held;firstFinished=true}
   if(code===stocks[2].code){thirdPassedFirst=!firstFinished;releaseFirst()}
   return Response.json({dataBody:{now_prc:'12300'}})
  }finally{active--}
 }}
 globalThis.fetch=async url=>{
  assert.match(String(url),/\/oauth2\/token$/)
  return Response.json({dataBody:{access_token:'token',expires_in:3600}})
 }
 const pending=service.fetch(req(),mkEnv('cron-watch-bounded'),egress,new Map())
 let watchdog
 try{
  const response=await Promise.race([pending,new Promise((_,reject)=>{
   watchdog=setTimeout(()=>reject(Error('third quote waited for first quote')),1000)
  })])
  const result=await response.json()
  assert.equal(peak,2)
  assert.equal(thirdPassedFirst,true)
  assert.equal(result.received,stocks.length)
  assert.deepEqual(result.results.map(item=>item.code),stocks.map(item=>item.code))
 }finally{
  clearTimeout(watchdog)
  releaseFirst()
  await pending.catch(()=>{})
  globalThis.fetch=original
 }
})

test('scheduled scans start the next symbol while an earlier flow request is pending',async()=>{
 const saved=globalThis.fetch
 let releaseFlow
 const heldFlow=new Promise(resolve=>{releaseFlow=resolve})
 const sample=stocks.slice(0,3)
 const timeline=[]
 let startedThird
 const thirdStarted=new Promise(resolve=>{startedThird=resolve})
 const egress={async fetch(request){
  const data=(await request.json()).dataBody
  const code=data.shrt_cd||data.is_cd
  const quote=!!data.shrt_cd
  if(quote&&code===sample[2].code){timeline.push('third started');startedThird()}
  if(!quote&&code===sample[0].code)await heldFlow
  return Response.json({dataBody:quote?{now_prc:'12300'}:{out:[]}})
 }}
 globalThis.fetch=async url=>{
  assert.match(String(url),/\/oauth2\/token$/)
  return Response.json({dataBody:{access_token:'token',expires_in:3600}})
 }
 const request=service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
  method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
  body:JSON.stringify({stocks:sample,stopOnUpstream:true}),
 }),mkEnv('scheduled-continuous-workers'),egress,new Map())
 let watchdog
 try{
  await Promise.race([thirdStarted,new Promise((_,reject)=>{
   watchdog=setTimeout(()=>reject(Error('third symbol waited for first flow')),1000)
  })])
  timeline.push('first flow released')
  releaseFlow()
  const result=await (await request).json()
  assert.equal(result.success,true)
  assert.deepEqual(result.results.map(item=>item.code),sample.map(item=>item.code))
  assert.deepEqual(timeline,['third started','first flow released'])
 }finally{
  clearTimeout(watchdog)
  releaseFlow()
  await request.catch(()=>{})
  globalThis.fetch=saved
 }
})

test('partial Cron watch retries two failed symbols concurrently, without re-reading successful prices',async()=>{
 const old=globalThis.fetch
 const sample=stocks.slice(0,3)
 let releaseFirst
 const held=new Promise(resolve=>{releaseFirst=resolve})
 let concurrentRecovery=false,firstFinished=false
 const retries=[]
 const egress={async fetch(request){
  const code=(await request.json()).dataBody.shrt_cd
  return code===sample[2].code?Response.json({dataBody:{now_prc:'12300'}}):
   new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
 }}
 globalThis.fetch=async(url,init)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  const code=JSON.parse(init.body).dataBody.shrt_cd;retries.push(code)
  if(code===sample[0].code){await held;firstFinished=true}
  if(code===sample[1].code){concurrentRecovery=!firstFinished;releaseFirst()}
  return Response.json({dataBody:{now_prc:'12400'}})
 }
 let watchdog
 const pending=service.fetch(req(sample),mkEnv('watch-parallel-recovery'),egress,new Map())
 try{
  const result=await (await Promise.race([pending,new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('retry unnecessarily serialized')),1000)})])).json()
  assert.equal(result.received,3)
  assert.equal(concurrentRecovery,true)
  assert.deepEqual(retries,[sample[0].code,sample[1].code])
 }finally{clearTimeout(watchdog);releaseFirst();await pending.catch(()=>{});globalThis.fetch=old}
})
test('scheduled scan keeps a second bounded recovery opportunity after a usable read',async()=>{
 const old=globalThis.fetch
 const direct=[]
 const sample=stocks.slice(0,2)
 const egress={async fetch(request){
  const path=new URL(request.url).pathname
  const data=(await request.json()).dataBody
  if(path.endsWith('/ivu10140')&&data.shrt_cd===sample[0].code)return Response.json({dataBody:{now_prc:'12300'}})
  if(path.endsWith('/ivu10430')&&data.is_cd===sample[1].code)return Response.json({dataBody:{out:[]}})
  return new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
 }}
 globalThis.fetch=async(url)=>{
  const path=new URL(String(url)).pathname
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  direct.push(path)
  return Response.json({dataBody:path.endsWith('/ivu10140')?{now_prc:'12300'}:{out:[]}})
 }
 try{
  const response=await service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
   method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
   body:JSON.stringify({stocks:sample,stopOnUpstream:true})
  }),mkEnv('scan-second-recovery'),egress,new Map())
  const result=await response.json()
  assert.equal(result.success,true)
  assert.notEqual(result.partial,true)
  assert.equal(result.results.length,2)
  assert.equal(direct.length,2)
 }finally{globalThis.fetch=old}
})

test('Cron watch and scan reuse only fresh completed prices without changing original quote time',async()=>{
 const old=globalThis.fetch,quotes=new Map()
 const code=stocks[0].code
 let priceCalls=0,flowCalls=0
 globalThis.fetch=async(url)=>{
  const path=new URL(String(url)).pathname
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  if(path.endsWith('/ivu10140')){priceCalls++;return Response.json({dataBody:{now_prc:'12300'}})}
  if(path.endsWith('/ivu10430')){flowCalls++;return Response.json({dataBody:{out:[]}})}
  assert.fail(path)
 }
 try{
  const env=mkEnv('same-cron-cache')
  const scan=await service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
   method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
   body:JSON.stringify({stocks:[stocks[0]],stopOnUpstream:true})
  }),env,undefined,quotes)
  assert.equal((await scan.json()).success,true)
  const first=await (await service.fetch(req([stocks[0]]),env,undefined,quotes)).json()
  assert.equal(first.cache_hits,1)
  assert.equal(first.results[0].checked_at,new Date(quotes.get(code).receivedAt).toISOString())
  assert.equal(priceCalls,1);assert.equal(flowCalls,1)
  const again=new Request(base,{method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
   body:JSON.stringify({stocks:[{code}],fresh:true})})
  assert.equal((await (await service.fetch(again,env,undefined,quotes)).json()).cache_hits,0)
  assert.equal(priceCalls,2,'a doubted price is never confirmed by its own cached copy')
  quotes.get(code).receivedAt-=21_000
  assert.equal((await (await service.fetch(req([stocks[0]]),env,undefined,quotes)).json()).cache_hits,0)
  assert.equal(priceCalls,3)
 }finally{globalThis.fetch=old}
})

test('a scheduled quote-only scan reads 14 quotes and no investor flow; dashboards cannot skip it',async()=>{
 const original=globalThis.fetch
 const many=Array.from({length:16},(_,i)=>({code:String(100000+i),name:'종목'+i}))
 const paths=[]
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:3600}})
  paths.push(path.split('/').at(-1))
  return Response.json({dataBody:path.endsWith('/ivu10140')?{now_prc:'12300'}:{out:[]}})
 }
 const scan=(list,cron)=>service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
  method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
  body:JSON.stringify({stocks:list,stopOnUpstream:true,quoteOnly:true}),
 }),mkEnv('scheduled-quote-only'),undefined,cron)
 try{
  const result=await (await scan(many,new Map())).json()
  assert.equal(result.success,true)
  assert.notEqual(result.partial,true)
  assert.equal(result.results.length,14)
  assert.ok(result.results.every(item=>item.price===12300&&item.investorError===''&&item.quoteReceivedAt>0))
  assert.deepEqual([...new Set(paths)],['ivu10140'])
  assert.equal(paths.length,14)
  paths.length=0
  await scan(many.slice(0,1),undefined)
  assert.deepEqual(paths.sort(),['ivu10140','ivu10430'])
 }finally{globalThis.fetch=original}
})

const scanQuotes=(egress,name,list)=>service.fetch(new Request(base.replace('/kb/quotes','/market/investor-flow'),{
 method:'POST',headers:{Authorization:'Bearer dashboard-pass','Content-Type':'application/json'},
 body:JSON.stringify({stocks:list,stopOnUpstream:true,quoteOnly:true}),
}),mkEnv(name),egress,new Map())
// Node may garbage-collect an unreferenced Request, and its signal then never fires.
const heldRequests=[]
const hangUntilAborted=request=>(heldRequests.push(request),new Promise((_,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason))))
test('one hanging quote gets an early backup read instead of blocking the whole scan',async()=>{
 const original=globalThis.fetch,calls=new Map()
 let aborted=0
 const starts=[]
 globalThis.fetch=async url=>{
  assert.match(String(url),/\/oauth2\/token$/)
  return Response.json({dataBody:{access_token:'token',expires_in:3600}})
 }
 const list=Array.from({length:14},(_,i)=>({code:String(200000+i),name:'종목'+i}))
 try{
  const started=Date.now()
  const result=await (await scanQuotes({async fetch(request){
   const code=(await request.clone().json()).dataBody.shrt_cd
   calls.set(code,(calls.get(code)??0)+1)
   if(calls.get(code)===1)starts.push(Date.now())
   if(code==='200005'&&calls.get(code)===1){request.signal.addEventListener('abort',()=>aborted++);return hangUntilAborted(request)}
   return Response.json({dataBody:{now_prc:'12300'}})
  }},'backup-read',list)).json()
  assert.notEqual(result.partial,true)
  assert.equal(result.results.filter(item=>item.price===12300).length,14)
  // Well before the eight-second timeout of the hanging read.
  assert.ok(Date.now()-started<7_500)
  assert.ok(starts.every((at,i)=>i===0||at-starts[i-1]>=350),'quotes are spaced out instead of sent in a burst')
  assert.equal(calls.get('200005'),2)
  assert.equal([...calls.values()].reduce((a,b)=>a+b),15)
  assert.equal(aborted,1)
  assert.equal(result.reads.backups,1);assert.equal(result.reads.backupWins,1)
 }finally{globalThis.fetch=original}
})
test('backup reads are capped so an outage cannot multiply KB requests',async()=>{
 const original=globalThis.fetch
 let seoul=0
 globalThis.fetch=async url=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'token',expires_in:3600}})
  return new Response(null,{status:504})
 }
 const list=Array.from({length:6},(_,i)=>({code:String(300000+i),name:'종목'+i}))
 try{
  await scanQuotes({async fetch(){
   seoul++
   await new Promise(resolve=>setTimeout(resolve,3_200))
   return new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
  }},'backup-cap',list)
  assert.equal(seoul,6+3)
 }finally{globalThis.fetch=original}
})
