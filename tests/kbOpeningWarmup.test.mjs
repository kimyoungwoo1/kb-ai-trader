import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'

const bundle=await build({entryPoints:['worker/src/index.ts'],bundle:true,platform:'node',format:'esm',write:false})
const worker=(await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))).default

test('Korean weekday pre-open Cron warms OAuth once and writes only the encrypted cache',async ctx=>{
  const monday=new Date('2026-11-22T23:50:00Z')
  ctx.mock.timers.enable({apis:['Date'],now:monday})
  const original=globalThis.fetch
  let grants=0
  let stored
  const running=[]
  const env={KB_APP_KEY:'opening-test',KB_APP_SECRET:'test-only',PAPER_DB:{prepare(sql){
    assert.match(sql,/kb_oauth_token_cache/)
    return {async first(){return null},bind(...fields){return {async run(){stored=fields}}}}
  }}}
  globalThis.fetch=async url=>{
    assert.match(String(url),/\/oauth2\/token$/)
    grants++
    return Response.json({dataBody:{access_token:'mock-open-secret',expires_in:86400}})
  }
  try{
    const invoke=async iso=>{
      const scheduledTime=Date.parse(iso)
      ctx.mock.timers.setTime(scheduledTime)
      await worker.scheduled({scheduledTime},env,{waitUntil:promise=>running.push(promise)})
      await Promise.all(running.splice(0))
    }
    await invoke('2026-11-21T23:50:00Z') // Sunday KST
    await invoke('2026-11-22T00:01:00Z') // Inclusive UTC weekday filter fires on Sunday.
    await invoke('2026-11-22T23:49:00Z') // Minute outside the warmup window.
    assert.equal(grants,0)
    await invoke(monday.toISOString())
    assert.equal(grants,1)
    assert.ok(stored)
    assert.ok(!stored.includes('mock-open-secret'))
    for(const minute of [51,52,53,54,55,56,57,58,59])
      await invoke('2026-11-22T23:'+minute+':00Z')
    assert.equal(grants,1)
  }finally{globalThis.fetch=original}
})
