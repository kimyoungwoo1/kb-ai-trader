import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const calls=[]
globalThis.liveStrategyCalls=calls
const decisions=[]
globalThis.liveStrategyDecisions=decisions
const bundle=await build({
 entryPoints:['worker/src/liveStrategy.ts'],bundle:true,platform:'node',format:'esm',write:false,
 plugins:[{name:'broker-test',setup(build){
  build.onResolve({filter:/\.\/liveExecution$/},()=>({path:'execution',namespace:'test'}))
  build.onResolve({filter:/\.\/liveTrial$/},()=>({path:'audit',namespace:'test'}))
  build.onLoad({filter:/.*/,namespace:'test'},args=>({contents:args.path==='execution'?
   `export const getLiveGate=async(db)=>({enabled:db.enabled});
    export const inspectBuyJournal=async(db)=>db.blockBuys?'risk_blocked':({dailyBuys:0});
    export const processLiveFill=async(db,env,fill)=>{globalThis.liveStrategyCalls.push(fill);if(db.sellDecision)return db.sellDecision;return fill.code===db.shortCash?'insufficient_cash':'accepted'}`:
   'export const observePaperFill=async()=>{};export const recordLiveDecision=async(db,fill,decision)=>{globalThis.liveStrategyDecisions.push(decision)}'}))
 }}],
})
const {runLiveExits,runLiveEntries}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
// The Cron runs the exit check first and the entry check after the market scan.
const runLiveStrategy=async(...args)=>{const exits=await runLiveExits(...args);await runLiveEntries(...args);return exits}
const now=new Date()
// Daily bars from the independent price history: 25 sessions ending yesterday.
let history
const bars=(close,rangePct)=>Array.from({length:25},(_,i)=>{
 const day=new Date(now.getTime()+9*3600_000-(25-i)*86400_000).toISOString().slice(0,10).replaceAll('-','')
 return `<item data="${day}|${close}|${Math.round(close*(1+rangePct/200))}|${Math.round(close*(1-rangePct/200))}|${close}|1000" />`
}).join('')
globalThis.fetch=async url=>{
 assert.match(String(url),/^https:\/\/fchart\.stock\.naver\.com\//)
 if(history===null)throw Error('history unavailable')
 return new Response(history)
}
test.beforeEach(()=>{history=bars(5100,2)})
const scanAt=new Date(now.getTime()-60_000).toISOString()
const candidate={code:'028670',name:'test',trigger:5140,ceiling:5200,scanAt}
const snapshot={scan:{checkedAt:scanAt,candidates:[candidate]}}
const db={
 enabled:true,scanReads:0,row:{state_json:JSON.stringify(snapshot)},owned:[],
 prepare(sql){const self=this;return {async first(){assert.match(sql,/FROM live_market_scan/);self.scanReads++;return self.row},bind(){return this},async all(){return {results:self.owned}}}},
}
test('live buys run without any paper fill and retain a separate signal identity',async()=>{
 calls.length=0
 await runLiveStrategy(db,{},async()=>({results:[{code:candidate.code,price:5150,checked_at:new Date().toISOString()}]}),now)
 assert.equal(calls.length,1)
 assert.equal(calls[0].side,'BUY')
 assert.equal(calls[0].quantity,1)
 assert.match(calls[0].id,/^live-entry-/)
})
test('a newer incomplete scan cancels an old live entry while the quote is pending',async()=>{
 calls.length=0
 db.row.state_json=JSON.stringify(snapshot)
 await runLiveStrategy(db,{},async()=>{
  db.row.state_json=JSON.stringify({})
  return {results:[{code:candidate.code,price:5150,checked_at:new Date().toISOString()}]}
 },now)
 assert.equal(calls.length,0)
})
test('confirmed live holdings get exit quotes even when paper has no position or live candidates',async()=>{
 calls.length=0
 db.row.state_json=JSON.stringify({})
 db.owned=[{code:'028670',limit_price:5000,filled_quantity:1,created_at:scanAt}]
 await runLiveStrategy(db,{},async()=>({results:[{code:'028670',price:5260,checked_at:new Date().toISOString()}]}),now)
 assert.equal(calls.length,1)
 assert.equal(calls[0].side,'SELL')
 assert.equal(calls[0].quantity,1)
 db.owned=[]
})
test('an unapproved gate performs no market reads or broker submission',async()=>{
 calls.length=0
 db.enabled=false
 await runLiveStrategy(db,{},async()=>{assert.fail('market read while locked')},now)
 assert.equal(calls.length,0)
})

test('blocked daily buy does not query entry quotes but retains exit monitoring',async()=>{
 calls.length=0
 db.enabled=true;db.blockBuys=true;db.row.state_json=JSON.stringify(snapshot)
 db.owned=[{code:'028670',limit_price:5000,filled_quantity:1,created_at:scanAt}]
 let reads=0
 try{
  await runLiveStrategy(db,{},async()=>{reads++;return {results:[{code:'028670',price:5260,checked_at:new Date().toISOString()}]}},now)
  assert.equal(reads,1)
  assert.deepEqual(calls.map(x=>x.side),['SELL'])
  db.owned=[]
  await runLiveStrategy(db,{},async()=>{assert.fail('blocked entry quote')},now)
 }finally{db.blockBuys=false;db.owned=[]}
})

test('one failed quote does not stop exit monitoring of the other holdings',async()=>{
 calls.length=0
 db.enabled=true
 db.row.state_json=JSON.stringify({})
 db.owned=['000660','000270','035720'].map(code=>({code,limit_price:5000,filled_quantity:1,created_at:scanAt}))
 try{
  await runLiveStrategy(db,{},async(_path,body)=>{
   const code=body.stocks[0].code
   if(code==='000660')throw Error('quote unavailable')
   return {results:[{code,price:4800,checked_at:new Date().toISOString()}]}
  },now)
  assert.deepEqual(calls.map(x=>[x.code,x.side]),[['000270','SELL'],['035720','SELL']])
 }finally{db.owned=[]}
})

const buyQuote=async()=>({results:[{code:candidate.code,price:5150,checked_at:new Date().toISOString()}]})
test('a live buy is refused for wide, unverified or implausible daily prices',async()=>{
 db.enabled=true;db.owned=[];db.row.state_json=JSON.stringify(snapshot)
 for(const [source,expected] of [[bars(5100,4),'range_too_wide'],[null,'range_unverified'],['<chart/>','range_unverified'],[bars(1400,2),'price_suspect']]){
  calls.length=0;decisions.length=0;history=source
  await runLiveStrategy(db,{},buyQuote,now)
  assert.equal(calls.length,0)
  assert.deepEqual(decisions,[expected])
 }
})
test('a wrong KB price is read again before anything is sold',async()=>{
 db.enabled=true;db.row.state_json=JSON.stringify({})
 db.owned=[{code:'323410',limit_price:21700,filled_quantity:1,created_at:scanAt}]
 const today=new Date(now.getTime()+9*3600_000).toISOString().slice(0,10).replaceAll('-','')
 const run=async(...prices)=>{
  calls.length=0;decisions.length=0
  const asked=[]
  const result=await runLiveExits(db,{},async(path,body)=>{
   asked.push(!!body.fresh)
   const price=prices.shift()
   return {results:[price?{code:'323410',price,checked_at:new Date().toISOString()}:{code:'323410',price:null,checked_at:'',error:'KB 현재가 응답 시간 초과'}]}
  },now)
  return {asked,result,sold:calls.map(call=>call.price),decisions:[...decisions]}
 }
 try{
  history=bars(21800,2)+`<item data="${today}|21650|22450|21650|22300|1000" />`
  // 2026-12-30 11:14: an impossible price while the stock traded at 22,300.
  assert.deepEqual(await run(50550,22300),{asked:[false,true],result:{held:1,failed:0},sold:[],decisions:[]})
  // Possible but wrong: this one would have been sold at a loss that never happened.
  assert.deepEqual((await run(17000,22300)).sold,[])
  const twice=await run(50550,50550)
  assert.deepEqual([twice.sold,twice.decisions,twice.result],[[],['price_suspect'],{held:1,failed:1,reason:'323410 비정상 시세 50,550원'}])
  const unread=await run(17000,null)
  assert.deepEqual([unread.sold,unread.result.failed],[[],1])
  // A real move the independent source has not caught up with is confirmed by the second read.
  assert.deepEqual((await run(20900,20850)).sold,[20850])
  history=history.replace('|22300|1000" />','|20950|1000" />')
  assert.deepEqual([(await run(20900)).asked,calls.length],[[false],1])
 }finally{db.owned=[]}
})
test('an exit ignores an impossible price but never waits for missing history',async()=>{
 db.enabled=true;db.row.state_json=JSON.stringify({})
 db.owned=[{code:'028670',limit_price:5000,filled_quantity:1,created_at:scanAt}]
 const at=price=>async()=>({results:[{code:'028670',price,checked_at:new Date().toISOString()}]})
 try{
  calls.length=0;decisions.length=0
  await runLiveStrategy(db,{},at(18_000),now)
  await runLiveStrategy(db,{},at(1_400),now)
  assert.equal(calls.length,0)
  assert.deepEqual(decisions,['price_suspect','price_suspect'])
  await runLiveStrategy(db,{},at(4_800),now)
  history=null
  await runLiveStrategy(db,{},at(4_800),now)
  assert.deepEqual(calls.map(x=>x.side),['SELL','SELL'])
 }finally{db.owned=[]}
})

test('exits run without reading the market scan and report holdings they could not check',async()=>{
 calls.length=0;db.enabled=true;db.row=null;db.scanReads=0
 db.owned=['000660','000270'].map(code=>({code,limit_price:5000,filled_quantity:1,created_at:scanAt}))
 try{
  const result=await runLiveExits(db,{},async(_path,body)=>{
   if(body.stocks[0].code==='000660')throw Error('quote unavailable')
   return {results:[{code:'000270',price:4800,checked_at:new Date().toISOString()}]}
  },now)
  assert.deepEqual(result,{held:2,failed:1,reason:'000660 quote unavailable'})
  assert.deepEqual(calls.map(x=>[x.code,x.side]),[['000270','SELL']])
  assert.equal(db.scanReads,0)
 }finally{db.owned=[];db.row={state_json:JSON.stringify(snapshot)}}
})

test('a candidate the account cannot pay for does not stop a cheaper one behind it',async()=>{
 calls.length=0;decisions.length=0
 const cheaper={...candidate,code:'011200'}
 db.enabled=true;db.owned=[];db.shortCash=candidate.code
 db.row={state_json:JSON.stringify({scan:{checkedAt:scanAt,candidates:[candidate,cheaper]}})}
 try{
  await runLiveEntries(db,{},async()=>({results:[candidate,cheaper].map(({code})=>({code,price:5150,checked_at:new Date().toISOString()}))}),now)
  assert.deepEqual(calls.map(x=>x.code),['028670','011200'])
  assert.deepEqual(decisions,['insufficient_cash','accepted'])
 }finally{db.shortCash=undefined;db.row={state_json:JSON.stringify(snapshot)}}
})

test('an exit asks once more when a quote fails, and a due sale that is not sent is reported',async()=>{
 calls.length=0;db.enabled=true;db.sellDecision='account_not_verified'
 db.owned=[{code:'011200',limit_price:5000,filled_quantity:1,created_at:scanAt}]
 let reads=0
 try{
  const result=await runLiveExits(db,{},async()=>{
   if(++reads===1)throw Error('KB timeout')
   return {results:[{code:'011200',price:4800,checked_at:new Date().toISOString()}]}
  },now)
  assert.equal(reads,2)
  assert.deepEqual(result,{held:1,failed:0,blocked:[{code:'011200',decision:'account_not_verified'}]})
 }finally{db.owned=[];db.sellDecision=undefined}
})
