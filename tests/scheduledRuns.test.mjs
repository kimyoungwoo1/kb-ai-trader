import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'

const load=async entry=>{
 const bundle=await build({entryPoints:[entry],bundle:true,platform:'node',format:'esm',write:false})
 return import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
}
const jobs=await load('worker/src/scheduledRuns.ts')
const {CANDIDATE_SEARCH_CRON,isCandidateSearchCron,runOrderWatch,announceStalled,announceExitFailures}=jobs
const worker=(await load('worker/src/index.ts')).default
const crons=JSON.parse(readFileSync('worker/wrangler.jsonc','utf8')).triggers.crons
const [WATCH_CRON]=crons
const MINUTE=60_000

function makeEnv(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate VALUES(1,1,'PERSISTENT_50000','x')")
 const wrap=(statement,values)=>({first:async()=>statement.get(...values)??null,all:async()=>({results:statement.all(...values)}),
  run:async()=>({meta:{changes:Number(statement.run(...values).changes)}})})
 const db={prepare(text){const statement=sql.prepare(text);return {...wrap(statement,[]),bind:(...values)=>wrap(statement,values)}}}
 return {sql,env:{KB_APP_KEY:'k'+Math.random(),KB_APP_SECRET:'s',LIVE_TRADING_HARD_ENABLE:'ALLOW_REAL_50000_TRIAL_2026',PAPER_DB:db}}
}
const buy=(sql,state='FILLED')=>sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES('live-1','2026-12-28','011200','BUY',1,20000,20200,?,'77',?,?,?)")
 .run(state,state==='FILLED'?1:0,'2026-12-28T01:00:00.000Z','2026-12-28T01:00:00.000Z')
const kb=(dataBody,processCode='0011')=>Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode},dataBody})
const notices=sql=>sql.prepare('SELECT event_key,title FROM paper_notifications ORDER BY id').all().map(row=>({...row}))
const rows=(sql,table)=>sql.prepare('SELECT COUNT(*) AS n FROM '+table).get().n
// Real time, also while a test mocks the timers: how many event-loop turns the work takes depends on the machine.
const realTimeout=globalThis.setTimeout
const pause=()=>new Promise(resolve=>realTimeout(resolve,2))
async function until(done,step=()=>{}){
 const giveUp=performance.now()+20_000
 while(!done()&&performance.now()<giveUp){await pause();step()}
 return done()
}
/** Starts one trigger. */
function fire(env,cron,at){
 const waiting=[],run={done:false}
 run.finished=worker.scheduled({scheduledTime:at.getTime(),cron},env,{waitUntil:promise=>waiting.push(promise)})
  .then(()=>Promise.all(waiting)).then(()=>{run.done=true})
 return run
}

test('both triggers are deployed, and only the search trigger runs the search',()=>{
 assert.deepEqual(crons.map(isCandidateSearchCron),[false,true])
 assert.ok(isCandidateSearchCron(CANDIDATE_SEARCH_CRON.toLowerCase()))
 assert.equal(isCandidateSearchCron(undefined),false)
 const deploy=readFileSync('scripts/deploy-verified-production.mjs','utf8')
 const retired=/const retiredKeys=new Set\(\[(.*?)\]/.exec(deploy)[1].toLowerCase()
 for(const cron of crons)assert.ok(!retired.includes("'"+cron.toLowerCase()+"'"),'the deploy script must not remove '+cron)
 assert.match(deploy,/CREATE TABLE IF NOT EXISTS live_order_watch_runs/)
})

test('a search that hangs on KB does not hold up the stop loss or the fill confirmation',async ctx=>{
 const at=new Date('2026-12-29T01:00:00Z') // A scan minute.
 ctx.mock.timers.enable({apis:['Date','setTimeout'],now:at})
 const original=globalThis.fetch,sent=[],asked=[]
 globalThis.fetch=async(url,init)=>{
  const path=new URL(String(url)).pathname
  asked.push(path.split('/').pop()+(path.endsWith('ivu10140')?JSON.parse(init.body).dataBody.shrt_cd:''))
  if(path.endsWith('/oauth2/token'))return Response.json({dataBody:{access_token:'t',expires_in:86400}})
  const body=init?.body?JSON.parse(init.body).dataBody:{}
  if(path.endsWith('ivu10140'))return body.shrt_cd==='011200'?kb({now_prc:'19000',prdy_clpr:'19500'}):new Promise(()=>{})
  if(path.endsWith('ssqm1801'))return kb({Record1:[{is_no:'011200',gnrl_q:'1',ordr_psbl_q:'1'}],nxt_key:''})
  if(path.endsWith('ssam1801')){sent.push(body);return kb({ordr_no:'88'},'0005')}
  if(path.endsWith('ssqm2341'))return kb({Record1:[],nxt_key:''})
  throw new TypeError('offline')
 }
 try{
  const {sql,env}=makeEnv();buy(sql)
  sql.prepare("INSERT INTO live_universe(id,updated_at,state_json) VALUES(1,'',?)").run(JSON.stringify({list:{date:'2026-12-29',basis:'50000:4',total:900,unverified:0,
   stocks:[{code:'030200',name:'KT',turnover:20_000_000_000}]}}))
  const search=fire(env,crons[1],at)
  assert.ok(await until(()=>asked.includes('ivu10140030200'),()=>ctx.mock.timers.tick(100)),'the search is waiting for KB')
  assert.ok(!asked.includes('ivu10140011200'))
  const watch=fire(env,WATCH_CRON,at)
  assert.ok(await until(()=>watch.done),'the watch finishes')
  assert.equal(sent.length,1,'the sale is sent while the search is still running')
  assert.ok(asked.includes('ssqm2341'),'and its result is looked up')
  assert.equal(rows(sql,'live_order_watch_runs'),1)
  assert.equal(search.done,false)
  assert.equal(rows(sql,'server_paper_cron_runs'),0)
 }finally{globalThis.fetch=original}
})

test('the watch never scans or buys, and the search trigger does no off-hours job',async()=>{
 const source=readFileSync('worker/src/scheduledRuns.ts','utf8')
 const watch=source.slice(source.indexOf('export async function runOrderWatch'),source.indexOf('export async function runCandidateSearch'))
 assert.ok(!/runMonitoredScan|runLiveEntries/.test(watch))
 const order=['runLiveExits(','reconcileLiveOrders(','cancelStaleLiveOrders('].map(call=>watch.indexOf(call))
 assert.ok(order[0]>0&&order[0]<order[1]&&order[1]<order[2])
})
test('closing, token and list jobs run from the watch trigger only',async ctx=>{
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-29T06:35:00Z')})
 const original=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;throw new TypeError('offline')}
 try{
  const {sql,env}=makeEnv()
  sql.exec("INSERT INTO live_order_watch_runs VALUES(1,'x',0,0,NULL)")
  for(const minute of ['06:35','06:36','06:40','06:45']){
   const at=new Date('2026-12-29T'+minute+':00Z');ctx.mock.timers.setTime(at.getTime())
   await fire(env,crons[1],at).finished
  }
  assert.equal(calls,0);assert.equal(rows(sql,'live_order_watch_runs'),1)
  const close=new Date('2026-12-29T06:35:00Z');ctx.mock.timers.setTime(close.getTime())
  await fire(env,WATCH_CRON,close).finished
  assert.equal(rows(sql,'live_order_watch_runs'),0,'old records are pruned')
 }finally{globalThis.fetch=original}
})

