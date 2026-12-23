import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const bundle=await build({entryPoints:['worker/src/liveExecution.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {processLiveFill}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const now=new Date('2026-11-09T01:00:00Z')
const flag='ALLOW_REAL_50000_TRIAL_2026'
const reply=(dataBody,processCode='0011')=>Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode},dataBody})

// Runs one automatic buy against the production schema with a mocked KB.
async function buyAfter(rows,code='005930'){
 const sql=new DatabaseSync(':memory:'),posts=[]
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,1,'PERSISTENT_50000','2026-11-09T00:00:00Z')")
 for(const [id,side,rowCode,state,filled,at] of rows)
  sql.prepare('INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,1,9000,?,?,?,?,?,?)')
   .run(id,at.slice(0,10),rowCode,side,side==='BUY'?9090:0,state,'9'+posts.length+id.length+side.length,filled,at,at)
 const bound=(stmt,args=[])=>({first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})})
 const db={prepare(query){const stmt=sql.prepare(query);return {...bound(stmt),bind:(...args)=>bound(stmt,args)}}}
 const originalFetch=globalThis.fetch,RealDate=Date
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[now]))}static now(){return now.getTime()}}
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  if(path==='/api/v1/ssqm1802')return reply({ordr_psbl_csh:'280000',mx_ordr_psbl_amt:'280000'})
  if(['/api/v1/ssqm2952','/api/v1/ssqm1801','/api/v1/ssqm2341'].includes(path))return reply({Record1:[],nxt_key:''})
  assert.equal(path,'/api/v1/ssam1802')
  posts.push(path)
  return reply({ordr_no:'0060000705'},'0005')
 }
 try{
  const decision=await processLiveFill(db,{KB_APP_KEY:'round-trip',KB_APP_SECRET:'test',LIVE_TRADING_HARD_ENABLE:flag},
   {id:'next-signal',code,side:'BUY',price:9000,quantity:1,at:now.toISOString()},now)
  return {decision,posts:posts.length}
 }finally{globalThis.fetch=originalFetch;globalThis.Date=RealDate;sql.close()}
}
const bought=['auto-1','BUY','000660','FILLED',1,'2026-11-05T01:00:00Z']
const sold=(state,filled)=>['auto-exit','SELL','000660',state,filled,'2026-11-06T01:00:00Z']

test('a completed buy and sell releases the slot for a different symbol',async()=>{
 assert.deepEqual(await buyAfter([bought,sold('FILLED',1)]),{decision:'accepted_not_filled',posts:1})
})
test('an open position or an unfinished sell still blocks every new buy',async()=>{
 for(const rows of [[bought],[bought,sold('ACCEPTED',0)],[bought,sold('CANCELED',0)],[bought,sold('REJECTED',0)]])
  assert.deepEqual(await buyAfter(rows),{decision:'risk_blocked',posts:0})
})
test('a manual filled buy is not released by an unrelated automatic sell',async()=>{
 const manual=['manual-buy-1',...bought.slice(1)]
 assert.deepEqual(await buyAfter([manual,sold('FILLED',1)]),{decision:'risk_blocked',posts:0})
})
test('the engine never buys back a symbol it can no longer sell automatically',async()=>{
 assert.deepEqual(await buyAfter([bought,sold('FILLED',1)],'000660'),{decision:'symbol_already_traded',posts:0})
})
