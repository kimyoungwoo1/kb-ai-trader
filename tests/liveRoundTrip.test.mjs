import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const bundle=await build({entryPoints:['worker/src/liveExecution.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {processLiveFill,submitManualLimitBuy}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const now=new Date('2026-11-09T01:00:00Z')
const flag='ALLOW_REAL_50000_TRIAL_2026'
const reply=(dataBody,processCode='0011')=>Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode},dataBody})

// Runs one order against the production schema with a mocked KB.
async function tradeAfter(rows,{code='005930',price=9000,side='BUY',heldCode=null,manual=false,settled='1',orderable='1'}={}){
 const sql=new DatabaseSync(':memory:'),posts=[]
 let orderNo=9000
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,1,'PERSISTENT_50000','2026-11-09T00:00:00Z')")
 for(const [id,rowSide,rowCode,state,filled,at,won=9000] of rows)
  sql.prepare('INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?,?,?,?)')
   .run(id,at.slice(0,10),rowCode,rowSide,won,rowSide==='BUY'?won+Math.ceil(won/100):0,state,String(++orderNo),filled,at,at)
 const bound=(stmt,args=[])=>({first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})})
 const db={prepare(query){const stmt=sql.prepare(query);return {...bound(stmt),bind:(...args)=>bound(stmt,args)}}}
 const originalFetch=globalThis.fetch,RealDate=Date
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[now]))}static now(){return now.getTime()}}
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  if(path==='/api/v1/ssqm1802')return reply({ordr_psbl_csh:'280000',mx_ordr_psbl_amt:'280000'})
  if(path==='/api/v1/ssqm2952')return reply({Record1:heldCode?[{is_cd:heldCode,hld_q:'1'}]:[]})
  if(path==='/api/v1/ssqm1801')return reply({nxt_key:'',Record1:heldCode?[{is_no:heldCode,gnrl_q:settled,ordr_psbl_q:orderable}]:[]})
  if(path==='/api/v1/ssqm2341')return reply({Record1:[],nxt_key:''})
  assert.equal(path,side==='BUY'?'/api/v1/ssam1802':'/api/v1/ssam1801')
  posts.push(path)
  return reply({ordr_no:'0060000705'},side==='BUY'?'0005':'0004')
 }
 const env={KB_APP_KEY:'round-trip',KB_APP_SECRET:'test',LIVE_TRADING_HARD_ENABLE:flag}
 try{
  if(manual)sql.exec('UPDATE live_execution_gate SET enabled=0,trading_day=NULL WHERE id=1')
  const decision=manual?await submitManualLimitBuy(db,env,{id:'4f835176-818a-4b7c-8f10-1b55beaa00a1',code,price,quantity:1},now):
   await processLiveFill(db,env,{id:'next-signal',code,side,price,quantity:1,at:now.toISOString()},now)
  return {decision,posts:posts.length}
 }finally{globalThis.fetch=originalFetch;globalThis.Date=RealDate;sql.close()}
}
const at=day=>'2026-11-'+day+'T01:00:00Z'
const buy=(code,day,won=9000,id='auto-'+code)=>[id,'BUY',code,'FILLED',1,at(day),won]
const sell=(code,state,filled,day='06')=>['exit-'+code,'SELL',code,state,filled,at(day)]
const accepted={decision:'accepted_not_filled',posts:1}
const three=[buy('000660','03'),buy('000270','04'),buy('035720','05')]

test('up to three symbols may be held at once, including a filled manual buy',async()=>{
 assert.deepEqual(await tradeAfter(three.slice(0,2)),accepted)
 assert.deepEqual(await tradeAfter([buy('000660','03',900,'manual-buy-1'),three[1]]),accepted)
 assert.deepEqual(await tradeAfter(three.slice(0,2),{manual:true}),accepted)
 assert.deepEqual(await tradeAfter(three),{decision:'risk_blocked',posts:0})
})
test('a completed buy and sell releases its slot',async()=>{
 assert.deepEqual(await tradeAfter([...three,sell('000660','FILLED',1)]),accepted)
 for(const state of ['CANCELED','REJECTED'])
  assert.deepEqual(await tradeAfter([...three,sell('000660',state,0)]),{decision:'risk_blocked',posts:0})
})
test('any unfinished order still blocks a new buy',async()=>{
 for(const state of ['UNKNOWN','ACCEPTED','CANCEL_REQUESTED'])
  assert.deepEqual(await tradeAfter([buy('000660','03'),sell('000660',state,0)]),{decision:'risk_blocked',posts:0})
})
test('all positions share the 50,000 won budget',async()=>{
 const rows=[buy('000660','03',20000),buy('000270','04',19000)]
 assert.deepEqual(await tradeAfter(rows,{price:10700}),{decision:'budget_exceeded',posts:0})
 assert.deepEqual(await tradeAfter(rows,{price:10000}),accepted)
})
test('three buys may fill per day and the fourth is blocked',async()=>{
 // Sold positions free their slot but still count toward the daily limit.
 const today=['000660','000270','035720'].flatMap(code=>[buy(code,'09',900),sell(code,'FILLED',1,'09')])
 for(const manual of [false,true]){
  assert.deepEqual(await tradeAfter(today.slice(0,4),{manual}),accepted)
  assert.deepEqual(await tradeAfter(today,{manual}),{decision:'risk_blocked',posts:0})
 }
})
test('a canceled manual test order uses one automatic attempt, not the whole day',async()=>{
 const canceled=n=>['manual-buy-'+n,'BUY','000660','CANCELED',0,at('09')]
 assert.deepEqual(await tradeAfter([canceled(1)]),accepted)
 assert.deepEqual(await tradeAfter([1,2,3].map(canceled)),{decision:'risk_blocked',posts:0})
})
test('rejected automatic attempts count toward the daily limit',async()=>{
 const rejected=code=>['auto-'+code,'BUY',code,'REJECTED',0,at('09')]
 assert.deepEqual(await tradeAfter(['000660','000270'].map(rejected)),accepted)
 assert.deepEqual(await tradeAfter(['000660','000270','035720'].map(rejected)),{decision:'risk_blocked',posts:0})
})
test('the engine never buys back a symbol it can no longer sell automatically',async()=>{
 assert.deepEqual(await tradeAfter([buy('000660','03'),sell('000660','FILLED',1)],{code:'000660'}),{decision:'symbol_already_traded',posts:0})
})
test('each position can be sold while another symbol has an unfinished sell',async()=>{
 const rows=[...three,sell('000660','UNKNOWN',0)]
 for(const code of ['000270','035720'])
  assert.deepEqual(await tradeAfter(rows,{code,side:'SELL',heldCode:code}),accepted)
 assert.equal((await tradeAfter(rows,{code:'000660',side:'SELL',heldCode:'000660'})).posts,0)
})
test('shares bought today can be sold before they settle, but never more than KB says are orderable',async()=>{
 const rows=[buy('011200','09')],sale={code:'011200',side:'SELL',heldCode:'011200',settled:'0'}
 assert.deepEqual(await tradeAfter(rows,sale),accepted)
 assert.deepEqual(await tradeAfter(rows,{...sale,orderable:'0'}),{decision:'real_holding_insufficient',posts:0})
 assert.deepEqual(await tradeAfter(rows,{...sale,heldCode:null}),{decision:'real_holding_insufficient',posts:0})
})
test('a symbol the engine already holds is not bought again',async()=>{
 assert.deepEqual(await tradeAfter([buy('011200','09')],{code:'011200'}),{decision:'already_held_in_real_account',posts:0})
})
