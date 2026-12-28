import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
const bundle=await build({entryPoints:['worker/src/liveExecution.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {getLiveGate,armLiveTrading,disarmLiveTrading,processLiveFill,reconcileLiveOrders,submitManualLimitBuy,diagnoseManualBuy,diagnoseAutoBuy,resolveMissingLiveOrder,recoverMissingLiveOrder}=
  await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const REAL_DATE=globalThis.Date
const monday=new REAL_DATE('2026-11-09T00:30:00.000Z')
const holdClock=(at=monday)=>{
  globalThis.Date=class extends REAL_DATE{
    constructor(...args){super(...(args.length?args:[at.getTime()]))}
    static now(){return at.getTime()}
  }
  return ()=>{globalThis.Date=REAL_DATE}
}
const HARD='ALLOW_REAL_50000_TRIAL_2026'
const env=(key)=>({KB_APP_KEY:key,KB_APP_SECRET:'mock-only',LIVE_TRADING_HARD_ENABLE:HARD})
const stamp='2026-11-09T00:30:00.000Z'
const fill={id:'2026-11-09T00:30:00.000Z-buy-005930',at:stamp,code:'005930',side:'BUY',price:9000,quantity:1}
const activeStates=new Set(['RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED'])

test('past unknown buy with a fee-buffer reservation closes only after a complete KB day with no matching symbol',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-30T00:00:00Z') ON CONFLICT(id) DO UPDATE SET enabled=0,trading_day=NULL")
 const insert=sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'UNKNOWN',NULL,0,?,?)")
 insert.run('target','2026-11-18','028670','BUY',1,5130,5182,'2026-11-18T05:18:44Z','2026-11-18T05:18:44Z')
 insert.run('other','2026-11-17','023530','BUY',1,5130,5130,'2026-11-17T05:18:44Z','2026-11-17T05:18:44Z')
 const db={prepare(query){
  const stmt=sql.prepare(query)
  return {first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}}
 }}
 const old=globalThis.fetch
 let response
 const calls=[]
 globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname
  calls.push(path)
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock-token',expires_in:3600}})
  assert.equal(path,'/api/v1/ssqm2341')
  assert.equal(JSON.parse(init.body).dataBody.ordr_dt,'20261118')
  return response()
 }
 const ctx=env('resolve-unknown-test')
 const now=new Date('2026-11-30T01:30:00Z')
 const states=()=>sql.prepare('SELECT state FROM live_order_journal ORDER BY id').all().map(row=>row.state)
 try{
  response=()=>new Response(null,{status:502})
  assert.deepEqual(await resolveMissingLiveOrder(db,ctx,'target',now),
   {decision:'history_unavailable',day:'2026-11-18',reason:'HTTP_5XX',attempts:['직접 HTTP 502','직접 HTTP 502'],businessCode:undefined})
  assert.deepEqual(states(),['UNKNOWN','UNKNOWN'])
  response=()=>Response.json({dataHeader:{resultCode:'200',processFlag:'B',processCode:'1861',processMessage:'조회 실패'}})
  assert.deepEqual(await resolveMissingLiveOrder(db,ctx,'target',now),
   {decision:'history_unavailable',day:'2026-11-18',reason:'BUSINESS_REJECTED',attempts:undefined,businessCode:'200/1861/B'})
  assert.deepEqual(states(),['UNKNOWN','UNKNOWN'])
  response=()=>Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[{
   ordr_no:'12345',stnd_is_no:'A028670',trd_dl_ccd_nm:'매수',ordr_q:'1',ordr_uprc:'5130',tl_ccls_q:'0',nccls_q:'1'
  }]}})
  const found=await resolveMissingLiveOrder(db,ctx,'target',now)
  assert.equal(found.decision,'broker_record_found')
  assert.deepEqual(states(),['UNKNOWN','UNKNOWN'])
  const privateCalls=[]
  let privateResponse=()=>new Response(null,{status:502,headers:{'X-KB-Egress-Error':'timeout'}})
  ctx.KB_MARKET_EGRESS={async fetch(request){
   assert.equal(new URL(request.url).pathname,'/api/v1/ssqm2341')
   assert.equal((await request.json()).dataBody.ordr_dt,'20261118')
   privateCalls.push(request.headers.get('X-KB-Attempt'))
   return privateResponse()
  }}
  response=()=>{throw new DOMException('mock timeout','TimeoutError')}
  assert.equal((await resolveMissingLiveOrder(db,ctx,'target',now)).reason,'TIMEOUT')
  assert.deepEqual(states(),['UNKNOWN','UNKNOWN'])
  response=()=>Response.json({dataHeader:{resultCode:'200',processFlag:'B',processCode:'1861',processMessage:'조회할 자료가 없습니다.'}})
  privateResponse=response
  const directCalls=calls.length
  assert.equal((await resolveMissingLiveOrder(db,ctx,'target',now)).decision,'resolved')
  assert.equal(calls.length,directCalls)
  assert.deepEqual(privateCalls,['1','1'])
  assert.deepEqual(states(),['UNKNOWN','REJECTED'])
  assert.equal((await resolveMissingLiveOrder(db,ctx,'target',now)).decision,'ineligible')
  assert.ok(calls.every(path=>['/oauth2/token','/api/v1/ssqm2341'].includes(path)))
 }finally{globalThis.fetch=old;sql.close()}
})
class Db {
  constructor(){this.gate={enabled:1,trading_day:'PERSISTENT_50000'};this.rows=[];this.actions=[]}
  prepare(sql){
    const self=this
    const operation={params:[],
      bind(...params){this.params=params;return this},
      async first(){
        if(sql.startsWith('SELECT enabled,trading_day'))return self.gate
        if(sql.includes('FROM live_market_scan'))return self.scan
        if(sql.includes("trading_day=? AND side='BUY'")){
          const daily=self.rows.filter(x=>x.trading_day===this.params[0]&&x.side==='BUY')
          if(sql.includes("AND state='REJECTED'")){
            const rejected=daily.filter(x=>x.state==='REJECTED')
            return {n:rejected.length>=3?rejected.length:rejected.filter(x=>x.retry_exempt!==1).length}
          }
          return {n:daily.length}
        }
        if(sql.includes('FROM live_cancel_journal')&&sql.includes('COUNT(*)'))return {n:0}
        if(sql.includes("side='SELL' AND code=?"))return {n:self.rows.filter(x=>x.side==='SELL'&&x.code===this.params[0]).length}
        if(sql.startsWith('SELECT COUNT(*) AS n FROM live_order_journal WHERE code=? AND'))return {n:self.rows.filter(x=>x.side==='BUY'&&x.code===this.params[0]&&!['REJECTED','CANCELED'].includes(x.state)).length}
        if(sql.includes('state IN')&&sql.includes('COUNT(*)'))return {n:self.rows.filter(x=>activeStates.has(x.state)).length}
        if(sql.includes('COUNT(DISTINCT code)'))return {n:new Set(self.rows.filter(x=>x.side==='BUY'&&!['REJECTED','CANCELED'].includes(x.state)).map(x=>x.code)).size}
        if(sql.includes('COALESCE(SUM(reserved_won)'))return {n:self.rows.filter(x=>x.side==='BUY'&&!['REJECTED','CANCELED'].includes(x.state)).reduce((n,x)=>n+x.reserved_won,0)}
        throw Error('Unhandled SQL first: '+sql)
      },
      async all(){
        if(sql.includes('SELECT code FROM live_order_journal')&&sql.includes('retry_exempt=1'))return {results:self.rows.filter(x=>x.trading_day===this.params[0]&&x.side==='BUY'&&x.retry_exempt===1).map(x=>({code:x.code}))}
        if(sql.includes('SELECT * FROM live_order_journal'))return {results:self.rows.filter(x=>activeStates.has(x.state))}
        throw Error('Unhandled SQL all: '+sql)
      },
      async run(){
        self.actions.push(sql)
        if(sql.includes('INSERT INTO live_execution_gate')){
          self.gate=this.params.length===1?{enabled:0,trading_day:null}:{enabled:1,trading_day:this.params[0]}
          return {meta:{changes:1}}
        }
        if(sql.startsWith('INSERT OR IGNORE INTO live_order_journal')){
          const [id,day,code,quantity,price,reserved,created,,approval]=this.params
          const gateOk=sql.includes('enabled=0')?self.gate.enabled===0:self.gate.enabled===1&&self.gate.trading_day===approval
          if(!gateOk||self.rows.length)return {meta:{changes:0}}
          self.rows.push({id,trading_day:day,code,side:'BUY',quantity,limit_price:price,reserved_won:reserved,
            state:'RESERVED',broker_order_id:null,filled_quantity:0,created_at:created,updated_at:created})
          return {meta:{changes:1}}
        }
        if(sql.includes("SET state='SENDING'")){
          const [,proof,id,day]=this.params
          const row=self.rows.find(x=>x.id===id&&x.state==='RESERVED')
          const gateOk=sql.includes('enabled=0')?self.gate.enabled===0:self.gate.enabled===1&&day===self.gate.trading_day
          if(!row||!gateOk)return {meta:{changes:0}}
          row.state='SENDING';row.write_diagnostic=proof
          self.onClaim?.()
          return {meta:{changes:1}}
        }
        if(sql.startsWith('UPDATE live_order_journal SET write_diagnostic=')){
          const [proof,,id,pending,day]=this.params
          const row=self.rows.find(x=>x.id===id&&x.state==='SENDING'&&x.write_diagnostic===pending)
          const gateOk=sql.includes('enabled=0')?self.gate.enabled===0:self.gate.enabled===1&&day===self.gate.trading_day
          if(!row||!gateOk)return {meta:{changes:0}}
          row.write_diagnostic=proof;return {meta:{changes:1}}
        }
        if(sql.includes("SET state='REJECTED'")){
          const row=self.rows.find(x=>x.id===this.params[3]&&x.state==='SENDING'&&x.broker_order_id===null)
          if(!row)return {meta:{changes:0}}
          row.state='REJECTED';row.retry_exempt=this.params[2];row.write_diagnostic=this.params[1]
          return {meta:{changes:1}}
        }
        if(sql.includes('SET state=?,broker_order_id=?')){
          const [state,no,,proof,exempt,id]=this.params
          const row=self.rows.find(x=>x.id===id&&x.state==='SENDING')
          if(!row)return {meta:{changes:0}}
          row.state=state;row.broker_order_id=no;row.write_diagnostic=proof;row.retry_exempt=exempt;return {meta:{changes:1}}
        }
        if(sql.includes('SET state=?,filled_quantity=?')){
          const [state,filled,,id,oldState,oldFilled,brokerNo]=this.params
          const row=self.rows.find(x=>x.id===id&&x.state===oldState&&x.filled_quantity===oldFilled&&x.broker_order_id===brokerNo)
          if(!row)return {meta:{changes:0}}
          row.state=state;row.filled_quantity=filled;return {meta:{changes:1}}
        }
        throw Error('Unhandled SQL run: '+sql)
      }
    }
    return operation
  }
}
function mockBroker(opts={loseAck:false}){
 const old=globalThis.fetch,seen=[]
 globalThis.fetch=async(url,options)=>{
  const path=String(url)
  seen.push(path)
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-oauth',expires_in:3600}})
  if(path.endsWith('/api/v1/ssqm1802'))return Response.json({
    dataHeader:{resultCode:'200',processFlag:'A'},
    dataBody:{ordr_psbl_csh:'281959',mx_ordr_psbl_amt:'200000'}
  })
  if(path.endsWith('/api/v1/ssqm2952'))return Response.json({
    dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[]}
  })
  if(path.endsWith('/api/v1/ssqm1801'))return Response.json({
    dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[],nxt_key:''}
  })
  if(path.endsWith('/api/v1/ssam1802')){
    if(opts.loseAck)throw Error('simulated lost response')
    return Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode:'0005'},
      dataBody:{ordr_no:'0060000705'}})
  }
  if(path.endsWith('/api/v1/ssqm2341'))return Response.json({
    dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{nxt_key:'',Record1:[{
      ordr_no:'0060000705',stnd_is_no:'A005930',trd_dl_ccd_nm:'매수',
      ordr_q:'1',tl_ccls_q:'1',nccls_q:'0',ordr_uprc:'9000'
    }]}
  })
  throw Error('Unknown mock endpoint: '+path)
 }
 return {seen,restore:()=>globalThis.fetch=old}
}
test('automatic buy diagnostics use account reads without reserving or submitting an order',async()=>{
 const db=new Db(),broker=mockBroker(),restoreClock=holdClock()
 db.scan={state_json:JSON.stringify({scan:{
  checkedAt:stamp,candidates:[{code:'005930',name:'테스트',trigger:9000,scanAt:stamp}]
 }})}
 try{
  const result=await diagnoseAutoBuy(db,env('mock-auto-diagnostic'),monday)
  assert.equal(result.decision,'prechecks_passed')
  assert.equal(result.sample.quantity,1)
  assert.deepEqual(db.actions,[])
  assert.ok(broker.seen.some(url=>url.endsWith('/ssqm1801')))
  assert.ok(broker.seen.every(url=>!url.includes('/ssam')))
 }finally{broker.restore();restoreClock()}
})
test('production remains HARD LOCKED when execution flag is absent',async()=>{
 const db=new Db(),orig=globalThis.fetch
 let network=0
 globalThis.fetch=async()=>{network++;throw Error('must not call KB')}
 try{
  const gate=await getLiveGate(db,{KB_APP_KEY:'mock'},monday)
  assert.equal(gate.enabled,false)
  assert.equal(await processLiveFill(db,{KB_APP_KEY:'mock'},fill,monday),'locked')
  assert.equal(await armLiveTrading(db,{KB_APP_KEY:'mock'},'5만원 실주문 시작',monday),false)
  assert.equal(network,0)
  assert.equal(db.rows.length,0)
 }finally{globalThis.fetch=orig}
})
test('atomic D1 reservation/claim admits only one broker order across concurrent duplicate fills',async()=>{
 const revert=holdClock(),network=mockBroker(),db=new Db()
 try{
  const results=await Promise.all([processLiveFill(db,env('mock-concurrent'),fill,monday),
    processLiveFill(db,env('mock-concurrent'),fill,monday)])
  assert.equal(network.seen.filter(x=>x.endsWith('/api/v1/ssam1802')).length,1)
  assert.equal(db.rows.length,1)
  assert.ok(results.includes('accepted_not_filled'))
  assert.equal(db.rows[0].state,'ACCEPTED')
  assert.equal(db.rows[0].broker_order_id,'0060000705')
  const summary=await reconcileLiveOrders(db,env('mock-concurrent'))
  assert.equal(summary.updated,1)
  assert.equal(db.rows[0].state,'FILLED')
  assert.equal(db.rows[0].filled_quantity,1)
  assert.equal(network.seen.filter(x=>x.endsWith('/api/v1/ssam1802')).length,1)
 }finally{network.restore();revert()}
})
test('missing broker response permanently blocks automatic retry',async()=>{
 const revert=holdClock(),network=mockBroker({loseAck:true}),db=new Db()
 try{
  assert.equal(await processLiveFill(db,env('mock-lost-ack'),fill,monday),'unknown_order_result')
  assert.equal(db.rows[0].state,'UNKNOWN')
  assert.equal(await processLiveFill(db,env('mock-lost-ack'),fill,monday),'risk_blocked')
  assert.equal(network.seen.filter(x=>x.endsWith('/api/v1/ssam1802')).length,1)
  const state=await reconcileLiveOrders(db,env('mock-lost-ack'))
  assert.equal(state.unresolved,1)
  assert.equal(db.rows[0].state,'UNKNOWN')
 }finally{network.restore();revert()}
})
test('wrong confirmation or market closure blocks arming',async()=>{
 const db=new Db()
 assert.equal(await armLiveTrading(db,env('arm-key'),'wrong',monday),false)
 assert.equal(await armLiveTrading(db,env('arm-key'),'5만원 실주문 시작',new REAL_DATE('2026-11-08T23:00:00Z')),false)
 assert.equal(await disarmLiveTrading(db),true)
 assert.equal((await getLiveGate(db,env('arm-key'),monday)).enabled,false)
})

