import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {DatabaseSync} from 'node:sqlite'

const artifact=await build({entryPoints:['worker/src/kbToken.ts'],bundle:true,platform:'node',format:'esm',write:false})
const source=Buffer.from(artifact.outputFiles[0].contents).toString('base64')
const load=(id)=>import('data:text/javascript;base64,'+source+'#'+id)
const config={KB_APP_KEY:'shared-test-app',KB_APP_SECRET:'shared-test-secret'}
const db=()=>{
 let row=null
 return {get row(){return row},prepare(sql){
  return {
   first:async()=>{assert.match(sql,/SELECT key_fingerprint/);return row},
   bind(...args){
    if(sql.startsWith('DELETE FROM kb_oauth_token_cache')){
     return {run:async()=>{
      if(row?.key_fingerprint===args[0]&&row?.nonce_b64===args[1])row=null
      return {meta:{changes:1}}
     }}
    }
    assert.match(sql,/INSERT INTO kb_oauth_token_cache/)
    return {run:async()=>{row={key_fingerprint:args[0],nonce_b64:args[1],token_b64:args[2],expires_at:args[3]};return {meta:{changes:1}}}}
   }
  }
 }}
}

test('fresh isolates reuse an encrypted server-only KB token without issuing a second OAuth request',async()=>{
 const store=db(),env={...config,PAPER_DB:store}
 const previous=globalThis.fetch
 let issued=0
 globalThis.fetch=async(uri)=>{
  assert.match(String(uri),/\/oauth2\/token$/)
  issued++
  return Response.json({dataBody:{access_token:'mock-secret-access-token',expires_in:3600}})
 }
 try{
  const a=await load('isolate-a')
  assert.equal(await a.getKbAccessToken(env),'mock-secret-access-token')
  assert.equal(issued,1)
  assert.ok(store.row)
  assert.ok(!JSON.stringify(store.row).includes('mock-secret-access-token'))
  assert.ok(!JSON.stringify(store.row).includes(config.KB_APP_SECRET))
  const b=await load('isolate-b')
  assert.equal(await b.getKbAccessToken(env),'mock-secret-access-token')
  assert.equal(issued,1)
 }finally{globalThis.fetch=previous}
})

test('a changed KB app secret cannot decrypt or reuse old token',async()=>{
 const store=db(),env={...config,KB_APP_KEY:'rotating-test-key',PAPER_DB:store}
 const previous=globalThis.fetch
 let count=0
 globalThis.fetch=async()=>{
  count++
  return Response.json({dataBody:{access_token:'token-'+count,expires_in:3600}})
 }
 try{
  assert.equal(await (await load('rotate-a')).getKbAccessToken(env),'token-1')
  assert.equal(await (await load('rotate-b')).getKbAccessToken({...env,KB_APP_SECRET:'new-secret'}),'token-2')
  assert.equal(count,2)
 }finally{globalThis.fetch=previous}
})

test('failed D1 read/write degrades to normal KB authentication without leaking or failing',async()=>{
 const env={...config,KB_APP_KEY:'db-error-key',PAPER_DB:{prepare(){throw Error('D1 unavailable')}}}
 const original=globalThis.fetch
 let count=0
 globalThis.fetch=async()=>{count++;return Response.json({dataBody:{access_token:'fallback-token',expires_in:3600}})}
 try{
  assert.equal(await (await load('fallback')).getKbAccessToken(env),'fallback-token')
  assert.equal(count,1)
 }finally{globalThis.fetch=original}
})

test('HTTP 401 eviction removes only the rejected shared token',async()=>{
 const store=db(),env={...config,KB_APP_KEY:'revocation-key',PAPER_DB:store}
 const previous=globalThis.fetch
 let issued=0
 globalThis.fetch=async()=>Response.json({dataBody:{access_token:'token-'+(++issued),expires_in:3600}})
 try{
  const a=await load('reject-a'), b=await load('reject-b'), c=await load('reject-c')
  assert.equal(await a.getKbAccessToken(env),'token-1')
  assert.equal(await b.getKbAccessToken(env),'token-1')
  await a.revokeKbAccessToken(env,'token-1')
  assert.equal(store.row,null)
  assert.equal(await c.getKbAccessToken(env),'token-2')
  await b.revokeKbAccessToken(env,'token-1')
  assert.equal(await (await load('reject-d')).getKbAccessToken(env),'token-2')
  assert.equal(issued,2)
 }finally{globalThis.fetch=previous}
})

