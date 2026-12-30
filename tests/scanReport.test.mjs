import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const load=async entry=>{
 const output=await build({entryPoints:[entry],bundle:true,platform:'node',format:'esm',write:false})
 return import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
}
const {missedChecks,buyMove,buildScanReport,summarizeRuns}=await load('worker/src/scanReport.ts')
const {generateTradeSignals}=await load('src/tradeSignals.ts')
const {scanVerdict,currentChecks}=await load('src/liveHealth.ts')
const now=new Date('2026-12-24T01:30:00Z') // Thursday 10:30 KST
const quote=(overrides={})=>({code:'030200',name:'KT',price:10300,changeRate:0,volume:1_000_000,openPrice:10100,highPrice:10320,
 lowPrice:10050,averagePrice:10200,tradeValue:10_200_000_000,investor:null,...overrides})

test('the shown reasons always agree with the real buy decision',()=>{
 let seed=7
 const random=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648
 const near=(base,spread)=>Math.round(base*(1+(random()-0.5)*spread))
 const seen={candidate:0,missed:0,empty:0}
 for(let i=0;i<20_000;i++){
  const stock=quote({price:near(10300,0.02),openPrice:near(10200,0.02),averagePrice:near(10220,0.02),highPrice:near(10350,0.01),
   lowPrice:near(10050,0.02),changeRate:[1,0.5,7,-3,random()*9-4][i%5],previousClose:i%2?near(10300,0.03):null,volume:random()<0.1?19_999:20_000,
   tradeValue:random()<0.1?2_999_999_999:3_000_000_000,...(random()<0.05?{averagePrice:null}:{})})
  const missed=missedChecks(stock),[signal]=generateTradeSignals([stock],50000,now)
  assert.equal(missed===null,signal.status==='데이터 부족',JSON.stringify(stock))
  assert.equal(missed?.length===0,signal.status==='관찰 후보',JSON.stringify(stock))
  seen[missed===null?'empty':missed.length?'missed':'candidate']++
 }
 assert.ok(seen.candidate>100&&seen.missed>100&&seen.empty>100)
})
test('a distance to the buy is shown only when that price alone would meet every condition',()=>{
 assert.deepEqual(buyMove(quote({price:10150,previousClose:10300})).price,10230)
 assert.equal(buyMove(quote({price:10450,highPrice:10450,previousClose:10300})).price,10400)
 assert.equal(buyMove(quote({previousClose:10300})),undefined)
 assert.equal(buyMove(quote({price:10160,lowPrice:10160,previousClose:10300})),undefined)
 assert.equal(buyMove(quote({price:10150,previousClose:10300,tradeValue:1})),undefined)
 assert.equal(buyMove(quote({price:10150,previousClose:10300,averagePrice:10500})),undefined)
 let seed=11,shown=0
 const random=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648
 const near=(base,spread)=>Math.round(base*(1+(random()-0.5)*spread))
 for(let i=0;i<5000;i++){
  const stock=quote({price:near(10250,0.06),previousClose:near(10300,0.02),averagePrice:near(10220,0.03),highPrice:10700,lowPrice:near(9950,0.02)})
  const move=buyMove(stock)
  if(!move)continue
  shown++
  assert.equal(generateTradeSignals([{...stock,price:move.price}],50000,now)[0].status,'관찰 후보',JSON.stringify(stock))
 }
 assert.ok(shown>500)
})
test('the report explains each stock and puts candidates first',()=>{
 const quotes=[quote({code:'000001',changeRate:2.2}),quote({code:'000002',price:null}),quote({code:'000003'}),quote({code:'000004'})]
 const signals=generateTradeSignals(quotes,50000,now).map(signal=>signal.code==='000004'?{...signal,status:'위험 주의'}:signal)
 const report=buildScanReport(quotes,signals,[{code:'000003',name:'KT',trigger:10221,ceiling:10402,scanAt:''}],now.toISOString(),null)
 assert.deepEqual(report.stocks.map(stock=>[stock.code,stock.outcome]),
  [['000003','candidate'],['000004','blocked'],['000001','missed'],['000002','no_data']])
 assert.match(report.stocks[2].reasons[0],/\+2\.2%.*\+1% 미만/)
 assert.match(report.stocks[1].reasons[0],/위험 단어/)
})
const minutesAgo=minutes=>new Date(now.getTime()-minutes*60_000).toISOString()
const health=(overrides={})=>({lastRunAt:minutesAgo(1),lastCompleteAt:minutesAgo(4),rounds:18,completed:18,causes:[],problem:null,buyBlock:null,
 report:{checkedAt:minutesAgo(4),held:null,stocks:[]},...overrides})