test('manual limit buys require auto OFF, preserve active-order claim and confirmed quantity',async()=>{
 const revert=holdClock(),network=mockBroker(),db=new Db()
 const input={id:'4f835176-818a-4b7c-8f10-1b55beaa00ab',code:'005930',quantity:1,price:45000}
 const config=env('mock-manual-limit')
 try{
  assert.equal(await submitManualLimitBuy(db,config,input,monday),'manual_locked')
  assert.equal(network.seen.length,0)
  await disarmLiveTrading(db)
  assert.equal(await submitManualLimitBuy(db,config,{...input,price:49505},monday),'budget_exceeded')
  assert.equal(network.seen.length,0)
  const results=await Promise.all([
    submitManualLimitBuy(db,config,input,monday),
    submitManualLimitBuy(db,config,input,monday),
  ])
  assert.equal(results.filter(value=>value==='accepted_not_filled').length,1)
  assert.equal(network.seen.filter(url=>url.endsWith('/api/v1/ssam1802')).length,1)
  assert.equal(db.rows[0].quantity,1)
  assert.equal(db.rows[0].id,'manual-buy-'+input.id)
  assert.equal(db.gate.enabled,0)
 }finally{network.restore();revert()}
})

test('persistent approval waits outside regular hours and places an eligible next-day buy without rearming',async()=>{
 const tomorrow=new REAL_DATE('2026-11-10T00:35:00.000Z')
 const revert=holdClock(tomorrow),network=mockBroker(),db=new Db()
 const config=env('mock-persistent-approval')
 const closed=new REAL_DATE('2026-11-09T08:00:00.000Z')
 try{
  assert.equal((await getLiveGate(db,{...config,LIVE_TRADING_HARD_ENABLE:'ALLOW_REAL_10000_TRIAL_2026'},tomorrow)).armed,false)
  db.gate.trading_day='PERSISTENT'
  assert.equal((await getLiveGate(db,config,tomorrow)).armed,false,'legacy persistent approvals cannot enable 50k')
  db.gate.trading_day='2026-11-10'
  assert.equal((await getLiveGate(db,config,tomorrow)).armed,false,'legacy day approvals cannot enable 50k')
  assert.equal(await armLiveTrading(db,config,'실주문 시작',monday),false)
  assert.equal(await armLiveTrading(db,config,'5만원 실주문 시작',monday),true)
  assert.equal(db.gate.trading_day,'PERSISTENT_50000')
  assert.equal((await getLiveGate(db,config,closed)).armed,true)
  assert.equal((await getLiveGate(db,config,closed)).enabled,false)
  assert.equal((await getLiveGate(db,config,tomorrow)).enabled,true)
  assert.equal(await processLiveFill(db,config,{...fill,price:49504,quantity:9,at:tomorrow.toISOString()},tomorrow),'accepted_not_filled')
  assert.equal(db.rows[0].trading_day,'2026-11-10')
  assert.equal(db.rows[0].quantity,1)
  assert.equal(db.rows[0].limit_price,49500)
  assert.equal(db.rows[0].reserved_won,49995)
  assert.equal(network.seen.filter(url=>url.endsWith('/api/v1/ssqm2341')).length,1)
  assert.equal(await disarmLiveTrading(db),true)
  assert.equal((await getLiveGate(db,config,tomorrow)).armed,false)
 }finally{network.restore();revert()}
})


