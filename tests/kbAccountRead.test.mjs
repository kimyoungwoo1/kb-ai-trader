import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const result=await build({entryPoints:['worker/src/kbAccountRead.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {readKbAccountJson,accountRead,accountScreenTurns,accountReadFailureText}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const run=()=>readKbAccountJson('https://developer.kbsec.com:32484/api/v1/ssqm1801',{Authorization:'Bearer mock'},{})

test('temporary upstream 502 HTML is retried once and recovers',async()=>{
 const old=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return calls===1?new Response('<html>Bad Gateway</html>',{status:502,headers:{'content-type':'text/html'}}):Response.json({dataBody:{Record1:[]}})}
 try{
  const r=await run()
  assert.equal(r.success,true)
  assert.equal(calls,2)
 }finally{globalThis.fetch=old}
})
test('temporary upstream 522 HTML is retried once and recovers',async()=>{
 const old=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return calls===1?new Response('<html>Bad Gateway</html>',{status:522,headers:{'content-type':'text/html'}}):Response.json({dataBody:{Record1:[]}})}
 try{
  const r=await run()
  assert.equal(r.success,true)
  assert.equal(calls,2)
 }finally{globalThis.fetch=old}
})
test('repeated 502 HTML fails closed with safe status/type not body or credentials',async()=>{
 const old=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return new Response('<html>account=SECRET</html>',{status:502,headers:{'content-type':'text/html'}})}
 try{
  const r=await run()
  assert.equal(r.success,false)
  assert.equal(r.status,502)
  assert.equal(r.issue,'NON_JSON')
  assert.equal(r.contentType,'text/html')
  assert.equal(r.retried,true)
  assert.equal(calls,2)
  assert.ok(!JSON.stringify(r).includes('SECRET'))
 }finally{globalThis.fetch=old}
})
test('invalid HTTP 200 page is never retried or interpreted as account data',async()=>{
 const old=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return new Response('<html>Login</html>',{status:200,headers:{'content-type':'text/html'}})}
 try{
  const r=await run()
  assert.equal(r.success,false)
  assert.equal(r.status,200)
  assert.equal(r.issue,'NON_JSON')
  assert.equal(calls,1)
 }finally{globalThis.fetch=old}
})
test('upstream 401 is never retried and non-JSON body is not exposed',async()=>{
 const old=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;return new Response('unauthorized',{status:401})}
 try{
  const r=await run()
  assert.equal(r.success,false)
  assert.equal(r.status,401)
  assert.equal(calls,1)
 }finally{globalThis.fetch=old}
})

const holdingsUrl = 'https://developer.kbsec.com:32484/api/v1/ssqm1801'
const holdingsInit = {method:'POST',body:'{}'}
// Node may garbage-collect an unreferenced Request, and its signal then never fires.
const heldRequests=[]

const turns = (...starts) => starts.map((startMs,index)=>({route:index%2?'direct':'private',startMs,timeoutMs:200}))

test('a prompt holdings response does not start a backup read',async()=>{
 const saved=globalThis.fetch
 let direct=0
 globalThis.fetch=async()=>{direct++;return Response.json({})}
 try{
  for(const status of [200,401,429]){
   const read=accountRead({fetch:async()=>new Response(null,{status})},turns(0,1000))
   assert.equal((await read(holdingsUrl,holdingsInit)).status,status)
  }
  assert.equal(direct,0)
 }finally{globalThis.fetch=saved}
})

test('a slow private holdings read starts a backup and aborts the losing request',async()=>{
 const saved=globalThis.fetch
 let primarySignal,direct=0
 globalThis.fetch=async()=>{direct++;return Response.json({route:'direct'})}
 const read=accountRead({fetch(request){
  heldRequests.push(request)
  primarySignal=request.signal
  return new Promise((_,reject)=>primarySignal.addEventListener('abort',()=>reject(primarySignal.reason),{once:true}))
 }},turns(0,1))
 try{
  assert.deepEqual(await (await read(holdingsUrl,holdingsInit)).json(),{route:'direct'})
  assert.equal(direct,1)
  assert.equal(primarySignal.aborted,true)
 }finally{globalThis.fetch=saved}
})