test('08:50 warmup replaces yesterday token expiring during the session and reuses it across isolates',async ctx=>{
 const store=db(),env={...config,KB_APP_KEY:'opening-renewal-key',PAPER_DB:store}
 const oldFetch=globalThis.fetch
 let grants=0
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-11-23T01:30:00Z')})
 globalThis.fetch=async()=>Response.json({dataBody:{access_token:'opening-token-'+(++grants),expires_in:86400}})
 try{
  const previous=await load('opening-yesterday')
  assert.equal(await previous.getKbAccessToken(env),'opening-token-1')
  ctx.mock.timers.setTime(Date.parse('2026-11-23T23:50:00Z'))
  const morning=await load('opening-morning')
  const ready=await morning.prepareKbOpeningToken(env)
  assert.equal(ready.ready,true)
  assert.equal(grants,2)
  assert.ok(ready.expiresAt>=Date.parse('2026-11-24T06:35:00Z'))
  assert.ok(!JSON.stringify(store.row).includes('opening-token-2'))
  ctx.mock.timers.setTime(Date.parse('2026-11-23T23:52:00Z'))
  const later=await load('opening-later')
  assert.equal((await later.prepareKbOpeningToken(env)).ready,true)
  assert.equal(await later.getKbAccessToken(env),'opening-token-2')
  assert.equal(grants,2)
 }finally{globalThis.fetch=oldFetch}
})

test('a failed early renewal does not erase a still-valid existing token',async ctx=>{
 const store=db(),env={...config,KB_APP_KEY:'opening-failure-key',PAPER_DB:store}
 const oldFetch=globalThis.fetch
 let grants=0
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-11-23T01:30:00Z')})
 globalThis.fetch=async()=>{
  grants++
  return grants===1?Response.json({dataBody:{access_token:'old-still-valid',expires_in:86400}}):
   new Response('temporary unavailable',{status:503})
 }
 try{
  const a=await load('opening-failure')
  await a.getKbAccessToken(env)
  const before={...store.row}
  ctx.mock.timers.setTime(Date.parse('2026-11-23T23:50:00Z'))
  await assert.rejects(a.prepareKbOpeningToken(env),/HTTP 503/)
  assert.deepEqual(store.row,before)
  assert.equal(await a.getKbAccessToken(env),'old-still-valid')
  assert.equal(grants,2)
 }finally{globalThis.fetch=oldFetch}
})

test('concurrent isolates use a single D1 OAuth issuer and the encrypted result',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec('CREATE TABLE kb_oauth_issue_lease(scope TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL); CREATE TABLE kb_oauth_token_cache(id INTEGER PRIMARY KEY,key_fingerprint TEXT,nonce_b64 TEXT,token_b64 TEXT,expires_at INTEGER)')
 const store={prepare(query){const stmt=sql.prepare(query);return {first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}}}}
 const env={...config,KB_APP_KEY:'lease-isolate-key',PAPER_DB:store}
 const old=globalThis.fetch;let grants=0
 globalThis.fetch=async()=>{grants++;await new Promise(resolve=>setTimeout(resolve,50));return Response.json({dataBody:{access_token:'leased-token',expires_in:3600}})}
 try{
  const [a,b]=await Promise.all([load('lease-a'),load('lease-b')])
  assert.deepEqual(await Promise.all([a.getKbAccessToken(env),b.getKbAccessToken(env)]),['leased-token','leased-token'])
  assert.equal(grants,1)
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM kb_oauth_issue_lease').get().n,0)
 }finally{globalThis.fetch=old;sql.close()}
})

const sqlite=()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec('CREATE TABLE kb_oauth_issue_lease(scope TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL); CREATE TABLE kb_oauth_token_cache(id INTEGER PRIMARY KEY,key_fingerprint TEXT,nonce_b64 TEXT,token_b64 TEXT,expires_at INTEGER); CREATE TABLE kb_oauth_issue_log (id INTEGER PRIMARY KEY CHECK(id=1),day TEXT NOT NULL,issued_at TEXT,failures INTEGER NOT NULL DEFAULT 0,failed_at TEXT,reason TEXT)')
 return {sql,prepare(query){const stmt=sql.prepare(query);return {first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>{const {changes}=stmt.run(...args);return {meta:{changes}}}}}}}}
}

