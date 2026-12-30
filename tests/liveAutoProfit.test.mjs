import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const load=async path=>{
 const built=await build({entryPoints:[path],bundle:true,platform:'node',format:'esm',write:false})
 return import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
}
const {autoProfit,saleTarget}=await load('src/liveAutoProfit.ts')
const {isLiveOrderTick,liveOrderTick}=await load('src/livePilotLimits.ts')
const {liveTrialApi}=await load('worker/src/liveTrial.ts')
const fill=(code,side,price,fields={})=>({code,side,limit_price:price,filled_quantity:1,trading_day:'2026-12-28',...fields})
const holding=(code,fields={})=>({code,name:'이름',quantity:1,orderable:1,averagePrice:23650,currentPrice:24000,...fields})

test('sold and held automatic buys are totalled apart',()=>{
 const result=autoProfit([fill('011200','BUY',23700),fill('030200','BUY',10000),fill('030200','SELL',9700)],
  [holding('A011200'),holding('005930',{currentPrice:99999})])
 assert.equal(result.realized,-300)
 // KB's average price is the real fill price while all held shares are the engine's.
 assert.equal(result.unrealized,350)
 assert.equal(result.total,50)
 assert.deepEqual(result.rows.map(row=>[row.code,row.status]),[['011200','held'],['030200','sold']])
 assert.ok(Math.abs(result.ratePct-50/33650*100)<1e-9)
})
test('shares the owner added to the same stock do not change the automatic cost or quantity',()=>{
 const result=autoProfit([fill('011200','BUY',23700)],[holding('011200',{quantity:10,averagePrice:15000})])
 assert.equal(result.unrealized,300)
 assert.equal(result.rows[0].quantity,1)
})
test('an unknown price stays unknown instead of becoming zero profit',()=>{
 for(const holdings of [[],[holding('011200',{currentPrice:undefined})],[holding('011200',{currentPrice:0})]]){
  const result=autoProfit([fill('011200','BUY',23700)],holdings)
  assert.equal(result.unpriced,1)
  assert.equal(result.ratePct,null)
  assert.equal(result.rows[0].profit,null)
 }
})
test('a partial sale splits one stock into a realized and an open part',()=>{
 const result=autoProfit([fill('011200','BUY',20000,{filled_quantity:2}),fill('011200','SELL',21000)],[holding('011200',{averagePrice:20000})])
 assert.equal(result.realized,1000)
 assert.equal(result.unrealized,4000)
 assert.equal(result.rows.length,2)
})
test('the distance to the automatic sale starts from the order price and ends on an orderable price',()=>{
 const [row]=autoProfit([fill('011200','BUY',23700)],[holding('011200',{averagePrice:23650,currentPrice:24500})]).rows
 assert.deepEqual([row.target.profitPrice,row.target.lossPrice],[24900,22950])
 assert.ok(Math.abs(row.target.profitPct-(24900/24500-1)*100)<1e-9)
 assert.ok(Math.abs(row.target.lossPct-(22950/24500-1)*100)<1e-9)
 for(const basis of [878,1999,4990,19990,21700,48500]){
  const {profitPrice,lossPrice}=saleTarget(basis,basis)
  assert.ok(profitPrice>=basis*1.05&&lossPrice<=basis*0.97)
  assert.ok(isLiveOrderTick(profitPrice)&&isLiveOrderTick(lossPrice))
  assert.ok(profitPrice-liveOrderTick(profitPrice-1)<basis*1.05&&lossPrice+liveOrderTick(lossPrice)>basis*0.97)
 }
})
test('no distance is claimed without a price, after a sale or with two buy prices',()=>{
 assert.equal(autoProfit([fill('011200','BUY',23700)],[]).rows[0].target,undefined)
 assert.equal(autoProfit([fill('011200','BUY',23700),fill('011200','SELL',24900)],[]).rows[0].target,undefined)
 assert.equal(autoProfit([fill('011200','BUY',23700),fill('011200','BUY',20000)],[holding('011200',{quantity:2})]).rows[0].target,undefined)
})
test('status returns every filled automatic order and never manual or unfilled ones',async()=>{
 const sql=new DatabaseSync(':memory:')
 try{
  sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
  const db={prepare(text){
   const run=params=>({run:async()=>sql.prepare(text).run(...params),first:async()=>sql.prepare(text).get(...params)??null,
    all:async()=>({results:sql.prepare(text).all(...params)})})
   return {bind:(...params)=>run(params),...run([])}
  }}
  const add=(id,code,side,state,filled,n)=>{
   const at=new Date(Date.UTC(2026,11,1,1,n)).toISOString()
   sql.prepare('INSERT INTO live_order_journal(id,trading_day,code,side,quantity,limit_price,reserved_won,state,filled_quantity,created_at,updated_at) VALUES(?,?,?,?,1,1000,0,?,?,?,?)')
    .run(id,'2026-12-01',code,side,state,filled,at,at)
  }
  for(let i=0;i<25;i++)add('trial-buy-'+i,String(100000+i),'BUY','FILLED',1,i)
  add('trial-sell-0','100000','SELL','FILLED',1,30)
  add('trial-buy-refused','200000','BUY','REJECTED',0,31)
  add('manual-buy-1','300000','BUY','FILLED',1,32)
  sql.exec("INSERT INTO live_trial_candidates(trading_day,event_id,code,name,side,quantity,limit_price,notional,reason,status,created_at) VALUES('2026-12-01','e','100000','HMM','BUY',1,1000,1000,'','DRY_RUN_ONLY','')")
  const status=await (await liveTrialApi(db,{action:'status'})).json()
  assert.equal(status.orders.length,20)
  assert.equal(status.autoFills.length,26)
  assert.equal(status.autoFills[0].name,'HMM')
  assert.ok(status.autoFills.every(row=>row.code<'200000'))
  assert.equal((await (await liveTrialApi(db,{action:'manualStatus'})).json()).autoFills,undefined)
 }finally{sql.close()}
})