test('a lock after claiming an automatic buy closes the unsent row without calling KB order submission',async()=>{
 const db=new Db(),broker=mockBroker(),restoreClock=holdClock()
 db.onClaim=()=>{db.gate={enabled:0,trading_day:null}}
 try{
  assert.equal(await processLiveFill(db,env('mock-disarmed-claim'),fill,monday),'disarmed_after_claim')
  assert.equal(db.rows[0].state,'REJECTED')
  assert.ok(broker.seen.every(url=>!url.includes('/ssam')))
 }finally{broker.restore();restoreClock()}
})

test('buy account read failures identify the failed prechecks without reserving or sending an order',async()=>{
 const restoreClock=holdClock()
 const broker=mockBroker()
 const fallback=globalThis.fetch
 const seen=[]
 let blocked=[]
 globalThis.fetch=async(url,options)=>{
  const path=new URL(String(url)).pathname
  seen.push(path)
  if(blocked.some(api=>path.endsWith('/'+api)))return new Response(null,{status:522})
  return fallback(url,options)
 }
 try{
  for(const [apis,decision] of [
   [['ssqm1802'],'buying_power_unverified'],
   [['ssqm2952'],'buy_holdings_unverified'],
   [['ssqm1802','ssqm1801'],'buy_account_checks_failed'],
  ]){
   blocked=apis
   const db=new Db()
   assert.equal(await processLiveFill(db,env('mock-precheck-'+decision),fill,monday),decision)
   assert.deepEqual(db.actions,[])
  }
  assert.ok(seen.every(path=>!path.includes('/ssam')))
 }finally{broker.restore();restoreClock()}
})

