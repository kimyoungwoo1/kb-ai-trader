import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const built=await build({entryPoints:['worker/src/liveOrderNotices.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {announceLiveOrders,announceUnconfirmedOrders,announceBlockedSells,orderNotice}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
const now=new Date('2026-12-28T02:13:30.000Z')
function open(){
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 const db={prepare(text){
  const run=params=>({
   run:async()=>({meta:{changes:Number(sql.prepare(text).run(...params).changes)}}),
   first:async()=>sql.prepare(text).get(...params)??null,
   all:async()=>({results:sql.prepare(text).all(...params)}),
  })
  return {bind:(...params)=>run(params),...run([])}
 }}
 const add=(id,state,at=now,fields={})=>{
  const row={side:'BUY',code:'011200',filled:0,number:null,diagnostic:null,...fields}
  sql.prepare('INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at,write_diagnostic) VALUES(?,?,?,?,1,23700,0,?,?,?,?,?,?)')
   .run(id,'2026-12-28',row.code,row.side,state,row.number,row.filled,at.toISOString(),at.toISOString(),row.diagnostic)
 }
 const inbox=()=>sql.prepare('SELECT kind,title,body FROM paper_notifications ORDER BY id').all().map(row=>({...row}))
 return {sql,db,add,inbox}
}
test('an accepted order is announced once before it fills, then once more when it fills',async()=>{
 const {sql,db,add,inbox}=open()
 try{
  sql.prepare('INSERT INTO live_universe(id,busy_until,updated_at,state_json) VALUES(1,0,?,?)').run(now.toISOString(),
   JSON.stringify({list:{date:'2026-12-28',basis:'50000:4',total:1,unverified:0,stocks:[{code:'011200',name:'HMM',turnover:1}]}}))
  add('trial-buy-1','ACCEPTED',now,{number:'0040117601'})
  assert.equal(await announceLiveOrders({PAPER_DB:db},now),1)
  assert.equal(await announceLiveOrders({PAPER_DB:db},now),0)
  assert.deepEqual(inbox(),[{kind:'trade',title:'매수 주문 접수 · HMM',
   body:'HMM (011200) 1주 × 23,700원 · KB가 주문을 접수했습니다. 아직 체결 전입니다. · KB 주문번호 0040117601'}])
  sql.exec("UPDATE live_order_journal SET state='FILLED',filled_quantity=1")
  assert.equal(await announceLiveOrders({PAPER_DB:db},now),1)
  assert.equal(inbox()[1].title,'매수 체결 완료 · HMM')
 }finally{sql.close()}
})
test('orders that changed long ago are not announced after a deployment',async()=>{
 const {sql,db,add,inbox}=open()
 try{
  add('old','FILLED',new Date(now.getTime()-3600_000),{filled:1})
  assert.equal(await announceLiveOrders({PAPER_DB:db},now),0)
  assert.deepEqual(inbox(),[])
 }finally{sql.close()}
})
test('refused, unsent, uncertain and sell orders each say what happened',()=>{
 const row={id:'x',code:'011200',side:'BUY',quantity:1,limit_price:23700,filled_quantity:0,broker_order_id:null,
  write_diagnostic:null,updated_at:now.toISOString()}
 const title=(fields,at=now)=>orderNotice({...row,...fields},'HMM',at)?.title
 const refused=orderNotice({...row,state:'REJECTED',write_diagnostic:JSON.stringify({post_started:true,process_message:'주문가능금액 부족'})},'HMM',now)
 assert.equal(refused.title,'매수 주문 거부 · HMM')
 assert.match(refused.body,/KB 안내: 주문가능금액 부족/)
 assert.equal(title({state:'REJECTED',write_diagnostic:JSON.stringify({post_started:false})}),'매수 주문 미전송 · HMM')
 assert.equal(title({state:'UNKNOWN'}),'매수 주문 결과 미확인 · HMM')
 assert.equal(title({state:'SENDING'}),undefined)
 assert.equal(title({state:'SENDING'},new Date(now.getTime()+150_000)),'매수 주문 결과 미확인 · HMM')
 assert.equal(title({state:'CANCELED'}),'매수 주문 취소 · HMM')
 assert.equal(title({state:'ACCEPTED',side:'SELL'}),'매도 주문 접수 · HMM')
 assert.equal(title({state:'CANCEL_REQUESTED'}),undefined)
})
test('an accepted buy that stays unconfirmed warns that no stop loss runs, with the reason, once per half hour',async()=>{
 const {sql,db,add,inbox}=open()
 const reasons={'trial-buy-1':'KB 조회 시간 초과'}
 try{
  add('trial-buy-1','ACCEPTED',now)
  assert.equal(await announceUnconfirmedOrders({PAPER_DB:db},reasons,now),0)
  const later=new Date(now.getTime()+4*60_000)
  assert.equal(await announceUnconfirmedOrders({PAPER_DB:db},{},later),0)
  assert.equal(await announceUnconfirmedOrders({PAPER_DB:db},reasons,later),1)
  assert.equal(await announceUnconfirmedOrders({PAPER_DB:db},reasons,later),0)
  assert.equal(inbox()[0].title,'매수 체결 확인 지연 · 011200')
  assert.match(inbox()[0].body,/손절·익절이 작동하지 않습니다.*이유: KB 조회 시간 초과/)
  assert.equal(await announceUnconfirmedOrders({PAPER_DB:db},reasons,new Date(later.getTime()+30*60_000)),1)
 }finally{sql.close()}
})
test('a due sale that was not sent is pushed with its reason, once per half hour',async()=>{
 const {sql,db,inbox}=open()
 try{
  const blocked=[{code:'011200',decision:'real_holding_insufficient'}]
  assert.equal(await announceBlockedSells({PAPER_DB:db},[],now),0)
  assert.equal(await announceBlockedSells({PAPER_DB:db},blocked,now),1)
  assert.equal(await announceBlockedSells({PAPER_DB:db},blocked,now),0)
  assert.equal(inbox()[0].title,'자동 매도 미전송 · 011200')
  assert.match(inbox()[0].body,/주문 가능 수량 부족/)
 }finally{sql.close()}
})
