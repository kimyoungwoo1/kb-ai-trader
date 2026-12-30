import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const bundle=await build({stdin:{contents:`export * from './worker/src/liveExecution.ts';export * from './worker/src/liveStrategy.ts';
 export * from './src/marketSession.ts';export {cronPhase} from './worker/src/scanMonitor.ts'`,resolveDir:process.cwd(),loader:'ts'},
 bundle:true,platform:'node',format:'esm',write:false})
const app=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const RealDate=Date,realFetch=globalThis.fetch
let clock=0,kb
const env={KB_APP_KEY:'recovery',KB_APP_SECRET:'test',LIVE_TRADING_HARD_ENABLE:'ALLOW_REAL_50000_TRIAL_2026'}
const reply=(dataBody,processCode='0011')=>Response.json({dataHeader:{resultCode:'200',processFlag:'A',processCode},dataBody})
const refuse=()=>Response.json({dataHeader:{resultCode:'500',processFlag:'E',processCode:'1234'},dataBody:{}})
const hang=()=>{throw new DOMException('no answer','TimeoutError')}
test.beforeEach(()=>{
 kb={lines:[],posts:0,cancels:0,order:()=>reply({ordr_no:'777'},'0004'),cancel:()=>reply({ordr_no:'778'},'0014')}
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}}
 globalThis.fetch=async url=>{
  const path=new URL(String(url)).pathname
  if(path==='/oauth2/token')return Response.json({dataBody:{access_token:'mock',expires_in:3600}})
  if(path==='/api/v1/ssqm1802')return reply({ordr_psbl_csh:'280000',mx_ordr_psbl_amt:'280000'})
  if(path==='/api/v1/ssqm2952')return reply({Record1:[]})
  if(path==='/api/v1/ssqm1801')return reply({nxt_key:'',Record1:[{is_no:'011200',gnrl_q:'1',ordr_psbl_q:'1'}]})
  if(path==='/api/v1/ssqm2341')return kb.history?kb.history():reply({Record1:kb.lines,nxt_key:''})
  if(path==='/api/v1/ssam1806'){kb.cancels++;return kb.cancel()}
  if(path==='/api/v1/ssam1801'){kb.posts++;return kb.order()}
  if(path==='/api/v1/ssam1802'){kb.posts++;return reply({ordr_no:'900'},'0005')}
  throw Error('price history unavailable')
 }
})
test.afterEach(()=>{globalThis.Date=RealDate;globalThis.fetch=realFetch})
const at=(day,time)=>{clock=RealDate.parse(day+'T'+time+':00+09:00')}
const later=minutes=>{clock+=minutes*60_000}

function open(rows){
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 sql.exec("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,1,'PERSISTENT_50000','x')")
 for(const [id,side,state,filled,when,number] of rows)
  sql.prepare('INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,1,10000,?,?,?,?,?,?)')
   .run(id,new RealDate(RealDate.parse(when)+9*3600_000).toISOString().slice(0,10),'011200',side,side==='BUY'?10100:0,state,number,filled,when,when)
 const bound=(stmt,args=[])=>({first:async()=>stmt.get(...args)??null,all:async()=>({results:stmt.all(...args)}),run:async()=>({meta:stmt.run(...args)})})
 const db={prepare(query){const stmt=sql.prepare(query);return {...bound(stmt),bind:(...args)=>bound(stmt,args)}}}
 const states=side=>sql.prepare('SELECT state FROM live_order_journal WHERE side=? ORDER BY created_at').all(side).map(row=>row.state)
 const exit=price=>app.runLiveExits(db,env,async()=>({results:[{code:'011200',price,checked_at:new Date().toISOString()}]}))
 const buyOther=()=>app.processLiveFill(db,env,{id:'other-'+clock,code:'005930',side:'BUY',price:5000,quantity:1,at:new Date().toISOString()})
 return {sql,db,states,exit,buyOther}
}
const held=[['live-buy','BUY','FILLED',1,'2026-12-28T02:00:00Z','1']]
const line=(number,side,fields={})=>({ordr_no:number,stnd_is_no:'A011200',trd_dl_ccd_nm:side,ordr_q:'1',tl_ccls_q:'0',nccls_q:'1',ordr_uprc:'9700',...fields})
const canceled=(number,original,side)=>line(number,side,{nccls_q:'0',ordr_uprc:'0',orgn_ordr_no:original,crct_cncl_ccd:'1주취완'})