test('a stock costing more than the orderable cash is named as such and sends no order',async()=>{
 const restoreClock=holdClock(),broker=mockBroker(),fallback=globalThis.fetch
 globalThis.fetch=async(url,options)=>String(url).endsWith('/ssqm1802')?
  Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{ordr_psbl_csh:String(fill.price),mx_ordr_psbl_amt:'200000'}}):fallback(url,options)
 try{
  const db=new Db()
  assert.equal(await processLiveFill(db,env('mock-short-cash'),fill,monday),'insufficient_cash')
  assert.deepEqual(db.actions,[])
 }finally{globalThis.fetch=fallback;broker.restore();restoreClock()}
})

test('live buy prechecks prefer private account reads and only fall back for the failing read',async()=>{
 const restoreClock=holdClock()
 const broker=mockBroker()
 const old=globalThis.fetch
 const privateCalls=[]
 const config={...env('mock-private-account'),KB_MARKET_EGRESS:{
  async fetch(request){
   const path=new URL(request.url).pathname
   if(path==='/oauth2/token')return new Response(null,{status:404})
   privateCalls.push(path)
   if(path.endsWith('/ssqm1802'))return new Response(null,{status:522})
   return Response.json({dataHeader:{resultCode:'200'},dataBody:{Record1:[],nxt_key:''}})
  },
 }}
 globalThis.fetch=async(url,options)=>String(url).endsWith('/ssqm1802')
  ?new Response(null,{status:502}):old(url,options)
 try{
  const db=new Db()
  assert.equal(await processLiveFill(db,config,fill,monday),'buying_power_unverified')
  assert.deepEqual(privateCalls.sort(),['/api/v1/ssqm1801','/api/v1/ssqm1802','/api/v1/ssqm2952'])
  assert.ok(broker.seen.every(path=>!path.includes('/ssam')))
  assert.deepEqual(db.actions,[])
 }finally{broker.restore();restoreClock()}
})

