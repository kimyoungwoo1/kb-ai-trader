import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const load=async entry=>import('data:text/javascript;base64,'+Buffer.from((await build({entryPoints:[entry],bundle:true,platform:'node',format:'esm',write:false})).outputFiles[0].contents).toString('base64'))
const {closeManualPosition}=await load('worker/src/liveExecution.ts')
const {readLiveBuyJournalSummary}=await load('worker/src/liveOrderJournal.ts')

const id='manual-buy-4f835176-818a-4b7c-8f10-1b55beaa00a1',code='025750'
const now=new Date('2026-11-10T03:00:00Z')
const reply=dataBody=>Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody})
const line=(side,filled,no)=>({ordr_no:no,stnd_is_no:'A'+code,trd_dl_ccd_nm:side,ordr_q:'1',tl_ccls_q:String(filled),nccls_q:String(1-filled),ordr_uprc:'890',crct_cncl_ccd:'',orgn_ordr_no:''})
const bought=line('매수',1,'10001'),sold=line('매도',1,'10002')

async function scenario({rows=[bought,sold],held=0,armed=0,state='FILLED',historyFails=false,sellDay='20261110'}={}){
 const sql=new DatabaseSync(':memory:'),paths=[]
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.prepare("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,?,?,'2026-11-09T00:00:00Z')").run(armed,armed?'PERSISTENT_50000':null)
 sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at,write_diagnostic) VALUES(?,'2026-11-10',?,'BUY',1,890,899,?,'10001',?,?,?,?)")
  .run(id,code,state,state==='ACCEPTED'?0:1,'2026-11-10T01:00:00Z','2026-11-10T01:00:00Z',JSON.stringify({outcome:'accepted'}))
 const bound=(stmt,args=[])=>({first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})})
 const db={prepare(query){const stmt=sql.prepare(query);return {...bound(stmt),bind:(...args)=>bound(stmt,args)}}}
 const originalFetch=globalThis.fetch
 globalThis.fetch=async(url,options)=>{
  const path=new URL(String(url)).pathname
  paths.push(path)
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  if(path==='/api/v1/ssqm2341'){
   if(historyFails)return new Response(null,{status:403})
   return reply({nxt_key:'',Record1:JSON.parse(options.body).dataBody.ordr_dt===sellDay?rows:[]})
  }
  if(path==='/api/v1/ssqm2952')return reply({Record1:held?[{is_cd:code,hld_q:String(held)}]:[]})
  if(path==='/api/v1/ssqm1801')return reply({nxt_key:'',Record1:held?[{is_no:code,gnrl_q:String(held)}]:[]})
  throw Error('Unexpected endpoint '+path)
 }
 try{
  const before=(await readLiveBuyJournalSummary(db,'2026-11-11')).symbols
  const env={KB_APP_KEY:'manual-close',KB_APP_SECRET:'test'}
  const {decision}=await closeManualPosition(db,env,id,now)
  const repeated=decision==='closed'?(await closeManualPosition(db,env,id,now)).decision:null
  const after=await readLiveBuyJournalSummary(db,'2026-11-11')
  assert.ok(paths.every(path=>!path.includes('/ssam')),'closing must never send an order')
  const saved=sql.prepare('SELECT write_diagnostic FROM live_order_journal').get()
  return {decision,repeated,before,after,proof:JSON.parse(saved.write_diagnostic)}
 }finally{globalThis.fetch=originalFetch;sql.close()}
}

test('a KB-confirmed sale and zero holdings release the slot exactly once',async()=>{
 const r=await scenario()
 assert.equal(r.decision,'closed')
 assert.equal(r.repeated,'ineligible')
 assert.equal(r.before,1)
 assert.deepEqual(r.after,{dailyBuys:0,active:0,symbols:0,principal:0})
 assert.equal(r.proof.outcome,'accepted')
})
test('missing evidence, remaining shares or an armed gate keep the slot blocked',async()=>{
 const cases=[
  [{rows:[bought]},'sell_unverified'],
  [{rows:[bought,line('매도',0,'10002')]},'sell_unverified'],
  [{rows:[bought,line('매수',1,'10003'),sold]},'sell_unverified'],
  [{sellDay:'20261109'},'sell_unverified'],
  [{held:1},'still_held'],
  [{historyFails:true},'history_unavailable'],
  [{armed:1},'locked'],
  [{state:'ACCEPTED'},'ineligible'],
 ]
 for(const [options,decision] of cases){
  const r=await scenario(options)
  assert.equal(r.decision,decision,JSON.stringify(options))
  assert.equal(r.after.symbols,1)
  assert.equal(r.proof.position_closed_at,undefined)
 }
})
