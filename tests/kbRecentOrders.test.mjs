import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'

const output=await build({entryPoints:['worker/src/kbOrderContract.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {recentKbTradingDates,listKbRecentOrders,listKbRecentOrdersForView,lookupKbOrder}=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const saturday=new Date('2026-11-07T00:30:00Z')
const env={KB_APP_KEY:'recent-orders-autodiscovery-test-key',KB_APP_SECRET:'mock-only'}
const entry=(orderNo,code='A005930')=>({ordr_no:orderNo,stnd_is_no:code,
 trd_dl_ccd_nm:'매수',ordr_q:'5',tl_ccls_q:'3',nccls_q:'2',ordr_uprc:'9000'})
const reply=(lines=[],next='')=>Response.json({
 dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:lines,nxt_key:next}
})
test('weekend auto-scan picks the latest KST business dates without asking for a buy date',()=>{
 assert.deepEqual(recentKbTradingDates(saturday,3),['20261106','20261105','20261104'])
 assert.deepEqual(recentKbTradingDates(saturday,1),['20261106'])
 assert.throws(()=>recentKbTradingDates(saturday,20),/범위/)
})
test('one-click recent discovery finds order numbers on dates and handles next page',async()=>{
 const before=globalThis.fetch,paths=[],days=[]
 globalThis.fetch=async(url,opts)=>{
  paths.push(String(url))
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  if(!String(url).endsWith('/api/v1/ssqm2341'))throw Error('Unexpected brokerage endpoint')
  const data=JSON.parse(opts.body).dataBody
  days.push(data.ordr_dt)
  if(data.ordr_dt==='20261106'&&data.nxt_key==='')return reply([entry('0000123456')],'NEXT')
  if(data.ordr_dt==='20261106'&&data.nxt_key==='NEXT')return reply([entry('0000123457')])
  if(data.ordr_dt==='20261105')return reply()
  if(data.ordr_dt==='20261104')return reply([entry('0000123458')])
  throw Error('Unexpected date/next key')
 }
 try{
  const found=await listKbRecentOrders(env,3,saturday)
  assert.equal(found.partial,false)
  assert.deepEqual(found.checkedDates,['20261106','20261105','20261104'])
  assert.equal(found.orders.length,3)
  assert.equal(found.orders[0].orderNo,'0000123456')
  assert.equal(found.orders[0].orderDate,'20261106')
  assert.equal(found.orders[0].filledQuantity,3)
  assert.equal(found.orders[0].remainingQuantity,2)
  assert.deepEqual(days,['20261106','20261106','20261105','20261104'])
  assert.equal(paths.filter(path=>path.includes('/ssam')).length,0,'No order submission')
 }finally{globalThis.fetch=before}
})
test('unavailable days are reported as incomplete, not mistaken for no historic orders',async()=>{
 const before=globalThis.fetch
 globalThis.fetch=async(url,opts)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  if(JSON.parse(opts.body).dataBody.ordr_dt==='20261105')return new Response('unavailable',{status:503})
  return reply()
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-partial-key'},3,saturday)
  assert.equal(found.partial,true)
  assert.deepEqual(found.failedDates,['20261105'])
  assert.equal(found.failedReasons['20261105'],'HTTP_5XX')
  assert.equal(found.checkedDates.length,2)
  assert.equal(found.orders.length,0)
 }finally{globalThis.fetch=before}
})
test('recent orders UI offers one-click scan and makes order number optional',()=>{
 const ui=readFileSync('src/LiveOrderLookup.tsx','utf8')
 assert.match(ui,/action:'recentOrders'/)
 assert.match(ui,/최근 주문 자동 조회/)
 assert.match(ui,/<details/)
 assert.match(ui,/오래전에 산 주식이나 미국주식/)
})

test('empty Record1 on broker success is unverified, not fabricated as zero orders',async()=>{
 const before=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  return Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{nxt_key:''}})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-missing-list'},1,saturday)
  assert.equal(found.partial,true)
  assert.deepEqual(found.failedDates,['20261106'])
  assert.equal(found.failedReasons['20261106'],'RECORD1_MISSING')
  assert.equal(found.checkedDates.length,0)
 }finally{globalThis.fetch=before}
})
test('explicit empty Record1 array is an authenticated read success, never an order',async()=>{
 const before=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  return reply()
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-empty-list'},1,saturday)
  assert.equal(found.partial,false)
  assert.deepEqual(found.checkedDates,['20261106'])
  assert.deepEqual(found.orders,[])
  assert.deepEqual(found.failedReasons,{})
 }finally{globalThis.fetch=before}
})
test('KB business rejection displays safe category without exposing provider message',async()=>{
 const before=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  return Response.json({dataHeader:{resultCode:'5007',processFlag:'N',processCode:'F123',processMessage:'PRIVATE ACCOUNT RECORD'},dataBody:{accountNumber:'SENSITIVE'}})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-reject'},1,saturday)
  assert.equal(found.partial,true)
  assert.equal(found.failedReasons['20261106'],'BUSINESS_REJECTED')
  assert.deepEqual(found.failedBusinessCodes['20261106'],{resultCode:'5007',processCode:'F123',processFlag:'N',processMessage:'미제공'})
  assert.ok(!JSON.stringify(found).includes('PRIVATE ACCOUNT RECORD'))
  assert.ok(!JSON.stringify(found).includes('SENSITIVE'))
 }finally{globalThis.fetch=before}
})
test('HTTP 429 is classified without retrying the read-only broker endpoint',async()=>{
 const before=globalThis.fetch
 let calls=0
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  calls++
  return Response.json({message:'PRIVATE RATE LIMIT BODY'},{status:429})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-limit'},1,saturday)
  assert.equal(found.failedReasons['20261106'],'HTTP_429')
  assert.equal(calls,1)
  assert.ok(!JSON.stringify(found).includes('PRIVATE RATE LIMIT BODY'))
 }finally{globalThis.fetch=before}
})

