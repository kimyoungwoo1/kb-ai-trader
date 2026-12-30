import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const bundle = await build({
  stdin: { contents: readFileSync('worker/src/index.ts', 'utf8') + '\nexport { service }',
    resolveDir: resolve('worker/src'), sourcefile: 'index.ts', loader: 'ts' }, bundle: true,
  platform: 'node', format: 'esm', write: false,
})
const { default: worker, service } = await import('data:text/javascript;base64,'
  + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const endpoint = 'https://kb-ai-trader.ksmsy1.workers.dev/api/kb/quotes'
const env = {
  KB_APP_KEY: 'test-key', KB_APP_SECRET: 'test-secret',
  DASHBOARD_API_KEY: 'dashboard-test-token',
  KB_BASE_URL: 'https://developer.kbsec.com:32484',
}
const quote = (code = '005930', key = env.DASHBOARD_API_KEY) => new Request(endpoint, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
  body: JSON.stringify({ stocks: [{ code }] }),
})

test('multiple existing KB price calls share the token for up to 23 hours', async () => {
  const fetchOriginal = globalThis.fetch
  const nowOriginal = Date.now
  const start = Date.parse('2026-11-06T01:00:00Z')
  let clock = start, authCalls = 0, priceCalls = 0
  Date.now = () => clock
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/oauth2/token')) {
      authCalls++
      return Response.json({ dataBody: { access_token: 'private-test-token',
        expires_in: 172800 } })
    }
    assert.ok(url.endsWith('/api/v1/ivu10140'))
    priceCalls++
    return Response.json({ dataHeader: { resultCode: '0' },
      dataBody: { now_prc: '80000', is_nm: 'TEST' } })
  }
  try {
    let response = await service.fetch(quote(), env)
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.equal(value.results[0].price, 80000)
    assert.equal(JSON.stringify(value).includes('private-test-token'), false)
    clock += 30_000
    await service.fetch(quote('035720'), env)
    clock = start + 23 * 60 * 60 * 1000 - 1
    await service.fetch(quote('030200'), env)
    assert.equal(authCalls, 1)
    assert.equal(priceCalls, 3)
    clock = start + 23 * 60 * 60 * 1000
    await service.fetch(quote('005930'), env)
    assert.equal(authCalls, 2, '23-hour cap forces a fresh token')
    assert.equal(priceCalls, 4)
  } finally {
    globalThis.fetch = fetchOriginal
    Date.now = nowOriginal
  }
})

test('a shorter KB expiry overrides the 23-hour reuse maximum', async () => {
  const fetchOriginal = globalThis.fetch
  const nowOriginal = Date.now
  let now = Date.parse('2026-11-06T01:00:00Z'), authCalls = 0
  Date.now = () => now
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/oauth2/token')) {
      authCalls++
      return Response.json({ dataBody: { access_token: 'short-expiry',
        expires_in: 120 } })
    }
    return Response.json({ dataHeader: { resultCode: '0' },
      dataBody: { now_prc: '10000' } })
  }
  try {
    const shortEnv = { ...env, KB_APP_KEY: 'short-expiry-test' }
    await service.fetch(quote(), shortEnv)
    now += 30_000
    await service.fetch(quote(), shortEnv)
    assert.equal(authCalls, 1)
    now += 70_000
    await service.fetch(quote(), shortEnv)
    assert.equal(authCalls, 2)
  } finally {
    globalThis.fetch = fetchOriginal
    Date.now = nowOriginal
  }
})

test('the quote endpoint refuses unauthenticated requests before hitting KB API', async () => {
  const fetchOriginal = globalThis.fetch
  globalThis.fetch = async () => { throw Error('do not request KB') }
  try {
    const result = await worker.fetch(quote(), env)
    assert.equal(result.status, 401)
  } finally { globalThis.fetch = fetchOriginal }
})

test('a transient KB authentication transport failure retries once without exposing credentials',async()=>{
 const previous=globalThis.fetch
 let authCalls=0
 globalThis.fetch=async(input)=>{
   if(String(input).endsWith('/oauth2/token')){
     authCalls++
     if(authCalls===1)throw new TypeError('temporary network failure')
     return Response.json({dataBody:{access_token:'retry-token',expires_in:3600}})
   }
   return Response.json({dataHeader:{resultCode:'0'},dataBody:{now_prc:'80000',is_nm:'TEST'}})
 }
 try{
   const isolatedEnv={...env,KB_APP_KEY:'retry-key'}
   const res=await service.fetch(quote(),isolatedEnv)
   assert.equal(res.status,200)
   assert.equal(authCalls,2)
 }finally{globalThis.fetch=previous}
})

test('a KB-issued authentication rejection is not retried',async()=>{
 const previous=globalThis.fetch
 let authCalls=0
 globalThis.fetch=async(input)=>{
   if(String(input).endsWith('/oauth2/token')){
     authCalls++
     return Response.json({message:'bad credentials'},{status:401})
   }
   throw Error('should not request a quote without an auth token')
 }
 try{
   const rejectedEnv={...env,KB_APP_KEY:'rejected-token-key'}
   const res=await service.fetch(quote(),rejectedEnv)
   assert.equal(res.status,502)
   assert.equal(authCalls,1)
 }finally{globalThis.fetch=previous}
})

test('an HTML 522 during OAuth is retried once and concurrent readers share recovery',async()=>{
 const previous=globalThis.fetch
 let authCalls=0,quotes=0
 globalThis.fetch=async(input)=>{
  if(String(input).endsWith('/oauth2/token')){
   authCalls++
   return authCalls===1?new Response('<html>gateway</html>',{status:522}):
    Response.json({dataBody:{access_token:'recovered-token',expires_in:3600}})
  }
  quotes++
  return Response.json({dataHeader:{resultCode:'0'},dataBody:{now_prc:'80000'}})
 }
 try{
  const isolated={...env,KB_APP_KEY:'oauth-html-522'}
  const replies=await Promise.all([service.fetch(quote(),isolated),service.fetch(quote('035720'),isolated)])
  assert.ok(replies.every(reply=>reply.status===200))
  assert.equal(authCalls,2)
  assert.equal(quotes,2)
 }finally{globalThis.fetch=previous}
})