test('operator recovery requires full matching broker evidence, a locked gate and never sends a broker write',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.prepare("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,?) ON CONFLICT(id) DO UPDATE SET enabled=0,trading_day=NULL,updated_at=excluded.updated_at").run('2026-12-09T00:50:00Z')
 const insert=sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'UNKNOWN',NULL,0,?,?)")
 insert.run('recover-target','2026-12-03','047040','BUY',1,12060,12181,'2026-12-03T00:15:11Z','2026-12-03T00:15:11Z')
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const originalFetch=globalThis.fetch,calls=[]
 const ctx=env('operator-recovery-test'),now=new Date('2026-12-09T01:00:00Z')
 const row=()=>sql.prepare("SELECT * FROM live_order_journal WHERE id='recover-target'").get()
 const original={ordr_no:'12345',stnd_is_no:'A047040',trd_dl_ccd_nm:'매수',ordr_q:'1',
  tl_ccls_q:'0',nccls_q:'1',ordr_uprc:'12060',crct_cncl_ccd:'',orgn_ordr_no:''}
 let records=[original],partial=false
 globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname
  calls.push(path)
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock-recovery',expires_in:3600}})
  assert.equal(path,'/api/v1/ssqm2341')
  assert.equal(JSON.parse(init.body).dataBody.ordr_dt,'20261203')
  return partial?new Response(null,{status:503}):Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:records,nxt_key:''}})
 }
 try{
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','99999','',now)).decision,'ambiguous')
  records=[original,{...original,ordr_no:'12346'}]
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','',now)).decision,'ambiguous')
  partial=true
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','',now)).decision,'history_unavailable')
  partial=false;records=[original]
  sql.exec("UPDATE live_execution_gate SET enabled=1,trading_day='PERSISTENT_50000' WHERE id=1")
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','',now)).decision,'locked')
  assert.equal(row().state,'UNKNOWN')
  sql.exec('UPDATE live_execution_gate SET enabled=0 WHERE id=1')
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','',now)).decision,'recovered')
  assert.equal(row().state,'ACCEPTED')
  assert.equal(row().broker_order_id,'12345')
  const later=new Date(now.getTime()+180000)
  records=[{...original,nccls_q:'0'}]
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','12346',later)).decision,'cancel_unverified')
  records.push({ordr_no:'12346',orgn_ordr_no:'12345',stnd_is_no:'A047040',
   trd_dl_ccd_nm:'매수',ordr_q:'1',tl_ccls_q:'0',nccls_q:'0',ordr_uprc:'0',crct_cncl_ccd:'1주취완'})
  assert.equal((await recoverMissingLiveOrder(db,ctx,'recover-target','12345','12346',later)).decision,'recovered')
  assert.equal(row().state,'CANCELED')
  assert.equal(row().filled_quantity,0)
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM live_order_journal').get().n,1)
  assert.ok(calls.every(path=>['/oauth2/token','/api/v1/ssqm2341'].includes(path)))
 }finally{globalThis.fetch=originalFetch;sql.close()}
})

test('same-day unknown buy may be compared but only closes after 15:40 and retains its unique daily claim',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-12-09T00:00:00Z') ON CONFLICT(id) DO UPDATE SET enabled=0,trading_day=NULL")
 const insert=sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'UNKNOWN',NULL,0,?,?)")
 insert.run('manual-buy-today','2026-12-09','025750','BUY',1,890,899,'2026-12-09T01:39:37Z','2026-12-09T01:39:37Z')
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const originalFetch=globalThis.fetch,calls=[]
 const ctx=env('same-day-comparison-test')
 const morning=new Date('2026-12-09T03:16:00Z'),close=new Date('2026-12-09T06:40:00Z')
 const state=()=>sql.prepare("SELECT state FROM live_order_journal WHERE id='manual-buy-today'").get().state
 const empty=()=>Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',processMessage:'조회할 자료가 없습니다.'}})
 let answer=empty
 globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname
  calls.push(path)
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  assert.equal(path,'/api/v1/ssqm2341')
  assert.equal(JSON.parse(init.body).dataBody.ordr_dt,'20261209')
  return answer()
 }
 try{
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',new Date('2026-12-09T01:40:00Z'))).decision,'too_recent')
  assert.equal(calls.length,0)
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',morning)).decision,'no_record_today')
  assert.equal(state(),'UNKNOWN')
  answer=()=>Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[],nxt_key:'SAME'}})
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',close)).decision,'history_unavailable')
  assert.equal(state(),'UNKNOWN')
  answer=()=>Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{nxt_key:'',Record1:[{
   ordr_no:'12345',stnd_is_no:'A025750',trd_dl_ccd_nm:'매수',ordr_q:'1',tl_ccls_q:'0',nccls_q:'1',ordr_uprc:'890'
  }]}})
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',close)).decision,'broker_record_found')
  assert.equal(state(),'UNKNOWN')
  sql.exec("UPDATE live_execution_gate SET enabled=1 WHERE id=1")
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',close)).decision,'locked')
  sql.exec("UPDATE live_execution_gate SET enabled=0 WHERE id=1")
  answer=()=>{sql.exec("UPDATE live_execution_gate SET enabled=1 WHERE id=1");return empty()}
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',close)).decision,'ineligible')
  assert.equal(state(),'UNKNOWN')
  sql.exec("UPDATE live_execution_gate SET enabled=0 WHERE id=1")
  answer=empty
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-today',close)).decision,'resolved')
  assert.equal(state(),'REJECTED')
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE trading_day='2026-12-09' AND side='BUY'").get().n,1)
  assert.throws(()=>insert.run('second','2026-12-09','025750','BUY',1,890,899,close.toISOString(),close.toISOString()),/UNIQUE/)
  assert.ok(calls.every(path=>['/oauth2/token','/api/v1/ssqm2341'].includes(path)))
 }finally{globalThis.fetch=originalFetch;sql.close()}
})

