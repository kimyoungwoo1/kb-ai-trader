import {getLiveGate,processLiveFill,inspectBuyJournal,type LiveEnv,type LiveFill} from './liveExecution'
import {observePaperFill,recordLiveDecision} from './liveTrial'
import {readDailyRange,isPriceSuspect,needsSecondQuote,entryRangeDecision} from './dailyRange'
import {kstTradingDay} from '../../src/marketSession'
import {LIVE_MAX_HOLDING_DAYS,LIVE_STOP_LOSS_RATIO,LIVE_TAKE_PROFIT_RATIO} from '../../src/livePilotLimits'
import {liveEntry,type Pending,type Quote} from './liveCandidates'
import {readLiveScan,type Post} from './marketScan'
import {blockingSellSql} from './liveOrderJournal'

/** Holdings whose exit condition could not be evaluated this minute count as failed. */
export type ExitCheck={held:number;failed:number;reason?:string;blocked?:BlockedSell[]}
/** A due sale that was not sent. It is tried again every minute. */
export type BlockedSell={code:string;decision:string}
const unsentSells=new Set(['account_not_verified','real_holding_insufficient','sell_not_safe','no_trial_shares',
 'duplicate_or_blocked','not_claimed','stale_signal','invalid_signal'])
// One more quote attempt, unless the run is already slow: another minute's check follows anyway.
const EXIT_RETRY_BUDGET_MS=25_000
// KB refused the sale itself, so the same order a minute later would most likely be refused too.
const REFUSED_SELL_WAIT_MS=10*60_000
const REFUSED_SELL_MAX_WAIT_MS=60*60_000

const refusedSellSql="side='SELL' AND state='REJECTED' AND CASE WHEN json_valid(write_diagnostic) THEN json_extract(write_diagnostic,'$.outcome')='broker_rejected' ELSE 0 END"

const usableQuote=(quote:Quote|undefined):quote is Quote&{price:number}=>{
 const age=Date.now()-Date.parse(quote?.checked_at??'')
 return !!quote&&!quote.error&&age>=0&&age<=30_000&&Number.isSafeInteger(quote.price)&&quote.price!>0
}

/** Stop-loss, take-profit and holding-period exits. Depends only on the live order
 * journal, never on the market scan, so a failed or slow scan cannot delay a sale.
 */
