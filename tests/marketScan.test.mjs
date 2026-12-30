import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
const load=async entry=>{
 const output=await build({entryPoints:[entry],bundle:true,platform:'node',format:'esm',write:false})
 return import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
}
const {runMarketScan,readLiveScan,readScanReport,KbWatchUnavailable}=await load('worker/src/marketScan.ts')
const {runMonitoredScan,cronPhase}=await load('worker/src/scanMonitor.ts')
const {liveTrialApi}=await load('worker/src/liveTrial.ts')
const MINUTE=60_000
const start=new Date('2026-12-23T01:00:00Z') // Wednesday 10:00 KST, a five-minute boundary
const at=minutes=>new Date(start.getTime()+minutes*MINUTE)
const legacy=JSON.stringify({account:{cash:123},ledger:{trades:[{id:'kept'}]}})

function makeDb(){
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.prepare("INSERT INTO server_paper_state(id,revision,mode,updated_at,snapshot_json) VALUES(1,7,'running','before',?)").run(legacy)
 const statement=(text,params=[])=>({
  bind:(...values)=>statement(text,values),
  first:async()=>sql.prepare(text).get(...params)??null,
  all:async()=>({results:sql.prepare(text).all(...params)}),
  run:async()=>({meta:{changes:Number(sql.prepare(text).run(...params).changes)}}),
 })
 return {sql,prepare:text=>statement(text),runs:()=>sql.prepare('SELECT result,message FROM server_paper_cron_runs ORDER BY slot').all().map(row=>({...row}))}
}
const stock=(code,overrides={})=>({code,name:'종목'+code,price:10300,changeRate:0,volume:1_000_000,openPrice:10100,highPrice:10320,
 lowPrice:10050,averagePrice:10200,tradeValue:10_200_000_000,quoteReceivedAt:Date.now(),investorReceivedAt:Date.now(),...overrides})
const replies=(overrides={})=>{
 const calls=[]
 const post=async(path,body)=>{
  calls.push({path,body})
  const handler=overrides[path]
  if(handler)return handler(body)
  if(path==='/api/market/discover')return {success:true,candidates:['000270','030200'].map(code=>({code,name:'종목'+code,close:10000}))}
  if(path==='/api/market/investor-flow')return {success:true,results:body.stocks.map(item=>stock(item.code))}
  if(path==='/api/market/disclosures')return {success:true,complete:true,disclosures:[],total_count:0}
  if(path==='/api/market/research')return {success:true,articles:[],diagnostics:[{status:200,count:3}]}
  throw Error('unexpected path '+path)
 }
 return {post,calls,paths:()=>calls.map(call=>call.path)}
}
const useClock=(ctx,date)=>ctx.mock.timers.enable({apis:['Date'],now:date})