test('each job reports the other one once it stops leaving records',async()=>{
 const {sql,env}=makeEnv(),at=text=>new Date('2026-12-29T'+text+':00Z')
 const add=(table,time)=>table==='watch'
  ?sql.prepare('INSERT INTO live_order_watch_runs VALUES(?,?,0,0,NULL)').run(Math.floor(time/MINUTE),time.toISOString())
  :sql.prepare("INSERT INTO server_paper_cron_runs(slot,started_at,finished_at,result,message) VALUES(?,'',?,'idle','')").run(Math.floor(time/MINUTE),time.toISOString())
 // Never ran yet: right after the first deployment.
 assert.equal(await announceStalled(env,'watch',at('02:00')),false)
 add('watch',new Date('2026-12-28T06:29:00Z'));add('search',new Date('2026-12-28T06:29:00Z'))
 // The night before counts from the open only.
 assert.equal(await announceStalled(env,'watch',at('00:04')),false)
 assert.equal(await announceStalled(env,'watch',at('00:05')),true)
 assert.equal(await announceStalled(env,'watch',at('00:06')),false,'not every minute')
 assert.equal(await announceStalled(env,'search',at('00:19')),false)
 assert.equal(await announceStalled(env,'search',at('00:20')),true)
 add('watch',at('02:00'));add('search',at('02:00'))
 assert.equal(await announceStalled(env,'watch',at('02:03')),false)
 assert.equal(await announceStalled(env,'search',at('02:03')),false)
 assert.equal(await announceStalled(env,'watch',at('07:00')),false,'market closed')
 assert.equal(await announceStalled(env,'watch',new Date('2026-12-31T02:00:00Z')),false,'holiday')
 assert.deepEqual(notices(sql).map(row=>row.title),['KB AI TRADER · 주문 감시 멈춤','KB AI TRADER · 매수 후보 검사 멈춤'])
})

test('three failed stop-loss checks send one notice even right after a scan error notice, then a recovery',async()=>{
 const {sql,env}=makeEnv(),now=new Date('2026-12-29T01:00:00Z')
 let slot=100
 const add=async failed=>{sql.prepare('INSERT INTO live_order_watch_runs VALUES(?,?,1,?,?)').run(slot++,now.toISOString(),failed,failed?'011200 시세 응답 없음':null);await announceExitFailures(env,now)}
 sql.prepare("INSERT INTO paper_notifications(event_key,kind,title,body,created_at) VALUES('error:1','error','scan','',?)").run(new Date().toISOString())
 await add(1);await add(1)
 assert.equal(notices(sql).length,1)
 await add(1);await add(1)
 assert.equal(notices(sql).length,2)
 await add(0);await add(0)
 assert.deepEqual(notices(sql).map(row=>row.title).slice(1),['KB AI TRADER · 보유 종목 매도 감시 연속 실패','KB AI TRADER · 보유 종목 매도 감시 복구'])
})

test('a watch whose log cannot be written still confirms fills and cancels',async ctx=>{
 ctx.mock.timers.enable({apis:['Date'],now:new Date('2026-12-29T01:01:00Z')})
 const {sql,env}=makeEnv();sql.exec('DROP TABLE live_order_watch_runs');buy(sql,'ACCEPTED')
 env.KB_APP_KEY='log-down'
 const original=globalThis.fetch,asked=[]
 globalThis.fetch=async url=>{const path=new URL(String(url)).pathname;asked.push(path.split('/').pop())
  return path.endsWith('/oauth2/token')?Response.json({dataBody:{access_token:'t',expires_in:86400}}):kb({Record1:[],nxt_key:''})}
 try{
  await runOrderWatch(env,async()=>({results:[]}),'market',new Date('2026-12-29T01:01:00Z'),new Date('2026-12-29T01:01:00Z'))
  assert.ok(asked.includes('ssqm2341'))
 }finally{globalThis.fetch=original}
})