test('issuance failures are recorded per day without secrets and shown to a waiting isolate',async ctx=>{
 const store=sqlite(),env={...config,KB_APP_KEY:'issue-log-key',PAPER_DB:store},old=globalThis.fetch
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-27T23:50:00Z')})
 let status=503
 globalThis.fetch=async()=>status===200?Response.json({dataBody:{access_token:'logged-secret',expires_in:86400}}):new Response('private body',{status})
 try{
  const a=await load('log-a')
  await assert.rejects(a.getKbAccessToken(env),/HTTP 503/)
  await assert.rejects(a.getKbAccessToken(env),/HTTP 503/)
  assert.deepEqual(await a.readKbTokenLog(store),{day:'2026-12-28',issuedAt:null,failures:2,
   failedAt:'2026-12-27T23:50:00.000Z',reason:'KB 토큰 발급 실패 (HTTP 503)'})
  // Another server run holds the lease: the page must show why it keeps failing.
  store.sql.exec("UPDATE kb_oauth_issue_lease SET owner='x'")
  const scope=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['oauth-lease',env.KB_APP_KEY,'https://developer.kbsec.com:32484'])))).toString('base64')
  store.sql.prepare('INSERT INTO kb_oauth_issue_lease VALUES(?,?,?)').run(scope,'other',Date.now()+45_000)
  await assert.rejects((await load('log-b')).getKbAccessToken(env),/발급 진행 중.*직전 실패 08:50 KB 토큰 발급 실패 \(HTTP 503\)/)
  store.sql.exec('DELETE FROM kb_oauth_issue_lease')
  ctx.mock.timers.setTime(Date.parse('2026-12-27T23:51:00Z'));status=200
  await a.getKbAccessToken(env)
  const log=await a.readKbTokenLog(store)
  assert.equal(log.issuedAt,'2026-12-27T23:51:00.000Z');assert.equal(log.failures,2)
  assert.ok(!JSON.stringify(store.sql.prepare('SELECT * FROM kb_oauth_issue_log').all()).includes('secret'))
  ctx.mock.timers.setTime(Date.parse('2026-12-28T23:50:00Z'))
  assert.equal(await a.readKbTokenLog(store),null)
 }finally{globalThis.fetch=old;store.sql.close()}
})

test('one failed server attempt is reused briefly, then KB is asked again',async ctx=>{
 const store=sqlite(),env={...config,KB_APP_KEY:'hold-failure-key',PAPER_DB:store},old=globalThis.fetch
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-28T00:10:00Z')})
 let asked=0,ok=false
 globalThis.fetch=async()=>{asked++;return ok?Response.json({dataBody:{access_token:'recovered',expires_in:86400}}):new Response('',{status:500})}
 try{
  const a=await load('hold-a')
  assert.equal(await a.ensureKbToken(env),false)
  await assert.rejects(a.getKbAccessToken(env),/HTTP 500/)
  assert.equal(asked,1)
  // A token another isolate obtained in the meantime is used at once.
  ok=true
  await (await load('hold-b')).getKbAccessToken(env)
  assert.equal(await a.getKbAccessToken(env),'recovered')
  assert.equal(asked,2)
  store.sql.exec('DELETE FROM kb_oauth_token_cache')
  const c=await load('hold-c');ok=false
  assert.equal(await c.ensureKbToken(env),false)
  ctx.mock.timers.setTime(Date.parse('2026-12-28T00:11:00Z'));ok=true
  assert.equal(await c.ensureKbToken(env),true)
 }finally{globalThis.fetch=old;store.sql.close()}
})

test('the token is asked through the Seoul route first and directly only when that route fails',async()=>{
 const egressArtifact=await build({entryPoints:['worker/market-egress/index.ts'],bundle:true,platform:'node',format:'esm',write:false})
 const seoul=(await import('data:text/javascript;base64,'+Buffer.from(egressArtifact.outputFiles[0].contents).toString('base64'))).default
 const old=globalThis.fetch,log=console.log,lines=[];let kb=0
 globalThis.fetch=async(url,init)=>{
  kb++;assert.match(String(url),/\/oauth2\/token$/)
  assert.equal(JSON.parse(init.body).dataBody.appSecret,config.KB_APP_SECRET)
  return Response.json({dataBody:{access_token:'route-token-'+kb,expires_in:3600}})
 }
 console.log=line=>lines.push(String(line))
 try{
  let seen=0
  const env=(id,egress)=>({...config,KB_APP_KEY:id,KB_MARKET_EGRESS:egress})
  const viaSeoul=env('route-seoul',{fetch:request=>{seen++;return seoul.fetch(request)}})
  assert.equal(await (await load('route-a')).getKbAccessToken(viaSeoul),'route-token-1')
  assert.equal(seen,1);assert.equal(kb,1)
  const failures=[async()=>new Response(null,{status:404}),async()=>new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}}),
   async()=>new Response(null,{status:503}),async()=>{throw new TypeError('binding')}]
  for(const [index,fail] of failures.entries()){
   const before=kb
   await (await load('route-f'+index)).getKbAccessToken(env('route-fail-'+index,{fetch:fail}))
   assert.equal(kb,before+1)
  }
  const before=kb
  await assert.rejects((await load('route-401')).getKbAccessToken(env('route-401',{fetch:async()=>new Response(null,{status:401})})),/HTTP 401/)
  assert.equal(kb,before)
  assert.ok(!lines.join().includes(config.KB_APP_SECRET)&&!lines.join().includes('route-token'))
  // Other paths still need a token, and order paths stay closed.
  const ask=path=>seoul.fetch(new Request('https://x'+path,{method:'POST',body:'{}',headers:{'X-KB-Request-ID':crypto.randomUUID(),'X-KB-Attempt':'1','X-KB-Timeout':'1000'}}))
  assert.equal((await ask('/api/v1/ivu10140')).status,400)
  assert.equal((await ask('/api/v1/ssam1802')).status,404)
 }finally{globalThis.fetch=old;console.log=log}
})