export async function runLiveExits(db:any,env:LiveEnv,post:Post,now=new Date()):Promise<ExitCheck>{
 if(!db||!(await getLiveGate(db,env,now)).enabled)return {held:0,failed:0}
 let failed=0,reason=''
 const blocked:BlockedSell[]=[],startedAt=Date.now()
 const miss=(code:string,why:string)=>{failed++;reason=reason||code+' '+why.slice(0,60)}
 const readQuote=async(code:string,fresh=false):Promise<Quote|undefined>=>{
  const response=await post('/api/kb/quotes',{stocks:[{code}],...(fresh?{fresh:true}:{})})
  return response.results?.find((item:Quote)=>item.code===code)
 }
 const owned=await db.prepare(`SELECT code,limit_price,filled_quantity,created_at,
  (SELECT COUNT(*) FROM live_order_journal WHERE side='SELL' AND code=bought.code) AS sell_attempts,
  (SELECT COUNT(*) FROM live_order_journal WHERE code=bought.code AND ${blockingSellSql}) AS selling,
  (SELECT COUNT(*) FROM live_order_journal WHERE code=bought.code AND ${refusedSellSql} AND trading_day=?) AS refusals,
  (SELECT MAX(updated_at) FROM live_order_journal WHERE code=bought.code AND ${refusedSellSql} AND trading_day=?) AS refused_at
  FROM live_order_journal bought WHERE side='BUY' AND id NOT LIKE 'manual-buy-%' AND filled_quantity>0
  AND state IN ('FILLED','CANCELED') AND NOT EXISTS(
   SELECT 1 FROM live_order_journal sold WHERE sold.side='SELL' AND sold.state='FILLED' AND sold.code=bought.code)`)
  .bind(kstTradingDay(now),kstTradingDay(now)).all()

 // One failed read or order must not stop the exit checks of the others.
 const holdings=owned.results??[]
 for(const holding of holdings)try{
  // Its sale is already on the way; reconciliation settles that one first.
  if(Number(holding.selling)>0)continue
  let quote=await readQuote(holding.code).catch(()=>undefined)
  if((!quote||quote.error||!quote.price)&&Date.now()-startedAt<EXIT_RETRY_BUDGET_MS)quote=await readQuote(holding.code)
  if(!usableQuote(quote)){miss(holding.code,quote?.error||'시세 응답 없음');continue}
  const basis=Number(holding.limit_price)
  const age=now.getTime()-Date.parse(holding.created_at)
  if(!Number.isSafeInteger(basis)||basis<=0||!Number.isFinite(age)||age<0){miss(holding.code,'매수 기록 확인 실패');continue}
  const due=(price:number)=>price>=basis*LIVE_TAKE_PROFIT_RATIO||price<=basis*LIVE_STOP_LOSS_RATIO||age>=LIVE_MAX_HOLDING_DAYS*24*3600_000
  if(!due(quote.price))continue
  const refusals=Number(holding.refusals)||0
  if(refusals&&Date.now()-Date.parse(holding.refused_at)<Math.min(refusals*REFUSED_SELL_WAIT_MS,REFUSED_SELL_MAX_WAIT_MS)){
   blocked.push({code:holding.code,decision:'sell_refused_wait'});continue
  }
  // KB has sent prices the exchange never traded. One that is impossible, or far from the independent
  // source, is read again past the cache. Without that source the exit still proceeds: a stop loss
  // must not wait for it.
  const range=await readDailyRange(holding.code)
  let confirmed=true
  if(range&&needsSecondQuote(quote.price,range)){
   const first=quote.price,again=await readQuote(holding.code,true).catch(()=>undefined)
   confirmed=usableQuote(again)&&!isPriceSuspect(again.price,range)
   console.log(JSON.stringify({event:'live_exit_price_check',code:holding.code,first,second:again?.price??null,
    previous_close:range.previousClose,independent:range.current??null}))
   if(usableQuote(again)&&confirmed){
    if(!due(again.price))continue
    quote=again
   }
  }
  // Each attempt has its own ID, so overlapping runs still share one and only one is sent.
  const attempts=Number(holding.sell_attempts)||0
  const fill:LiveFill={id:'live-exit-'+holding.code+'-'+Date.parse(holding.created_at)+(attempts?'-r'+attempts:''),code:holding.code,
   side:'SELL',price:quote.price!,quantity:Number(holding.filled_quantity),at:quote.checked_at}
  if(!confirmed){
   await recordLiveDecision(db,{...fill,id:fill.id+'-price-check'},'price_suspect')
   miss(holding.code,'비정상 시세 '+quote.price!.toLocaleString('en-US')+'원')
   continue
  }
  const decision=await processLiveFill(db,env,fill)
  if(unsentSells.has(decision))blocked.push({code:holding.code,decision})
  await recordLiveDecision(db,fill,decision)
 }catch(error){
  miss(holding.code,error instanceof Error?error.message:'시세 조회 실패')
  console.warn('Live holding exit check failed')
 }
 return {held:holdings.length,failed,...(reason?{reason}:{}),...(blocked.length?{blocked}:{})}
}

/** Buys come from the latest verified market scan. Broker submission remains
 * behind the existing account checks and atomic claim.
 */
export async function runLiveEntries(db:any,env:LiveEnv,post:Post,now=new Date()){
 if(!db||!(await getLiveGate(db,env,now)).enabled)return
 if(typeof await inspectBuyJournal(db,new Date())==='string')return
 const scan=await readLiveScan(db)
 if(!scan)return
 const created=Date.parse(scan.checkedAt)
 if(!Number.isFinite(created)||now.getTime()-created<0||now.getTime()-created>180_000)return
 const candidates:Pending[]=scan.candidates.slice(0,5)
 if(!candidates.length)return
 const response=await post('/api/kb/quotes',{stocks:candidates.map(item=>({code:item.code,name:item.name}))})
 const current=await readLiveScan(db)
 if(current?.checkedAt!==scan.checkedAt || JSON.stringify(current.candidates)!==JSON.stringify(candidates))return
 for(const candidate of candidates){
  const quote=response.results?.find((item:Quote)=>item.code===candidate.code)
  if(!quote)continue
  const fill=liveEntry(candidate,quote,new Date())
  if(!fill)continue
  const range=entryRangeDecision(fill.price,await readDailyRange(fill.code))
  if(range!=='pass'){
   await recordLiveDecision(db,fill,range)
   continue
  }
  await observePaperFill(db,{...fill,name:candidate.name,reason:'실계좌 독립 진입 조건 충족'})
  const decision=await processLiveFill(db,env,fill)
  await recordLiveDecision(db,fill,decision)
  // An ambiguous or accepted request must be reconciled before considering another symbol.
  if(!['budget_exceeded','insufficient_cash','already_held_in_real_account','symbol_already_traded'].includes(decision))break
 }
}