test('a full scan stores live candidates and leaves the retired paper ledger untouched',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies()
 const outcome=await runMarketScan(db,market.post,start)
 assert.equal(outcome.result,'scanned');assert.ok(!outcome.partial)
 const scan=await readLiveScan(db)
 assert.deepEqual(scan.candidates.map(item=>item.code),['000270','030200'])
 assert.equal(scan.checkedAt,start.toISOString())
 const paper=db.sql.prepare('SELECT revision,mode,updated_at,snapshot_json FROM server_paper_state').get()
 assert.deepEqual({...paper},{revision:7,mode:'running',updated_at:'before',snapshot_json:legacy})
})
test('scans start every five minutes and never twice for one minute',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies()
 assert.equal((await runMarketScan(db,market.post,at(1))).result,'idle')
 assert.equal(market.calls.length,0)
 const both=await Promise.all([runMarketScan(db,market.post,at(5)),runMarketScan(db,market.post,at(5))])
 assert.deepEqual(both.map(item=>item.result).sort(),['busy','scanned'])
 assert.equal((await runMarketScan(db,market.post,at(5))).result,'duplicate')
 assert.equal(market.paths().filter(path=>path==='/api/market/discover').length,1)
})
test('a partial scan judges the stocks it could read and resumes only the missing reads',async ctx=>{
 useClock(ctx,start)
 const db=makeDb()
 await runMarketScan(db,replies().post,start)
 ctx.mock.timers.setTime(at(5).getTime())
 const broken=replies({'/api/market/investor-flow':()=>({success:true,partial:true,results:[
  stock('000270'),stock('030200',{price:null,quoteError:'KB 현재가 HTTP 522',quoteReceivedAt:undefined})]})})
 const partial=await runMarketScan(db,broken.post,at(5))
 assert.equal(partial.partial,true)
 assert.match(partial.message,/1\/2종목.*030200 시세 HTTP 522/)
 assert.match(partial.message,/매수 후보 1종목/)
 const early=await readLiveScan(db)
 assert.deepEqual(early.candidates.map(item=>item.code),['000270'])
 assert.equal(early.checkedAt,at(5).toISOString())
 assert.ok(broken.paths().includes('/api/market/disclosures'))
 assert.deepEqual((await readScanReport(db)).stocks.map(item=>[item.code,item.outcome]),[['000270','candidate'],['030200','no_data']])
 ctx.mock.timers.setTime(at(6).getTime())
 const resumed=replies()
 assert.equal((await runMarketScan(db,resumed.post,at(6))).result,'scanned')
 assert.ok(!resumed.paths().includes('/api/market/discover'))
 const [flow]=resumed.calls.filter(call=>call.path==='/api/market/investor-flow')
 assert.deepEqual(flow.body.stocks.map(item=>item.code),['030200'])
 assert.equal((await readLiveScan(db)).candidates.length,2)
})
test('candidates of a partial scan survive a failed retry but keep their original expiry',async ctx=>{
 useClock(ctx,start)
 const db=makeDb()
 const half=replies({'/api/market/investor-flow':()=>({success:true,partial:true,results:[
  stock('000270'),stock('030200',{price:null,quoteError:'KB 현재가 타임아웃',quoteReceivedAt:undefined})]})})
 await runMarketScan(db,half.post,start)
 ctx.mock.timers.setTime(at(1).getTime())
 const down=replies({'/api/market/investor-flow':()=>{throw new KbWatchUnavailable('KB 현재가 타임아웃')}})
 assert.equal((await runMarketScan(db,down.post,at(1))).result,'error')
 const kept=await readLiveScan(db)
 assert.deepEqual(kept.candidates.map(item=>item.code),['000270'])
 assert.equal(kept.checkedAt,start.toISOString())
})
test('a partial scan still needs verified news and filings, and at least one quote',async ctx=>{
 useClock(ctx,start)
 const flow={'/api/market/investor-flow':()=>({success:true,partial:true,results:[
  stock('000270'),stock('030200',{price:null,quoteError:'KB 현재가 타임아웃',quoteReceivedAt:undefined})]})}
 const db=makeDb()
 await runMarketScan(db,replies({...flow,'/api/market/research':()=>{throw Error('down')}}).post,start)
 assert.equal(await readLiveScan(db),null)
 const none=makeDb(),old={quoteReceivedAt:start.getTime()-600_000}
 const outcome=await runMarketScan(none,replies({'/api/market/investor-flow':body=>({success:true,partial:true,
  results:body.stocks.map(item=>stock(item.code,old))})}).post,start)
 assert.match(outcome.message,/0\/2종목 완료 · 신규 매수 보류/)
 assert.equal(await readLiveScan(none),null)
})
test('a KB outage backs off for two minutes; other failures wait for the next schedule',async ctx=>{
 useClock(ctx,start)
 const db=makeDb()
 const down=replies({'/api/market/investor-flow':()=>{throw new KbWatchUnavailable('KB 현재가 HTTP 522')}})
 assert.equal((await runMarketScan(db,down.post,start)).result,'error')
 assert.equal((await runMarketScan(db,down.post,at(1))).result,'kb_cooldown')
 assert.equal((await runMarketScan(db,replies().post,at(2))).result,'scanned')
 const lost=replies({'/api/market/discover':()=>{throw Error('시장 후보 발견 실패')}})
 assert.equal((await runMarketScan(db,lost.post,at(5))).result,'error')
 assert.equal((await runMarketScan(db,lost.post,at(6))).result,'idle')
 assert.equal(await readLiveScan(db),null)
})
test('without a buy candidate news and filings are skipped and the scan still completes',async ctx=>{
 useClock(ctx,start)
 const weak=body=>({success:true,results:body.stocks.map(item=>stock(item.code,{changeRate:2}))})
 const db=makeDb(),market=replies({'/api/market/investor-flow':weak})
 const outcome=await runMarketScan(db,market.post,start)
 assert.equal(outcome.result,'scanned');assert.ok(!outcome.partial)
 assert.match(outcome.message,/매수 후보 0종목/)
 assert.deepEqual(market.paths().filter(path=>/disclosures|research/.test(path)),[])
 assert.deepEqual((await readLiveScan(db)).candidates,[])
 const report=await readScanReport(db)
 assert.equal(report.held,null)
 assert.ok(report.stocks.every(item=>item.outcome==='missed'))
})
test('a buy candidate is still checked against news and the filings of every scanned stock',async ctx=>{
 useClock(ctx,start)
 const one=body=>({success:true,results:body.stocks.map(item=>stock(item.code,item.code==='000270'?{}:{changeRate:2}))})
 const bad={company:'종목000270',stock_code:'000270',title:'유상증자 결정',date:'20261223',receipt_no:'1',link:''}
 const db=makeDb(),market=replies({'/api/market/investor-flow':one,
  '/api/market/disclosures':()=>({success:true,complete:true,total_count:1,disclosures:[bad]})})
 await runMarketScan(db,market.post,start)
 assert.deepEqual(market.calls.find(call=>call.path==='/api/market/disclosures').body,{complete:true,codes:['000270','030200']})
 assert.ok(market.paths().includes('/api/market/research'))
 assert.deepEqual((await readLiveScan(db)).candidates,[])
})
test('unverified news or disclosures never produce buy candidates',async ctx=>{
 useClock(ctx,start)
 for(const overrides of [
  {'/api/market/disclosures':()=>({success:true,complete:false,fetched_count:100,total_count:250})},
  {'/api/market/research':()=>{throw Error('down')}},
  {'/api/market/research':()=>({success:true,articles:[],diagnostics:[]})},
 ]){
  const db=makeDb()
  await runMarketScan(db,replies(overrides).post,start)
  assert.equal((await readLiveScan(db))?.candidates.length??0,0)
 }
})
test('nothing is scanned outside market hours or while live trading is locked',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies()
 assert.equal((await runMarketScan(db,market.post,new Date('2026-12-23T07:00:00Z'))).result,'market_closed')
 assert.equal((await runMonitoredScan(db,market.post,false,{held:0,failed:0},start)).result,'stopped')
 assert.equal(market.calls.length,0)
 assert.equal(db.runs()[0].result,'stopped')
})
test('no scan runs while no buy could go out, and scanning resumes once one can',async ctx=>{
 useClock(ctx,start)
 const cheap=[2000,2000,2000]
 for(const [reason,day,prices,state] of [['매수 시도 횟수','2026-12-23',cheap,'REJECTED'],['보유 종목 수','2026-12-22',cheap,'FILLED'],['매수 한도','2026-12-22',[50000],'FILLED']]){
  const db=makeDb(),market=replies(),filled=state==='FILLED'?1:0
  const add=(id,code,side,at,price,row=state)=>db.sql.prepare("INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?,?,?,?)")
   .run(id,day,code,side,price,side==='BUY'?price:0,row,id,row==='FILLED'?1:0,at,at)
  prices.forEach((price,index)=>add('buy-'+index,'00000'+index,'BUY',day+'T00:10:00.000Z',price))
  await runMonitoredScan(db,market.post,true,{held:filled,failed:0},start)
  assert.equal(market.calls.length,0,reason)
  const [run]=db.runs()
  assert.equal(run.result,filled?'watched':'stopped');assert.match(run.message,new RegExp(reason+'.*매수 후보 검사 쉼$'))
  const health=(await (await liveTrialApi(db,{action:'status'},{})).json()).progress.health
  assert.match(health.buyBlock,new RegExp(reason));assert.ok(health.restedAt);assert.equal(health.problem,null)
  if(!filled)continue
  // A sale that is still open does not rest the scan, and a filled one ends the block.
  add('sell','000000','SELL',day+'T00:20:00.000Z',prices[0],'ACCEPTED')
  assert.equal((await runMarketScan(db,market.post,at(5))).result,'scanned')
  db.sql.exec("UPDATE live_order_journal SET state='FILLED',filled_quantity=1 WHERE id='sell'")
  assert.equal((await runMarketScan(db,market.post,at(10))).result,'scanned')
 }
})
test('the monitor records exit checks and marks unverified holdings as an error',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies()
 await runMonitoredScan(db,market.post,true,{held:2,failed:0},at(1))
 await runMonitoredScan(db,market.post,true,{held:2,failed:1},at(2))
 await runMonitoredScan(db,market.post,true,{held:0,failed:0},at(3))
 const runs=db.runs()
 assert.deepEqual(runs.map(run=>run.result),['watched','error','idle'])
 assert.match(runs[0].message,/^보유 2종목 매도 감시 정상/)
 assert.match(runs[1].message,/^보유 종목 매도 감시 실패 1건/)
})
test('Cron runs only in weekday sessions plus one close job',()=>{
 const phase=text=>cronPhase(new Date(text),new Date(text))
 assert.equal(phase('2026-12-23T01:00:00Z'),'market')
 assert.equal(phase('2026-12-23T06:35:00Z'),'close')
 assert.equal(phase('2026-12-23T06:36:00Z'),'off')
 assert.equal(phase('2026-12-26T01:00:00Z'),'off')
})
test('the Cron checks exits before the candidate scan and entries after it',()=>{
 const source=readFileSync('worker/src/index.ts','utf8')
 const order=['await runLiveExits(','await runMonitoredScan(','await runLiveEntries('].map(call=>source.indexOf(call))
 assert.ok(order[0]>0&&order[0]<order[1]&&order[1]<order[2])
 assert.ok(!source.includes('/api/paper/'))
})