test('after the close a token that would expire during tomorrow session is replaced once',async ctx=>{
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-29T01:05:00Z')})
 const old=globalThis.fetch;let current=null,serial=0,revoked=0,acceptRevoke=true
 // Behaves like KB: a valid token is returned again with its remaining lifetime.
 globalThis.fetch=async(url,init)=>{
  const body=JSON.parse(init.body).dataBody
  if(String(url).endsWith('/oauth2/revoke')){
   if(!acceptRevoke||body.access_token!==current?.token)return Response.json({dataHeader:{processFlag:'B'}},{status:500})
   revoked++;current=null;return Response.json({dataHeader:{processFlag:'A'}})
  }
  if(!current||current.until<=Date.now())current={token:'kb-'+(++serial),until:Date.now()+86400_000}
  return Response.json({dataBody:{access_token:current.token,expires_in:Math.floor((current.until-Date.now())/1000)}})
 }
 const store=sqlite(),env={...config,KB_APP_KEY:'realign-key',PAPER_DB:store}
 const at=iso=>ctx.mock.timers.setTime(Date.parse(iso))
 try{
  const a=await load('realign-a'),b=await load('realign-b')
  assert.equal(await a.getKbAccessToken(env),'kb-1');assert.equal(await b.getKbAccessToken(env),'kb-1')
  at('2026-12-29T06:40:00Z');acceptRevoke=false
  assert.equal(await b.realignKbToken(env),'unchanged')
  assert.equal(await a.getKbAccessToken(env),'kb-1')
  at('2026-12-29T06:45:00Z');acceptRevoke=true
  assert.equal(await b.realignKbToken(env),'replaced');assert.equal(revoked,1)
  // An isolate that still remembers the revoked token follows the shared copy.
  at('2026-12-29T06:51:00Z')
  assert.equal(await a.getKbAccessToken(env),'kb-2')
  // The new token covers all of tomorrow's session, so it is left alone.
  assert.equal(await b.realignKbToken(env),'kept');assert.equal(revoked,1)
  assert.equal(b.expiresDuringNextSession(Date.parse('2026-12-29T23:51:00Z'),new Date('2026-12-29T06:40:00Z')),false)
  assert.equal(b.expiresDuringNextSession(Date.parse('2026-12-30T00:20:00Z'),new Date('2026-12-29T06:40:00Z')),true)
  assert.equal(b.expiresDuringNextSession(Date.parse('2027-01-02T01:00:00Z'),new Date('2027-01-01T06:40:00Z')),false)
  assert.equal(b.isKbTokenRealign(new Date('2026-12-29T06:40:00Z'),new Date('2026-12-29T06:40:05Z')),true)
  assert.equal(b.isKbTokenRealign(new Date('2026-12-29T05:40:00Z'),new Date('2026-12-29T05:40:05Z')),false)
 }finally{globalThis.fetch=old;store.sql.close()}
})

test('a replacement that cannot be fetched drops the revoked token instead of reusing it',async ctx=>{
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-29T01:05:00Z')})
 const old=globalThis.fetch;let down=false,asked=0
 globalThis.fetch=async url=>{
  if(String(url).endsWith('/oauth2/revoke')){down=true;return Response.json({dataHeader:{processFlag:'A'}})}
  asked++
  return down?new Response('',{status:500}):Response.json({dataBody:{access_token:'before',expires_in:asked===1?86400:66300}})
 }
 const store=sqlite(),env={...config,KB_APP_KEY:'realign-lost',PAPER_DB:store}
 try{
  const a=await load('realign-lost')
  await a.getKbAccessToken(env)
  ctx.mock.timers.setTime(Date.parse('2026-12-29T06:40:00Z'))
  assert.equal(await a.realignKbToken(env),'lost')
  assert.equal(store.sql.prepare('SELECT COUNT(*) AS n FROM kb_oauth_token_cache').get().n,0)
  await assert.rejects(a.getKbAccessToken(env),/HTTP 500/)
 }finally{globalThis.fetch=old;store.sql.close()}
})
