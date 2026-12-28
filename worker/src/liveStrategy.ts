import {getLiveGate,processLiveFill,inspectBuyJournal,type LiveEnv,type LiveFill} from './liveExecution'
import {observePaperFill,recordLiveDecision} from './liveTrial'
import {readDailyRange,isPriceSuspect,entryRangeDecision} from './dailyRange'
import {liveEntry,type Pending,type Quote} from './liveCandidates'
import {readLiveScan,type Post} from './marketScan'

/** Holdings whose exit condition could not be evaluated this minute count as failed. */
export type ExitCheck={held:number;failed:number;reason?:string;blocked?:BlockedSell[]}
/** A due sale that was not sent. It is tried again every minute. */
export type BlockedSell={code:string;decision:string}
const unsentSells=new Set(['account_not_verified','real_holding_insufficient','sell_not_safe','no_trial_shares',
 'duplicate_or_blocked','not_claimed','stale_signal','invalid_signal'])
// One more quote attempt, unless the run is already slow: another minute's check follows anyway.
const EXIT_RETRY_BUDGET_MS=25_000

/** Stop-loss, take-profit and holding-period exits. Depends only on the live order
 * journal, never on the market scan, so a failed or slow scan cannot delay a sale.
 */
export async function runLiveExits(db:any,env:LiveEnv,post:Post,now=new Date()):Promise<ExitCheck>{
 if(!db||!(await getLiveGate(db,env,now)).enabled)return {held:0,failed:0}
 let failed=0,reason=''
 const blocked:BlockedSell[]=[],startedAt=Date.now()
 const miss=(code:string,why:string)=>{failed++;reason=reason||code+' '+why.slice(0,60)}
 const readQuote=async(code:string):Promise<Quote|undefined>=>{
  const response=await post('/api/kb/quotes',{stocks:[{code}]})
  return response.results?.find((item:Quote)=>item.code===code)
 }
 const owned=await db.prepare(`SELECT code,limit_price,filled_quantity,created_at FROM live_order_journal
  WHERE side='BUY' AND id NOT LIKE 'manual-buy-%' AND filled_quantity>0
  AND state IN ('FILLED','CANCELED') AND NOT EXISTS(
   SELECT 1 FROM live_order_journal sell WHERE sell.side='SELL' AND sell.code=live_order_journal.code)`).all()

 // One failed read or order must not stop the exit checks of the others.
 const holdings=owned.results??[]
 for(const holding of holdings)try{
  let quote=await readQuote(holding.code).catch(()=>undefined)
  if((!quote||quote.error||!quote.price)&&Date.now()-startedAt<EXIT_RETRY_BUDGET_MS)quote=await readQuote(holding.code)
  const checked=Date.parse(quote?.checked_at??'')
  if(!quote||quote.error||!Number.isFinite(checked)||Date.now()-checked<0||Date.now()-checked>30_000||
   !Number.isSafeInteger(quote.price)||quote.price!<=0){miss(holding.code,quote?.error||'시세 응답 없음');continue}
  const basis=Number(holding.limit_price)
  const age=now.getTime()-Date.parse(holding.created_at)
  if(!Number.isSafeInteger(basis)||basis<=0||!Number.isFinite(age)||age<0){miss(holding.code,'매수 기록 확인 실패');continue}
  if(quote.price!<basis*1.05&&quote.price!>basis*0.97&&age<15*24*3600_000)continue
  const fill:LiveFill={id:'live-exit-'+holding.code+'-'+Date.parse(holding.created_at),code:holding.code,
   side:'SELL',price:quote.price!,quantity:Number(holding.filled_quantity),at:quote.checked_at}
  // Do not sell on a price the exchange could not have traded. If the independent
  // history is unavailable the exit still proceeds: a stop loss must not wait for it.
  const range=await readDailyRange(holding.code)
  if(range&&isPriceSuspect(quote.price!,range)){
   await recordLiveDecision(db,{...fill,id:fill.id+'-price-check'},'price_suspect')
   miss(holding.code,'비정상 시세')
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