test('KRX holidays and the late first session never count as open',()=>{
 const isOpen=(day,time)=>app.isKrxRegularSession(new RealDate(day+'T'+time+':00+09:00'))
 for(const day of ['2026-12-31','2027-01-01','2027-02-09','2027-09-15','2027-12-31'])assert.equal(isOpen(day,'11:00'),false,day)
 assert.equal(isOpen('2026-12-30','15:29'),true)
 assert.equal(isOpen('2026-12-30','15:30'),false)
 assert.equal(isOpen('2027-01-04','09:59'),false)
 assert.equal(isOpen('2027-01-04','10:00'),true)
 assert.equal(isOpen('2027-01-05','09:00'),true)
 for(const year of [2026,2027])assert.equal(app.hasKrxCalendar(year),true)
 const minute=new RealDate('2026-12-31T11:00:00+09:00')
 assert.equal(app.cronPhase(minute,minute),'off')
})
test('no order leaves for KB on a holiday',async()=>{
 const {sql,exit,buyOther}=open(held)
 at('2026-12-31','10:00')
 assert.deepEqual(await exit(9000),{held:0,failed:0})
 assert.equal(await buyOther(),'locked')
 assert.equal(kb.posts,0);sql.close()
})
test('a stop loss canceled unfilled is sent again at the new price',async()=>{
 const {sql,db,states,exit}=open(held)
 at('2026-12-29','10:00');await exit(9700)
 assert.deepEqual(states('SELL'),['ACCEPTED'])
 assert.deepEqual(await exit(9500),{held:1,failed:0})
 assert.equal(kb.posts,1,'a running sale is never doubled')
 kb.lines=[line('777','매도')]
 later(6);await app.cancelStaleLiveOrders(db,env)
 kb.lines=[line('777','매도',{nccls_q:'0'}),canceled('778','777','매도')]
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['CANCELED'])
 kb.order=()=>reply({ordr_no:'779'},'0004')
 later(1);await exit(9500)
 assert.equal(kb.posts,2)
 assert.equal(sql.prepare("SELECT limit_price FROM live_order_journal WHERE state='ACCEPTED' AND side='SELL'").get().limit_price,9500)
 kb.lines.push(line('779','매도',{ordr_uprc:'9500',tl_ccls_q:'1',nccls_q:'0'}))
 later(1);await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['CANCELED','FILLED'])
 assert.deepEqual(await exit(5000),{held:0,failed:0})
 assert.equal(kb.posts,2);sql.close()
})
test('a sale KB refused is tried again after a wait that grows, not every minute',async()=>{
 const {sql,exit}=open(held)
 kb.order=refuse
 at('2026-12-29','10:00');await exit(9700)
 later(5)
 assert.deepEqual(await exit(9700),{held:1,failed:0,blocked:[{code:'011200',decision:'sell_refused_wait'}]})
 assert.equal(kb.posts,1)
 later(6);await exit(9700);assert.equal(kb.posts,2)
 later(11);await exit(9700);assert.equal(kb.posts,2)
 later(10);await exit(9700);assert.equal(kb.posts,3);sql.close()
})
test('overlapping server runs send one retry',async()=>{
 const {sql,exit}=open([...held,['old','SELL','CANCELED',0,'2026-12-29T00:30:00Z','5']])
 at('2026-12-29','10:00');await Promise.all([exit(9700),exit(9700)])
 assert.equal(kb.posts,1);sql.close()
})
test('an unanswered sale is adopted when KB lists it',async()=>{
 const {sql,db,states,exit}=open(held)
 kb.order=hang
 at('2026-12-29','10:00');await exit(9700)
 assert.deepEqual(states('SELL'),['UNKNOWN'])
 kb.lines=[line('777','매도',{tl_ccls_q:'1',nccls_q:'0'})]
 await app.reconcileLiveOrders(db,env)
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['FILLED']);assert.equal(kb.posts,1);sql.close()
})
test('an unanswered sale ends only after KB lists no sale for five minutes',async()=>{
 const {sql,db,states,exit}=open(held)
 kb.order=hang
 at('2026-12-29','10:00');await exit(9700)
 later(4);await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['UNKNOWN'])
 kb.history=hang
 later(3);assert.equal((await app.reconcileLiveOrders(db,env)).unresolved,1)
 assert.deepEqual(states('SELL'),['UNKNOWN'],'a failed read proves nothing')
 kb.history=undefined
 kb.lines=[line('555','매도',{ordr_uprc:'9999'})]
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['UNKNOWN'],'another sale of the stock is ambiguous')
 kb.lines=[]
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('SELL'),['REJECTED'])
 kb.order=()=>reply({ordr_no:'779'},'0004')
 await exit(9500);assert.equal(kb.posts,2);sql.close()
})
const waiting=[['live-buy','BUY','ACCEPTED',0,'2026-12-29T01:00:00Z','1']]
const buyLine=fields=>line('1','매수',{ordr_uprc:'10000',...fields})
test('a cancel KB never answered is settled by its linked record and frees new buys',async()=>{
 const {sql,db,states,buyOther}=open(waiting)
 kb.lines=[buyLine()];kb.cancel=hang
 at('2026-12-29','10:06');await app.cancelStaleLiveOrders(db,env)
 assert.deepEqual(states('BUY'),['CANCEL_REQUESTED'])
 assert.equal(await buyOther(),'risk_blocked')
 kb.lines=[buyLine({nccls_q:'0'})]
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('BUY'),['CANCEL_REQUESTED'],'zero open shares alone prove nothing that day')
 kb.lines.push(canceled('2','1','매수'))
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('BUY'),['CANCELED'])
 assert.equal(await buyOther(),'accepted_not_filled');sql.close()
})
test('a cancel is repeated only after five minutes and only while KB shows the order open',async()=>{
 const {sql,db}=open(waiting)
 kb.lines=[buyLine()];kb.cancel=refuse
 at('2026-12-29','10:06');await app.cancelStaleLiveOrders(db,env)
 later(3);await app.cancelStaleLiveOrders(db,env);assert.equal(kb.cancels,1)
 later(3);await Promise.all([app.cancelStaleLiveOrders(db,env),app.cancelStaleLiveOrders(db,env)]);assert.equal(kb.cancels,2)
 kb.lines=[buyLine({nccls_q:'0'})]
 later(6);await app.cancelStaleLiveOrders(db,env);assert.equal(kb.cancels,2);sql.close()
})
test('a cancel refused because the order filled no longer blocks manual buys or arming',async()=>{
 const {sql,db,states}=open(waiting)
 kb.lines=[buyLine()];kb.cancel=refuse
 at('2026-12-29','10:06');await app.cancelStaleLiveOrders(db,env)
 sql.exec('UPDATE live_execution_gate SET enabled=0')
 assert.equal(await app.armLiveTrading(db,env,'5만원 실주문 시작'),false)
 kb.lines=[buyLine({tl_ccls_q:'1',nccls_q:'0'})]
 await app.reconcileLiveOrders(db,env)
 assert.deepEqual(states('BUY'),['FILLED'])
 assert.notEqual(typeof await app.inspectBuyJournal(db,new Date(),true),'string')
 assert.equal(await app.armLiveTrading(db,env,'5만원 실주문 시작'),true);sql.close()
})
test('an order left from yesterday ends without a cancel request, keeping any fill',async()=>{
 for(const [fields,expected] of [[{},'CANCELED'],[{tl_ccls_q:'1',nccls_q:'0'},'FILLED']]){
  const {sql,db,states}=open([['live-buy','BUY','ACCEPTED',0,'2026-12-29T06:27:00Z','1']])
  kb.lines=[buyLine(fields)]
  at('2026-12-29','15:29');await app.reconcileLiveOrders(db,env)
  assert.deepEqual(states('BUY'),[expected==='FILLED'?'FILLED':'ACCEPTED'])
  at('2026-12-30','09:00');await app.cancelStaleLiveOrders(db,env);await app.reconcileLiveOrders(db,env)
  assert.deepEqual(states('BUY'),[expected])
  assert.equal(kb.cancels,0);sql.close()
 }
})
test('an order missing from an earlier day stays unresolved',async()=>{
 const {sql,db,states}=open(waiting)
 at('2026-12-30','09:00');assert.equal((await app.reconcileLiveOrders(db,env)).unresolved,1)
 assert.deepEqual(states('BUY'),['ACCEPTED']);sql.close()
})