test('the verdict is good only when a recent scan really completed',()=>{
 const verdict=(value,enabled=true,armed=true,at=now)=>scanVerdict(value,enabled,armed,at)
 assert.equal(verdict(health()).tone,'good')
 // Without a stock report nothing may be claimed about candidates.
 assert.doesNotMatch(verdict(health({report:null})).detail,/조건에 맞는/)
 assert.equal(verdict(health({problem:{message:'이전',at:minutesAgo(30)}})).tone,'good')
 assert.match(verdict(health({problem:{message:'KB 조회 실패',at:minutesAgo(1)}})).detail,/KB 조회 실패/)
 // Unread stocks do not hold back the ones already judged.
 const partial={message:'정밀검사 11/14종목 완료 · 매수 후보 0종목 · 003470 시세 시간초과',at:minutesAgo(1)}
 assert.equal(verdict(health({problem:partial})).tone,'good')
 assert.match(verdict(health({problem:partial})).title,/다시 확인 중/)
 assert.equal(verdict(health({problem:partial,buyBlock:'처리 중인 주문'})).tone,'info')
 assert.equal(verdict(health({problem:{...partial,message:'정밀검사 0/14종목 완료 · 신규 매수 보류'}})).tone,'warn')
 assert.match(verdict(health({lastRunAt:minutesAgo(9)})).title,/멈춘/)
 assert.match(verdict(health({lastRunAt:null,lastCompleteAt:null})).title,/멈춘/)
 assert.equal(verdict(health({lastCompleteAt:minutesAgo(20)})).tone,'warn')
 assert.equal(verdict(health({report:{checkedAt:minutesAgo(4),held:'뉴스 확인 불가',stocks:[]}})).tone,'warn')
 assert.equal(verdict(health({buyBlock:'처리 중인 주문'})).tone,'info')
 // A scan skipped on purpose is neither late nor failed, whatever happened before it.
 const resting=health({lastCompleteAt:minutesAgo(90),restedAt:minutesAgo(2),problem:{message:'KB 조회 실패',at:minutesAgo(60)}})
 assert.deepEqual([verdict({...resting,buyBlock:'매수 한도를 모두 사용'}).tone,verdict(resting).tone],['info','info'])
 assert.match(verdict({...resting,buyBlock:'매수 한도를 모두 사용'}).detail,/매수 한도를 모두 사용.*쉽니다/)
 assert.equal(currentChecks({...resting,buyBlock:'매수 한도를 모두 사용'},null,now)[2].state,'쉬는 중')
 assert.equal(verdict({...resting,restedAt:minutesAgo(20)}).tone,'warn')
 assert.match(verdict({...resting,problem:{message:'KB 조회 실패',at:minutesAgo(1)}}).detail,/KB 조회 실패/)
 const rest=(message,result='watched')=>summarizeRuns([{slot:100,result,message:message+' · 매수 후보 검사 쉼',finished_at:minutesAgo(1)}])
 for(const summary of [rest('보유 3종목 매도 감시 정상 · 동시 보유 종목 수가 가득 참'),rest('오늘 매수 시도 횟수를 모두 사용','stopped'),
  rest('보유 종목 매도 감시 실패 1건 (011200 KB 현재가 타임아웃) · 매수 한도를 모두 사용','error')])
  assert.deepEqual([summary.restedAt,summary.rounds,summary.problem],[minutesAgo(1),0,null])
 assert.equal(verdict(null).tone,'warn')
 assert.equal(verdict(health(),false).tone,'muted')
 assert.equal(verdict(health(),false,false).title,'꺼져 있음')
 const opening=new Date('2026-12-24T00:02:00Z')
 assert.match(verdict(health({lastRunAt:null,lastCompleteAt:null}),true,true,opening).title,/첫 검사 대기/)
})
test('retries inside one five-minute round count as one scan, with their causes',()=>{
 const run=(slot,result,message='')=>({slot,result,message,finished_at:new Date(slot*60_000).toISOString()})
 const summary=summarizeRuns([run(100,'scan_partial','정밀검사 12/14종목 완료 · 신규 매수 보류 · 000001 시세 시간초과'),run(101,'scanned'),run(102,'idle'),
  run(105,'error','KB 조회 실패 · KB 현재가 타임아웃'),run(107,'scan_partial','공시 검증 미완료 · 신규 매수 보류'),run(110,'scanned')])
 assert.equal(summary.rounds,3);assert.equal(summary.completed,2)
 assert.deepEqual(summary.causes,[{label:'KB 시세 응답 지연',count:2},{label:'공시 확인',count:1}])
 assert.match(summary.problem.message,/공시/)
})

test('a recovered exit failure leaves the current state good and stays only in the past counts',()=>{
 const run=(slot,result,message)=>({slot,result,message,finished_at:new Date(slot*60_000).toISOString()})
 const failed=slot=>run(slot,'error','보유 종목 매도 감시 실패 1건 (011200 KB 현재가 타임아웃) · 다음 매수 후보 검사 대기')
 const scanned=run(100,'scanned','보유 1종목 매도 감시 정상 · 시장 정밀검사 14종목 · 매수 후보 1종목')
 const summary=summarizeRuns([scanned,failed(101),run(102,'watched','보유 1종목 매도 감시 정상 · 다음 매수 후보 검사 대기')])
 assert.deepEqual([summary.rounds,summary.completed,summary.problem,summary.exit.misses],[1,1,null,0])
 assert.deepEqual(summary.causes,[{label:'보유 종목 시세 확인',count:1}])
 const at=new Date(103*60_000),token={issuedAt:null,failures:4,failedAt:new Date(90*60_000).toISOString(),reason:'시간 초과'}
 const view=value=>currentChecks({...value,report:null,buyBlock:null},token,at).map(check=>check.tone)
 assert.deepEqual(view(summary),['good','good','good'])
 const broken=summarizeRuns([scanned,failed(101),failed(102)])
 assert.deepEqual([broken.exit.misses,broken.exit.detail],[2,'011200 KB 현재가 타임아웃'])
 assert.deepEqual(view(broken),['good','warn','good'])
 assert.equal(currentChecks({...summary,report:null,buyBlock:null},{...token,failedAt:new Date(102.5*60_000).toISOString()},at)[0].tone,'warn')
 // A scan that finished in the same run as a failed exit check still counts as finished.
 assert.equal(summarizeRuns([run(105,'error','보유 종목 매도 감시 실패 1건 · 시장 정밀검사 14종목 · 매수 후보 0종목')]).completed,1)
 assert.equal(scanVerdict(health({exit:broken.exit}),true,true,now).tone,'warn')
 assert.equal(scanVerdict(health({exit:{...broken.exit,misses:1}}),true,true,now).tone,'info')
})