test('broker status fields with unsafe characters are never revealed in diagnostics',async()=>{
 const previous=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  return Response.json({dataHeader:{resultCode:'5007',processCode:'account=123-45-6789 private',processFlag:'N',processMessage:'Secret user details'},dataBody:{}})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-code-sanitization'},1,saturday)
  assert.equal(found.failedBusinessCodes['20261106'].resultCode,'5007')
  assert.equal(found.failedBusinessCodes['20261106'].processCode,'미제공')
  assert.ok(!JSON.stringify(found).includes('123-45-6789'))
  assert.ok(!JSON.stringify(found).includes('Secret user details'))
 }finally{globalThis.fetch=previous}
})

test('only short Korean vendor diagnostics survive error redaction; account-related English and digits are excluded',async()=>{
 const previous=globalThis.fetch
 globalThis.fetch=async(uri)=>{
  if(String(uri).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-order-token',expires_in:3600}})
  return Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',
   processMessage:'조회 조건을 확인하세요'},dataBody:{}})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-korean-diagnostic'},1,saturday)
  assert.equal(found.partial,true)
  assert.equal(found.failedReasons['20261106'],'BUSINESS_REJECTED')
  assert.equal(found.failedBusinessCodes['20261106'].processMessage,'조회 조건을 확인하세요')
 }finally{globalThis.fetch=previous}
})