test('same-day UNKNOWN recovery requires matching original KB number; same-day SENDING remains untouched',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-12-09T00:00:00Z') ON CONFLICT(id) DO UPDATE SET enabled=0,trading_day=NULL")
 sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'UNKNOWN',NULL,0,?,?)")
  .run('today','2026-12-09','025750','BUY',1,890,899,'2026-12-09T01:39:37Z','2026-12-09T01:39:37Z')
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const old=globalThis.fetch,calls=[]
 globalThis.fetch=async(url)=>{
  const path=new URL(url).pathname
  calls.push(path)
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  assert.equal(path,'/api/v1/ssqm2341')
  return Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:[{
   ordr_no:'12345',stnd_is_no:'A025750',trd_dl_ccd_nm:'매수',ordr_q:'1',tl_ccls_q:'0',nccls_q:'1',ordr_uprc:'890'
  }],nxt_key:''}})
 }
 const ctx=env('same-day-recovery-test'),now=new Date('2026-12-09T03:16:00Z')
 try{
  sql.exec("UPDATE live_order_journal SET state='SENDING'")
  assert.equal((await recoverMissingLiveOrder(db,ctx,'today','12345','',now)).decision,'ineligible')
  assert.equal(calls.length,0)
  sql.exec("UPDATE live_order_journal SET state='UNKNOWN'")
  assert.equal((await recoverMissingLiveOrder(db,ctx,'today','99999','',now)).decision,'ambiguous')
  assert.equal((await recoverMissingLiveOrder(db,ctx,'today','12345','',now)).decision,'recovered')
  const row=sql.prepare("SELECT state,broker_order_id FROM live_order_journal WHERE id='today'").get()
  assert.equal(row.state,'ACCEPTED')
  assert.equal(row.broker_order_id,'12345')
  assert.ok(calls.every(path=>['/oauth2/token','/api/v1/ssqm2341'].includes(path)))
 }finally{globalThis.fetch=old;sql.close()}
})

test('only proven unsent or reviewed explicit rejection releases a manual daily slot; UNKNOWN never releases',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 const create=sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at,write_diagnostic,retry_exempt) VALUES(?,?,?,'BUY',1,890,899,?,NULL,0,?,?,?,?)")
 const day='2026-11-09',at='2026-11-09T00:15:00Z'
 const proof={request_id:'test',tr:'SSAM1802',side:'BUY',stage:'response',outcome:'broker_rejected',post_started:true,order_number_absent:true,process_flag:'E',result_code:'401',process_code:'0021',http_status:200,journal_saved:true}
 const state=id=>sql.prepare('SELECT * FROM live_order_journal WHERE id=?').get(id)
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const old=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(new URL(url).pathname==='/oauth2/token')return Response.json({dataBody:{access_token:'mock-retry',expires_in:3600}})
  assert.ok(String(url).endsWith('/ssqm2341'))
  return Response.json({dataHeader:{resultCode:'200',processFlag:'B',processCode:'1861',processMessage:'조회할 자료가 없습니다.'}})
 }
 try{
  create.run('rejected',day,'025750','REJECTED',at,at,JSON.stringify(proof),0)
  assert.throws(()=>create.run('new',day,'025750','RESERVED',at,at,null,0),/UNIQUE/)
  assert.equal((await resolveMissingLiveOrder(db,env('retry-proof-test'),'rejected',monday)).decision,'retry_verified')
  assert.equal(state('rejected').retry_exempt,1)
  assert.equal(state('rejected').write_diagnostic,JSON.stringify(proof))
  create.run('unknown',day,'025750','UNKNOWN',at,at,null,0)
  assert.equal((await resolveMissingLiveOrder(db,env('retry-proof-test'),'unknown',monday)).decision,'no_record_today')
  assert.equal(state('unknown').retry_exempt,0)
  assert.throws(()=>create.run('duplicate',day,'025750','RESERVED',at,at,null,0),/UNIQUE/)
  assert.throws(()=>sql.exec("UPDATE live_order_journal SET retry_exempt=1 WHERE id='unknown'"),/CHECK/)
 }finally{globalThis.fetch=old;sql.close()}
})