test('the scan reads the affordable low-range list instead of the flow ranking',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies()
 const list=basis=>JSON.stringify({list:{date:'2026-12-23',basis,total:900,unverified:0,
  stocks:[{code:'030200',name:'KT',turnover:20_000_000_000}]}})
 const put=db.sql.prepare("INSERT OR REPLACE INTO live_universe(id,updated_at,state_json) VALUES(1,'',?)")
 put.run(list('50000:4'))
 await runMarketScan(db,market.post,start)
 assert.ok(!market.paths().includes('/api/market/discover'))
 assert.deepEqual(market.calls[0].body.stocks.map(item=>item.code),['030200'])
 assert.equal(market.calls[0].body.quoteOnly,true)
 // A list built under other limits is ignored.
 put.run(list('50000:3'))
 ctx.mock.timers.setTime(at(5).getTime())
 await runMarketScan(db,market.post,at(5))
 assert.ok(market.paths().includes('/api/market/discover'))
})
test('without a list, stocks above the budget are not scanned',async ctx=>{
 useClock(ctx,start)
 const db=makeDb(),market=replies({'/api/market/discover':()=>({success:true,candidates:[
  {code:'005930',name:'비싼종목',close:80000},{code:'030200',name:'KT',close:46850},{code:'000270',name:'가격없음'}]})})
 await runMarketScan(db,market.post,start)
 const [flow]=market.calls.filter(call=>call.path==='/api/market/investor-flow')
 assert.deepEqual(flow.body.stocks.map(item=>item.code),['030200'])
})
test('the screen report survives an incomplete scan but never supplies candidates',async ctx=>{
 useClock(ctx,start)
 const db=makeDb()
 await runMarketScan(db,replies().post,start)
 const first=await readScanReport(db)
 assert.deepEqual(first.stocks.map(item=>item.outcome),['candidate','candidate'])
 ctx.mock.timers.setTime(at(5).getTime())
 const down=replies({'/api/market/investor-flow':()=>{throw Error('down')}})
 await runMarketScan(db,down.post,at(5))
 assert.equal(await readLiveScan(db),null)
 assert.deepEqual(await readScanReport(db),first)
 ctx.mock.timers.setTime(at(10).getTime())
 const dart=replies({'/api/market/disclosures':()=>({success:true,complete:false,fetched_count:1,total_count:2})})
 await runMarketScan(db,dart.post,at(10))
 assert.equal(await readLiveScan(db),null)
 const held=await readScanReport(db)
 assert.match(held.held,/공시 검증 미완료/)
 assert.ok(held.stocks.every(item=>item.outcome==='blocked'))
})
test('the status reply counts only today and reports the latest problem',async ctx=>{
 useClock(ctx,at(10))
 const db=makeDb()
 const run=db.sql.prepare("INSERT INTO server_paper_cron_runs(slot,started_at,finished_at,result,message) VALUES(?,?,?,?,?)")
 const add=(minutes,result,message)=>run.run(Math.floor(at(minutes).getTime()/MINUTE),'',at(minutes).toISOString(),result,message)
 add(-1440,'error','어제 오류');add(0,'scanned','정상');add(1,'idle','대기');add(5,'scan_partial','시세 보류');add(6,'scanned','정상');add(7,'idle','대기')
 const {progress}=await (await liveTrialApi(db,{action:'status'})).json()
 assert.deepEqual(progress.health,{lastRunAt:at(7).toISOString(),lastCompleteAt:at(6).toISOString(),rounds:2,completed:2,exit:null,problem:{message:'시세 보류',at:at(5).toISOString()},
  causes:[{label:'기타',count:1}],report:null,buyBlock:null,restedAt:null})
})