test('read-only SSQM2341 retries a transient timeout only once and reports success',async()=>{
 const oldFetch=globalThis.fetch
 let requests=0
 globalThis.fetch=async uri=>{
  if(String(uri).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  requests++
  if(requests===1)throw new DOMException('simulated timeout','TimeoutError')
  return reply([])
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-transient-timeout'},1,saturday)
  assert.equal(found.partial,false)
  assert.equal(found.checkedDates.length,1)
  assert.equal(requests,2)
 }finally{globalThis.fetch=oldFetch}
})

test('UI reads own their network calls, reuse only a completed ten-second display cache, and never cache safety queries',async ctx=>{
 const before=globalThis.fetch
 let calls=0
 ctx.mock.timers.enable({apis:['Date'],now:saturday})
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-token'}})
  assert.ok(String(url).endsWith('/api/v1/ssqm2341'))
  calls++
  return reply()
 }
 try{
  const viewEnv={...env,KB_APP_KEY:'order-view-concurrency'}
  const [a,b]=await Promise.all([
   listKbRecentOrdersForView(viewEnv,1,saturday),
   listKbRecentOrdersForView(viewEnv,1,saturday)
  ])
  assert.deepEqual(a.checkedDates,['20261106'])
  assert.deepEqual(a,b)
  assert.equal(calls,2)
  ctx.mock.timers.setTime(saturday.getTime()+1000)
  const cached=await listKbRecentOrdersForView(viewEnv,1,saturday)
  assert.equal(cached.view_cache_age_ms,1000)
  assert.equal(cached.view_checked_at,a.view_checked_at)
  assert.equal(calls,2)
  await listKbRecentOrders(viewEnv,1,saturday)
  assert.equal(calls,3)
  ctx.mock.timers.setTime(saturday.getTime()+11000)
  await listKbRecentOrdersForView(viewEnv,1,saturday)
  assert.equal(calls,4)
 }finally{globalThis.fetch=before}
})

test('observed 1861 empty history completes one day but cannot confirm an exact order',async()=>{
 const oldFetch=globalThis.fetch
 const noData={dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',
  processMessage:'조회할 자료가 없습니다.'},dataBody:{}}
 let payload=noData,status=200
 globalThis.fetch=async url=>String(url).endsWith('/oauth2/token')
  ? Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  : Response.json(payload,{status})
 const sample={...env,KB_APP_KEY:'empty-history-exact-kb'}
 try{
  const result=await listKbRecentOrders(sample,1,saturday)
  assert.equal(result.partial,false)
  assert.deepEqual(result.checkedDates,['20261106'])
  assert.deepEqual(result.orders,[])
  await assert.rejects(lookupKbOrder(sample,'20261106','123','005930','BUY'))
  for(const dataBody of [{nxt_key:'NEXT'},{Record1:[entry('123')]}]){
   payload={...noData,dataBody}
   assert.equal((await listKbRecentOrders(sample,1,saturday)).partial,true)
  }
  payload=noData
  status=503
  assert.equal((await listKbRecentOrders(sample,1,saturday)).partial,true)
 }finally{globalThis.fetch=oldFetch}
})

test('a transient HTTP 522 is retried and history must still be fully verified',async()=>{
 const before=globalThis.fetch
 let calls=0
 globalThis.fetch=async url=>{
  if(String(url).endsWith('/oauth2/token'))
   return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  if(++calls===1)return new Response('gateway timeout',{status:522})
  return Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[]}})
 }
 try{
  const found=await listKbRecentOrders({...env,KB_APP_KEY:'recent-orders-transient-522'},1,saturday)
  assert.equal(calls,2)
  assert.equal(found.partial,false)
  assert.deepEqual(found.checkedDates,['20261106'])
 }finally{globalThis.fetch=before}
})

test('one-day reconciliation survives Seoul and direct gateway failures and reports each failed route',async()=>{
 const previous=globalThis.fetch,now=new Date('2026-11-09T02:00:00Z')
 let direct=[],seoul=0
 const egress={fetch:async()=>{seoul++;return new Response('down',{status:500})}}
 globalThis.fetch=async url=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-reconcile',expires_in:3600}})
  const status=direct.shift()
  return status===200?Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[],nxt_key:''}}):new Response('down',{status})
 }
 const env={KB_APP_KEY:'reconcile-routes',KB_APP_SECRET:'mock'}
 try{
  direct=[522,200]
  const found=await listKbRecentOrders(env,1,now,egress)
  assert.equal(found.partial,false)
  assert.deepEqual(found.checkedDates,['20261109'])
  assert.deepEqual([seoul,direct.length],[1,0])
  direct=[522,503,200]
  const failed=await listKbRecentOrders(env,1,now,egress)
  assert.equal(failed.failedReasons['20261109'],'HTTP_5XX')
  assert.deepEqual(failed.failedAttempts['20261109'],['서울 HTTP 500','직접 HTTP 522','직접 HTTP 503'])
  assert.equal(direct.length,1)
 }finally{globalThis.fetch=previous}
})