test('manual retry preserves original failure and rechecks broker history; only one accepted order may follow',async()=>{
 const sql=new DatabaseSync(':memory:'),restoreClock=holdClock()
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),all:async()=>({results:stmt.all()}),bind(...args){return {first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const network=mockBroker(),baseFetch=globalThis.fetch
 let posts=0,lateRecord=false
 globalThis.fetch=async(url,options)=>{
  const path=new URL(String(url)).pathname
  if(path==='/api/v1/ssqm2341'&&!lateRecord)return Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',processMessage:'조회할 자료가 없습니다.'}})
  if(path==='/api/v1/ssam1802'){
   posts++
   if(posts===1)return Response.json({dataHeader:{resultCode:'401',processCode:'0021',processFlag:'E'}})
  }
  return baseFetch(url,options)
 }
 const ctx=env('manual-retry-end-to-end'),first={id:'4f835176-818a-4b7c-8f10-1b55beaa00ab',code:'005930',price:9000,quantity:1}
 const next={...first,id:'4f835176-818a-4b7c-8f10-1b55beaa00ac'}
 const row=id=>sql.prepare('SELECT * FROM live_order_journal WHERE id=?').get('manual-buy-'+id)
 try{
  assert.equal(await submitManualLimitBuy(db,ctx,first,monday),'rejected')
  assert.equal(row(first.id).retry_exempt,0)
  assert.equal(JSON.parse(row(first.id).write_diagnostic).outcome,'broker_rejected')
  assert.equal(await submitManualLimitBuy(db,ctx,next,monday),'risk_blocked')
  assert.equal(posts,1)
  // Advance only the fixture's persisted timestamp; no real-world time wait.
  sql.prepare('UPDATE live_order_journal SET updated_at=? WHERE id=?').run('2026-11-09T00:20:00Z','manual-buy-'+first.id)
  assert.equal((await resolveMissingLiveOrder(db,ctx,'manual-buy-'+first.id,monday)).decision,'retry_verified')
  lateRecord=true
  assert.equal(await submitManualLimitBuy(db,ctx,{...next,code:'000660'},monday),'duplicate_or_blocked')
  assert.equal(posts,1)
  lateRecord=false
  const results=await Promise.all([submitManualLimitBuy(db,ctx,next,monday),submitManualLimitBuy(db,ctx,{...next,id:'4f835176-818a-4b7c-8f10-1b55beaa00ad'},monday)])
  assert.equal(results.filter(x=>x==='accepted_not_filled').length,1)
  assert.equal(posts,2)
  assert.equal(row(first.id).state,'REJECTED')
  assert.equal(row(first.id).retry_exempt,1)
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM live_order_journal').get().n,2)
  assert.equal(await submitManualLimitBuy(db,ctx,{...next,id:'4f835176-818a-4b7c-8f10-1b55beaa00ae'},monday),'risk_blocked')
  assert.equal(posts,2)
 }finally{network.restore();restoreClock();sql.close()}
})
test('proven unsent manual attempts retain audit; daily three-failure ceiling stops further reservations',async()=>{
 const sql=new DatabaseSync(':memory:'),restoreClock=holdClock(),network=mockBroker(),baseFetch=globalThis.fetch
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 globalThis.fetch=async(url,options)=>{
  if(new URL(String(url)).pathname==='/api/v1/ssqm2341')return Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',processMessage:'조회할 자료가 없습니다.'}})
  return baseFetch(url,options)
 }
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),all:async()=>({results:stmt.all()}),bind(...args){return {first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>{
   const meta=stmt.run(...args)
   if(query.includes("SET state='SENDING'")&&meta.changes===1)sql.exec("UPDATE live_execution_gate SET enabled=1,trading_day='PERSISTENT_50000' WHERE id=1")
   return {meta}
  }}}
 }}}
 const ctx=env('manual-retry-unsent'),input={code:'005930',price:9000,quantity:1}
 try{
  for(let i=0;i<3;i++){
   const id='4f835176-818a-4b7c-8f10-1b55beaa000'+i
   assert.equal(await submitManualLimitBuy(db,ctx,{...input,id},monday),'disarmed_after_claim')
   const stored=sql.prepare('SELECT state,retry_exempt,write_diagnostic FROM live_order_journal WHERE id=?').get('manual-buy-'+id)
   assert.equal(stored.state,'REJECTED')
   assert.equal(stored.retry_exempt,1)
   assert.equal(JSON.parse(stored.write_diagnostic).post_started,false)
   if(i===2)assert.equal(await processLiveFill(db,ctx,fill,monday),'risk_blocked')
   sql.exec("UPDATE live_execution_gate SET enabled=0,trading_day=NULL WHERE id=1")
  }
  assert.equal(await submitManualLimitBuy(db,ctx,{...input,id:'4f835176-818a-4b7c-8f10-1b55beaa0003'},monday),'risk_blocked')
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM live_order_journal').get().n,3)
  assert.ok(network.seen.every(url=>!url.includes('/ssam')))
 }finally{network.restore();restoreClock();sql.close()}
})

test('manual rehearsal uses the actual read-only checks and never reserves or sends an order',async()=>{
 const db=new Db(),network=mockBroker(),restoreClock=holdClock()
 db.gate={enabled:0,trading_day:null}
 try{
  const report=await diagnoseManualBuy(db,env('rehearsal-only'),{code:'005930',price:9000,quantity:1},monday)
  assert.equal(report.preview.permitted,true)
  assert.equal(report.brokerWritesVerified,false)
  assert.equal(report.checks.at(-1).status,'UNVERIFIED')
  assert.deepEqual(db.actions,[])
  assert.deepEqual(db.rows,[])
  assert.ok(network.seen.some(url=>url.endsWith('/ssqm2341')))
  assert.ok(network.seen.some(url=>url.endsWith('/ssqm1801')))
  assert.ok(network.seen.every(url=>!url.includes('/ssam')))
 }finally{network.restore();restoreClock()}
})
test('recover only a pending pre-POST claim, never an already committed fence or historical SENDING',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 const db={prepare(query){const stmt=sql.prepare(query);return {first:async()=>stmt.get(),bind(...args){return {first:async()=>stmt.get(...args),run:async()=>({meta:stmt.run(...args)})}}}}}
 const pending={request_id:'test',tr:'SSAM1802',side:'BUY',stage:'pre_send',outcome:'awaiting_post_fence',duration_ms:0,post_started:false,journal_saved:true}
 const at='2026-11-09T00:15:00Z'
 sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at,write_diagnostic) VALUES('pending','2026-11-09','025750','BUY',1,890,899,'SENDING',NULL,0,?,?,?)").run(at,at,JSON.stringify(pending))
 const old=globalThis.fetch
 globalThis.fetch=async(url)=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-fence',expires_in:3600}})
  assert.ok(String(url).endsWith('/ssqm2341'))
  return Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',processMessage:'조회할 자료가 없습니다.'}})
 }
 try{
  const ctx=env('fence-recovery-test')
  const set=proof=>sql.prepare("UPDATE live_order_journal SET write_diagnostic=? WHERE id='pending'").run(proof)
  set(null)
  assert.equal((await resolveMissingLiveOrder(db,ctx,'pending',monday)).decision,'ineligible')
  set(JSON.stringify({...pending,outcome:'post_fence_committed',post_started:true}))
  assert.equal((await resolveMissingLiveOrder(db,ctx,'pending',monday)).decision,'ineligible')
  assert.equal((await recoverMissingLiveOrder(db,ctx,'pending','12345','',monday)).decision,'ambiguous')
  set(JSON.stringify(pending))
  assert.equal((await resolveMissingLiveOrder(db,ctx,'pending',monday)).decision,'retry_verified')
  const result=sql.prepare("SELECT state,retry_exempt FROM live_order_journal WHERE id='pending'").get()
  assert.equal(result.state,'REJECTED');assert.equal(result.retry_exempt,1)
  assert.equal(sql.prepare("UPDATE live_order_journal SET write_diagnostic=? WHERE id='pending' AND state='SENDING' AND write_diagnostic=?").run('late fence',JSON.stringify(pending)).changes,0)
 }finally{globalThis.fetch=old;sql.close()}
})

