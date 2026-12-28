import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import { build } from 'esbuild'
const result=await build({entryPoints:['worker/src/liveTrial.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {liveTrialApi,validateTrialCandidate,observePaperFill,recordLiveDecision}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const now=new Date('2026-11-09T00:35:00.000Z')
const candidate=(overrides={})=>({eventId:'2026-11-09-buy-005930',code:'005930',name:'삼성전자',side:'BUY',quantity:1,limitPrice:9000,reason:'진입 조건',createdAt:now.toISOString(),...overrides})
function db(){
 const entries=[],settings=[],decisions=[]
 return {entries,settings,prepare(sql){
  return {
   bind(...params){return {async run(){
    if(sql.includes('live_trial_candidates')){
      const [tradingDay,eventId,code,name,quantity,price,notional,reason,createdAt]=params
      if(entries.some(e=>e.trading_day===tradingDay||e.event_id===eventId))return {meta:{changes:0}}
      entries.push({trading_day:tradingDay,event_id:eventId,code,name,quantity,price,notional,reason,createdAt})
      return {meta:{changes:1}}
    }
    if(sql.includes('live_trial_activity')){
      const [event_id,code,side,decision,checked_at]=params
      if(!decisions.some(row=>row.event_id===event_id))decisions.push({event_id,code,side,decision,checked_at})
      return {meta:{changes:1}}
    }
    if(sql.includes('live_trial_settings')){settings.push(params);return {meta:{changes:1}}}
    throw Error('Unexpected SQL '+sql)
   }}},
   async first(){return null},
   async all(){return {results:sql.includes('live_trial_activity')?decisions:entries}}
  }
 }}
}
test('hard budget, single lot size and fresh KST market session',()=>{
 assert.equal(validateTrialCandidate(candidate(),now),null)
 assert.match(validateTrialCandidate(candidate({quantity:2}),now),/수량/)
 assert.match(validateTrialCandidate(candidate({limitPrice:49505}),now),/5만원/)
 assert.match(validateTrialCandidate(candidate({limitPrice:9000.5}),now),/지정가/)
 assert.match(validateTrialCandidate(candidate({side:'SELL'}),now),/실매수/)
 assert.match(validateTrialCandidate(candidate({code:'INVALID'}),now),/종목코드/)
 assert.match(validateTrialCandidate(candidate({createdAt:'2026-11-08T23:20:00Z'}),now),/120초/)
 assert.match(validateTrialCandidate(candidate(),new Date('2026-11-08T23:00:00Z')),/정규장/)
})
test('user cannot arm, buy, sell, cancel or bypass locked real-trading mode',async()=>{
 const state=db()
 for(const action of ['enable','order','buy','sell','cancel']){
  const resp=await liveTrialApi(state,{action})
  assert.equal(resp.status,423)
  assert.equal((await resp.json()).enabled,false)
 }
 const status=await (await liveTrialApi(state,{action:'status'})).json()
 assert.equal(status.enabled,false)
 assert.equal(status.brokerOrdersVerified,false)
 assert.equal(status.limits.budget,50000)
 assert.equal(status.limits.maxDailyBuys,3)
})
test('audit only uses committed BUY fill, one unique candidate per day, never brokers',async()=>{
 const state=db()
 const fill={id:'2026-11-09-buy-005930',at:now.toISOString(),code:'005930',name:'삼성전자',side:'BUY',quantity:1,price:9000,reason:'진입 조건'}
 assert.equal(await observePaperFill(state,fill,now),true)
 assert.equal(await observePaperFill(state,fill,now),false)
 assert.equal(await observePaperFill(state,{...fill,id:'other',code:'000660'},now),false)
 assert.equal(await observePaperFill(state,{...fill,id:'over',price:50000},now),false)
 assert.equal(await observePaperFill(state,{...fill,side:'SELL'},now),false)
 assert.equal(state.entries.length,1)
 assert.equal(state.entries[0].notional,9000)
})

test('a later order result replaces a precheck hold of the same signal and is then final',async()=>{
 const sql=new DatabaseSync(':memory:')
 sql.exec('CREATE TABLE live_trial_activity (event_id TEXT PRIMARY KEY, code TEXT NOT NULL, side TEXT NOT NULL, decision TEXT NOT NULL, checked_at TEXT NOT NULL)')
 const state={prepare:text=>({bind:(...params)=>({run:async()=>sql.prepare(text).run(...params)})})}
 const fill={id:'retried-signal',code:'011200',side:'BUY'}
 const later=new Date(now.getTime()+60_000)
 const saved=()=>({...sql.prepare('SELECT decision,checked_at FROM live_trial_activity').get()})
 try{
  await recordLiveDecision(state,fill,'buy_holdings_unverified',now)
  await recordLiveDecision(state,fill,'duplicate_or_blocked',later)
  assert.deepEqual(saved(),{decision:'buy_holdings_unverified',checked_at:now.toISOString()})
  await recordLiveDecision(state,fill,'accepted_not_filled',later)
  await recordLiveDecision(state,fill,'rejected',new Date(later.getTime()+60_000))
  assert.deepEqual(saved(),{decision:'accepted_not_filled',checked_at:later.toISOString()})
 }finally{sql.close()}
})

test('broker decision stays available through status and keeps the original result on replay',async()=>{
 const state=db()
 const fill={id:'progress-sample',code:'005930',side:'BUY'}
 await recordLiveDecision(state,fill,'account_not_verified',now)
 await recordLiveDecision(state,fill,'duplicate_or_blocked',now)
 await recordLiveDecision(state,{...fill,id:'locked-fill'},'locked',now)
 const status=await (await liveTrialApi(state,{action:'status'})).json()
 assert.equal(status.enabled,false)
 assert.deepEqual(status.progress.decisions,[{
  event_id:fill.id,code:fill.code,side:'BUY',decision:'account_not_verified',checked_at:now.toISOString()
 }])
})

test('manual status reads gate and journal only, not automatic candidates and activity',async()=>{
 const reads=[]
 const state={prepare(sql){reads.push(sql);return {first:async()=>null,all:async()=>({results:[]})}}}
 const result=await (await liveTrialApi(state,{action:'manualStatus'})).json()
 assert.equal(result.success,true)
 assert.equal(result.enabled,false)
 assert.equal(reads.length,2)
 assert.ok(reads.every(sql=>!sql.includes('live_trial_candidates')&&!sql.includes('server_paper_cron_runs')&&!sql.includes('live_trial_activity')))
 assert.ok(Array.isArray(result.orders))
})
