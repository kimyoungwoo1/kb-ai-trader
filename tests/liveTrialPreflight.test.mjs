import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const output=await build({entryPoints:['worker/src/liveTrial.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {liveTrialApi}=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
test('order actions the app does not offer are refused before any broker call or write',async()=>{
 const original=globalThis.fetch
 let calls=0
 globalThis.fetch=async()=>{calls++;throw Error('must not fetch')}
 const db={prepare(){calls++;throw Error('must not touch D1')}}
 const env={KB_APP_KEY:'preflight-account-auth-test-1',KB_APP_SECRET:'secret'}
 try{
  for(const action of ['enable','buy','sell','cancel','order'])
   assert.equal((await liveTrialApi(db,{action},env)).status,423)
  assert.equal(calls,0)
 }finally{globalThis.fetch=original}
})