test('daily journal block avoids every KB read for both manual and automatic buy',async()=>{
 const db=new Db(),restoreClock=holdClock(),originalFetch=globalThis.fetch
 db.rows=[{id:'prior',trading_day:'2026-11-09',code:'005930',side:'BUY',state:'UNKNOWN',reserved_won:9000}]
 globalThis.fetch=async()=>{assert.fail('blocked buy called KB')}
 try{
  assert.equal(await processLiveFill(db,env('early-block-auto'),fill,monday),'risk_blocked')
  db.gate={enabled:0,trading_day:null}
  assert.equal(await submitManualLimitBuy(db,env('early-block-manual'),{id:'4f835176-818a-4b7c-8f10-1b55beaa00af',code:'005930',price:9000,quantity:1},monday),'risk_blocked')
 }finally{globalThis.fetch=originalFetch;restoreClock()}
})

test('verified zero-fill cancellation permits another manual order, and a held symbol is never bought twice',async()=>{
 const sql=new DatabaseSync(':memory:'),restoreClock=holdClock(),network=mockBroker(),baseFetch=globalThis.fetch
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 const db={prepare(query){const stmt=sql.prepare(query);return {
  first:async()=>stmt.get(),all:async()=>({results:stmt.all()}),bind(...args){return {first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})}}
 }}}
 const first={id:'4f835176-818a-4b7c-8f10-1b55beaa00a1',code:'005930',price:9000,quantity:1}
 const second={...first,id:'4f835176-818a-4b7c-8f10-1b55beaa00a2'}
 let posts=0
 globalThis.fetch=async(url,options)=>{
  if(new URL(String(url)).pathname==='/api/v1/ssqm2341')return Response.json({dataHeader:{resultCode:'200',processCode:'1861',processFlag:'B',processMessage:'조회할 자료가 없습니다.'}})
  if(new URL(String(url)).pathname==='/api/v1/ssam1802')return Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode:'0005'},dataBody:{ordr_no:String(++posts+10000)}})
  return baseFetch(url,options)
 }
 const ctx=env('manual-repeat-after-cancel')
 try{
  assert.equal(await submitManualLimitBuy(db,ctx,first,monday),'accepted_not_filled')
  assert.equal(await submitManualLimitBuy(db,ctx,second,monday),'risk_blocked')
  // Fixture represents an independently verified terminal cancellation.
  sql.prepare("UPDATE live_order_journal SET state='CANCELED' WHERE id=?").run('manual-buy-'+first.id)
  const results=await Promise.all([submitManualLimitBuy(db,ctx,second,monday),submitManualLimitBuy(db,ctx,second,monday)])
  assert.equal(results.filter(x=>x==='accepted_not_filled').length,1)
  assert.equal(posts,2)
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM live_order_journal").get().n,2)
  sql.prepare("UPDATE live_order_journal SET state='FILLED',filled_quantity=1 WHERE id=?").run('manual-buy-'+second.id)
  assert.equal(await submitManualLimitBuy(db,ctx,{...second,id:'4f835176-818a-4b7c-8f10-1b55beaa00a3'},monday),'duplicate_or_blocked')
  assert.equal(posts,2)
 }finally{network.restore();restoreClock();sql.close()}
})

test('a KB-declined answer without an order number is released the same day only after a full history check',async()=>{
 const sql=new DatabaseSync(':memory:'),originalFetch=globalThis.fetch
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,'2026-11-09T00:00:00Z')")
 const bound=(stmt,args=[])=>({first:async()=>stmt.get(...args),all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})})
 const db={prepare(query){const stmt=sql.prepare(query);return {...bound(stmt),bind:(...args)=>bound(stmt,args)}}}
 const at=new Date(monday.getTime()-600_000).toISOString()
 const proof={request_id:'t',tr:'SSAM1802',side:'BUY',stage:'response',outcome:'unverified_ack',duration_ms:100,post_started:true,
  http_status:200,result_code:'200',process_code:'L545',process_flag:'B',order_number_present:false,order_number_absent:true,journal_saved:true}
 const reset=(diagnostic,updated=at)=>{
  sql.exec('DELETE FROM live_order_journal')
  sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at,write_diagnostic) VALUES('declined','2026-11-09','025750','BUY',1,877,886,'UNKNOWN',NULL,0,?,?,?)")
   .run(at,updated,JSON.stringify(diagnostic))
 }
 let records=[]
 globalThis.fetch=async url=>{
  if(String(url).endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'mock-declined',expires_in:3600}})
  assert.ok(String(url).endsWith('/ssqm2341'))
  return Response.json({dataHeader:{resultCode:'200',processFlag:'A'},dataBody:{Record1:records,nxt_key:''}})
 }
 const decide=async()=>(await resolveMissingLiveOrder(db,env('declined-review'),'declined',monday)).decision
 const row=()=>({...sql.prepare('SELECT state,retry_exempt FROM live_order_journal').get()})
 try{
  reset(proof)
  assert.equal(await decide(),'retry_verified')
  assert.deepEqual(row(),{state:'REJECTED',retry_exempt:1})
  reset({...proof,order_number_absent:false})
  assert.equal(await decide(),'retry_verified','L545 is a refusal even when KB fills the number field')
  reset(proof,monday.toISOString())
  assert.equal(await decide(),'too_recent')
  // Any other ambiguous answer keeps waiting for the end of the session.
  for(const change of [{process_flag:'A'},{process_code:'L999',order_number_absent:false},{outcome:'timeout',stage:'transport'},{process_code:'0005'},{journal_saved:false}]){
   reset({...proof,...change})
   assert.equal(await decide(),'no_record_today')
   assert.equal(row().state,'UNKNOWN')
  }
  reset(proof)
  records=[{ordr_no:'10001',stnd_is_no:'A025750',trd_dl_ccd_nm:'매수',ordr_q:'1',tl_ccls_q:'0',nccls_q:'1',ordr_uprc:'877',crct_cncl_ccd:'',orgn_ordr_no:''}]
  assert.equal(await decide(),'broker_record_found')
  assert.equal(row().state,'UNKNOWN')
 }finally{globalThis.fetch=originalFetch;sql.close()}
})