test('gateway failure on the backup does not hide a usable private response',async()=>{
 const saved=globalThis.fetch
 let finish
 globalThis.fetch=async()=>{
  setTimeout(()=>finish(Response.json({route:'private'})),5)
  return new Response(null,{status:522})
 }
 try{
  const read=accountRead({fetch:()=>new Promise(resolve=>{finish=resolve})},turns(0,1))
  assert.deepEqual(await (await read(holdingsUrl,holdingsInit)).json(),{route:'private'})
 }finally{globalThis.fetch=saved}
})

test('dashboard direct fallback uses its own deadline when the binding fails',async()=>{
 const original=globalThis.fetch
 const keepAlive=setInterval(()=>{},100)
 globalThis.fetch=async (_url,{signal})=>new Promise((_,reject)=>{
  signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
 })
 try{
  const read=accountRead({fetch:async()=>new Response(null,{status:502})},[{route:'private',startMs:0,timeoutMs:10},{route:'direct',startMs:5,timeoutMs:10}])
  await assert.rejects(read(holdingsUrl,holdingsInit),{name:'TimeoutError'})
 }finally{
  clearInterval(keepAlive)
  globalThis.fetch=original
 }
})

const hang=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))

for(const path of ['ssqm0004','ssqm2952','ssqm1801'])test(path+' recovers on a later turn when the first two reads hang',async()=>{
 const saved=globalThis.fetch
 const signals=[]
 globalThis.fetch=(_url,{signal})=>{signals.push(signal);return hang(signal)}
 let calls=0
 try{
  const read=accountRead({fetch(request){
   if(++calls===2)return Promise.resolve(Response.json({cash:1}))
   heldRequests.push(request);signals.push(request.signal);return hang(request.signal)
  }},turns(0,5,20,1000))
  const response=await read('https://developer.kbsec.com:32484/api/v1/'+path,holdingsInit)
  assert.deepEqual(await response.json(),{cash:1})
  assert.equal(calls,2)
  assert.equal(signals.length,2)
  assert.ok(signals.every(signal=>signal.aborted))
 }finally{globalThis.fetch=saved}
})

test('a rejection or rate limit ends the turns at once',async()=>{
 const saved=globalThis.fetch
 let direct=0,calls=0
 globalThis.fetch=async()=>{direct++;return new Response(null,{status:429})}
 try{
  const read=accountRead({fetch:async()=>{calls++;return new Response(null,{status:502})}},turns(0,5,20,30))
  assert.equal((await read(holdingsUrl,holdingsInit)).status,429)
  assert.deepEqual([calls,direct],[1,1])
 }finally{globalThis.fetch=saved}
})

test('later turns keep their start time when KB fails fast, then report the failure',async()=>{
 const saved=globalThis.fetch
 const at=[],start=Date.now()
 const fail=async()=>{at.push(Date.now()-start);return new Response(null,{status:502})}
 globalThis.fetch=fail
 try{
  assert.equal((await accountRead({fetch:fail},turns(0,500,60,90))(holdingsUrl,holdingsInit)).status,502)
  assert.equal(at.length,4)
  assert.ok(at[1]<50&&at[2]>=55&&at[3]>=85)
 }finally{globalThis.fetch=saved}
})

test('leaving the page while waiting for the next turn stops further reads',async()=>{
 const saved=globalThis.fetch
 let calls=0
 const fail=async()=>{calls++;return new Response(null,{status:502})}
 globalThis.fetch=fail
 const controller=new AbortController()
 setTimeout(()=>controller.abort(),20)
 try{
  await assert.rejects(accountRead({fetch:fail},turns(0,1,5000))(holdingsUrl,{...holdingsInit,signal:controller.signal}),{name:'AbortError'})
  assert.equal(calls,2)
 }finally{globalThis.fetch=saved}
})

test('account screen turns stay inside the read limit with at most two open per read',()=>{
 const spans=accountScreenTurns.map(t=>[t.startMs,t.startMs+t.timeoutMs+(t.route==='private'?750:0)])
 assert.ok(spans.every(([,end])=>end<20_000))
 for(const [start] of spans)assert.ok(spans.filter(([from,to])=>from<=start&&start<to).length<=2)
})

test('no reply is described in words and a KB status stays visible',()=>{
 const base={success:false,status:0,contentType:'',retried:false}
 assert.equal(accountReadFailureText('예수금',{...base,issue:'TIMEOUT'}),'KB 예수금 조회 실패 · KB가 제한 시간 안에 응답하지 않음')
 assert.match(accountReadFailureText('예수금',{...base,status:403,issue:'HTTP_ERROR'}),/KB HTTP 403/)
})
