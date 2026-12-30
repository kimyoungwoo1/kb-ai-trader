import {readLiveScan} from './marketScan'
import {isKrxRegularSession as inSession,kstTradingDay as tradingDay} from '../../src/marketSession'
import {LIVE_BUY_LIMIT_LABEL,LIVE_BUY_LIMIT_WON,LIVE_MAX_POSITIONS,LIVE_DAILY_BUYS,LIVE_BUY_CONFIRMATION,isLiveOrderTick,liveBuyRequiredCash,liveOrderTick} from '../../src/livePilotLimits'
/**
 * Real-account trial engine. HARD LOCKED by default: Cloudflare has no
 * LIVE_TRADING_HARD_ENABLE binding; D1 live_execution_gate defaults to OFF.
 * The live strategy supplies independent budget-qualified signals. Manual buys use a separate gate.
 */
import {accountRead,fetchKbObserved,type KbAccountEgress} from './kbAccountRead'
import {readKbBuyingPower,evaluateBuyPreview} from './liveRiskPreflight'
import {lookupKbOrder,describeOrderLookupError,lookupKbCancelEvidence,listKbRecentOrders,classifyKbOrderHistoryError,confirmKbCancelLines,makeLimitOrder} from './kbOrderContract'
import {submitKbLimitOnce,submitKbCancelOnce,type BrokerWriteDiagnostic,type BrokerWriteObserver} from './kbOrderSubmit'
import {getKbAccessToken,kbBaseUrl,type KbCredentials} from './kbToken'
import {readLiveBuyJournalSummary,transitionOrder,MAX_MANUAL_BUY_FAILURES,openBuySql,openCancelSql,blockingSellSql,dailyBuysBlocked,type OrderRecord} from './liveOrderJournal'

type Db=any
export type LiveEnv=KbCredentials&KbAccountEgress&{LIVE_TRADING_HARD_ENABLE?:string}
export type LiveFill={id:string;at:string;code:string;side:'BUY'|'SELL';price:number;quantity:number;test?:boolean}
export const MAX_PILOT_WON=LIVE_BUY_LIMIT_WON
const hardSwitch=(env:LiveEnv)=>env.LIVE_TRADING_HARD_ENABLE==='ALLOW_REAL_50000_TRIAL_2026'
const num=(value:unknown)=>{const n=Number(value);return value===null||value===undefined||value===''||!Number.isSafeInteger(n)||n<0?NaN:n}
const changed=(result:any)=>Number(result?.meta?.changes)===1
const dateToKb=(day:string)=>day.replaceAll('-','')
const identity=(side:'BUY'|'SELL',eventId:string)=>'trial-'+side.toLowerCase()+'-'+eventId.replace(/[^A-Za-z0-9:_-]/g,'_').slice(0,103)
const rowFromDb=(r:any):OrderRecord=>({id:String(r.id),tradingDay:String(r.trading_day),code:String(r.code),side:r.side,
 quantity:Number(r.quantity),limitPrice:Number(r.limit_price),reservedWon:Number(r.reserved_won),
 state:r.state,brokerOrderId:r.broker_order_id??null,filledQuantity:Number(r.filled_quantity),updatedAt:String(r.updated_at)})
// The approval names its limit, so a different limit always needs a new approval.
const persistentApproval='PERSISTENT_'+LIVE_BUY_LIMIT_WON
const automaticGateSql="EXISTS (SELECT 1 FROM live_execution_gate WHERE id=1 AND enabled=1 AND trading_day=?)"
const manualGateSql='EXISTS (SELECT 1 FROM live_execution_gate WHERE id=1 AND enabled=0)'
async function manualGateOpen(db:Db,env:LiveEnv,now:Date){
 if(!hardSwitch(env)||!inSession(now))return false
 const row=await db.prepare('SELECT enabled,trading_day FROM live_execution_gate WHERE id=1').first()
 return row?.enabled===0
}
export async function submitManualLimitBuy(db:Db,env:LiveEnv,input:{id:string;code:string;price:number;quantity:number},now=new Date(),observe?:BrokerWriteObserver){
 if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.id)||
    !/^\d{6}$/.test(input.code)||!Number.isSafeInteger(input.price)||input.price<1||
    input.quantity!==1)return 'invalid_signal'
 if(!(await manualGateOpen(db,env,now)))return 'manual_locked'
 if(liveBuyRequiredCash(input.price)>MAX_PILOT_WON)return 'budget_exceeded'
 if(!isLiveOrderTick(input.price))return 'invalid_signal'
 return submitLiveBuy(db,env,{...input,at:now.toISOString(),side:'BUY'},now,'manual',observe)
}
// Shared by the actual manual submission and the read-only rehearsal.
async function inspectManualHistory(db:Db,env:LiveEnv,code:string,now:Date){
 try{
  const history=await listKbRecentOrders(env,1,now)
  if(history.partial||history.checkedDates.length!==1||history.checkedDates[0]!==dateToKb(tradingDay(now)))return {decision:'history_unavailable',reason:history.failedReasons[dateToKb(tradingDay(now))]||'INCOMPLETE'} as const
  if(history.orders.some(order=>order.code===code&&order.remainingQuantity>0))return {decision:'duplicate_or_blocked'} as const
  // Re-use the fresh broker history to check every previous exempt attempt,
  // including a different symbol from the proposed new order.
  const exempt=await db.prepare("SELECT code FROM live_order_journal WHERE trading_day=? AND side='BUY' AND retry_exempt=1").bind(tradingDay(now)).all()
  if(!Array.isArray(exempt?.results)||exempt.results.some((r:any)=>!/^\d{6}$/.test(String(r.code))))return {decision:'journal_unavailable'} as const
  const previous=new Set(exempt.results.map((r:any)=>String(r.code)))
  if(history.orders.some(order=>previous.has(order.code)))return {decision:'duplicate_or_blocked'} as const
 }catch(error){return {decision:'history_unavailable',reason:classifyKbOrderHistoryError(error)} as const}
 return {decision:'pass'} as const
}
export async function diagnoseManualBuy(db:Db,env:LiveEnv,input:{code:string;price:number;quantity:number},now=new Date()){
 const checks:{label:string;status:'PASS'|'BLOCKED'|'UNVERIFIED';detail:string}[]=[]
 const add=(label:string,status:'PASS'|'BLOCKED'|'UNVERIFIED',detail:string)=>checks.push({label,status,detail})
 const {code,price,quantity}=input
 let payloadValid=false
 try{
  const built=makeLimitOrder('BUY',input)
  payloadValid=true
  add('SSAM1802 요청 구조','PASS',built.path+' · 지정가 / 수량 1 / 거래소 호가 검증 · 전송하지 않음')
 }catch{add('SSAM1802 요청 구조','BLOCKED','종목코드, 수량, 호가, 수수료 포함 '+LIVE_BUY_LIMIT_LABEL+' 한도 확인 필요')}
 const gate=await getLiveGate(db,env,now)
 let rawGate:any
 try{rawGate=await db.prepare('SELECT enabled,trading_day FROM live_execution_gate WHERE id=1').first()}catch{}
 add('수동 주문 게이트',gate.hardEnabled&&rawGate?.enabled===0?'PASS':'BLOCKED','실계좌 서버 플래그 및 자동매매 OFF 확인')
 add('정규장',inSession(now)?'PASS':'UNVERIFIED',inSession(now)?'현재 정규장':'정규장에 다시 점검 필요')
 let journal:Awaited<ReturnType<typeof readLiveBuyJournalSummary>>|undefined
 try{
  journal=await readLiveBuyJournalSummary(db,tradingDay(now),true)
  const cancel=await db.prepare("SELECT COUNT(*) AS n "+openCancelSql).first()
  const remaining=journal.dailyBuys===0&&journal.active===0&&journal.symbols<LIVE_MAX_POSITIONS&&num(cancel?.n)===0
  add('D1 원장 및 실패 안전 제한',remaining?'PASS':'BLOCKED', '당일 차단 건수 '+journal.dailyBuys+' · 진행 주문 '+journal.active+' · 보유 종목 '+journal.symbols+'/'+LIVE_MAX_POSITIONS+' · 미확정 취소 '+String(cancel?.n??'미확인'))
 }catch{add('D1 원장 및 재시험 제한','BLOCKED','원장 또는 취소 상태 읽기 실패')}
 let auth=false
 if(payloadValid){
  try{const started=Date.now();await getKbAccessToken(env);auth=true;add('KB OAuth','PASS','유효 토큰 확보 · '+(Date.now()-started)+'ms')}
  catch(error){add('KB OAuth','BLOCKED',classifyKbOrderHistoryError(error))}
 }
 let balances:Awaited<ReturnType<typeof readKbBuyingPower>>|null=null
 if(payloadValid&&auth){
  // Direct history is the same origin/transport as writes, but not proof of
  // the write endpoint or write permissions. No SSAM request is issued.
  const start=Date.now()
  const [history,cash,holding]=await Promise.allSettled([
   inspectManualHistory(db,env,code,now),readKbBuyingPower(env,code),readKbHeldQuantity(env,code)
  ])
  const h=history.status==='fulfilled'?history.value:null
  add('KB 직접 통신 · 전체 주문내역',h?.decision==='pass'?'PASS':'BLOCKED',
   (h?.decision==='pass'?'SSQM2341 직접 조회 및 기존 주문 검사 통과':(h?.decision||'조회 실패')+(h&&'reason' in h?' · '+h.reason:''))+' · 병렬 점검 '+(Date.now()-start)+'ms')
  if(cash.status==='fulfilled')balances=cash.value
  add('KB 주문가능금액',balances&&balances.orderableCash>=liveBuyRequiredCash(price)&&balances.buyingPower>=liveBuyRequiredCash(price)?'PASS':'BLOCKED',balances?'주문가능금액 실조회 완료':'SSQM1802 조회 실패')
  add('KB 보유수량 교차 확인',holding.status==='fulfilled'&&holding.value===0?'PASS':'BLOCKED',holding.status==='fulfilled'?'해당 종목 보유 '+holding.value+'주':'SSQM2952/SSQM1801 교차 조회 실패')
 }
 const preview=evaluateBuyPreview(code,price,quantity,balances,{now,manual:true,dailyBuys:journal?.dailyBuys,activeTrialOrders:journal?.active,otherTrialSymbols:journal?.symbols})
 if(!journal||journal.principal+preview.requiredCash>MAX_PILOT_WON){preview.permitted=false;preview.reasons.push('원장 예약금 포함 한도 검증 필요')}
 for(const check of checks)if(check.status!=='PASS'){preview.permitted=false;if(!preview.reasons.includes(check.label+' · '+check.detail))preview.reasons.push(check.label+' · '+check.detail)}
 add('실제 매수 API 접수·체결','UNVERIFIED','실제 SSAM1802 POST는 보내지 않았습니다. 통과해도 접수/체결 보장은 아닙니다.')
 return {success:true,mode:'READ_ONLY_MANUAL_DIAGNOSTIC',brokerWritesVerified:false,preview,checks,checkedAt:now.toISOString()}
}
export async function getLiveGate(db:Db|undefined,env:LiveEnv,now=new Date()){
 if(!db)return {enabled:false,armed:false,persistent:false,hardEnabled:hardSwitch(env),reason:'D1 연결 없음'}
 try{
  const row=await db.prepare('SELECT enabled,trading_day,updated_at FROM live_execution_gate WHERE id=1').first()
  const persistent=hardSwitch(env)&&row?.enabled===1&&row.trading_day===persistentApproval
  const armed=persistent
  const enabled=armed&&inSession(now)
  return {enabled,armed,persistent,hardEnabled:hardSwitch(env),
    tradingDay:persistent?null:row?.trading_day||null,
    reason:enabled?'정규장 주문 허용':armed?'승인 유지 · 정규장 대기':'기본 잠금 · 주문 발송 불가'}
 }catch{return {enabled:false,armed:false,persistent:false,hardEnabled:hardSwitch(env),reason:'D1 실행 잠금 확인 실패'}}
}
export async function disarmLiveTrading(db:Db|undefined){
 if(!db)return false
 try{
  await db.prepare('INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) VALUES(1,0,NULL,?) ON CONFLICT(id) DO UPDATE SET enabled=0,trading_day=NULL,updated_at=excluded.updated_at')
   .bind(new Date().toISOString()).run()
  return true
 }catch{return false}
}
export async function armLiveTrading(db:Db|undefined,env:LiveEnv,confirmation:string,now=new Date()){
 if(!db||!hardSwitch(env)||confirmation!==LIVE_BUY_CONFIRMATION||!inSession(now))return false
 try{
  const [active,cancels]=await Promise.all([
   db.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED')").first(),
   db.prepare("SELECT COUNT(*) AS n "+openCancelSql).first()
  ])
  if(num(active?.n)!==0||num(cancels?.n)!==0)return false
  const armed=await db.prepare("INSERT INTO live_execution_gate(id,enabled,trading_day,updated_at) SELECT 1,1,?,? "+
   "WHERE NOT EXISTS(SELECT 1 FROM live_order_journal WHERE state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED')) "+
   "AND NOT EXISTS(SELECT 1 "+openCancelSql+") "+
   "ON CONFLICT(id) DO UPDATE SET enabled=1,trading_day=excluded.trading_day,updated_at=excluded.updated_at")
   .bind(persistentApproval,now.toISOString()).run()
  return changed(armed)
 }catch{return false}
}
/** Independent KB holdings cross-check before any REAL order.
 * SSQM2952 may omit/collapse positions; a zero balance is not proof that
 * no shares are held. Cross-validate against the dashboard's SSQM1801 source.
 * No real-money write is ever sent by these reads.
 */
function stockQuantity(row:any,codeField:'is_cd'|'is_no',quantityField:'hld_q'|'gnrl_q'):number|null{
 const rawCode=String(row?.[codeField]??'').trim().replace(/^A(?=[0-9]{6}$)/,'')
 if(rawCode!==''){
   if(!/^[0-9]{6}$/.test(rawCode))return null // foreign equity; not in domestic trial
   if(row?.[quantityField]===null||row?.[quantityField]===undefined||row?.[quantityField]==='')
     throw Error('KB 보유수량 필수 숫자 필드 누락 · 실주문 차단')
   const amount=num(row[quantityField])
   if(!Number.isSafeInteger(amount))throw Error('KB 보유수량 숫자 검증 실패 · 실주문 차단')
   return amount
 }
 // A missing security code means this row cannot prove that target is absent.
 throw Error('KB 보유종목코드 필드 누락 · 실주문 차단')
}
export async function readKbHeldQuantity(env:KbCredentials&KbAccountEgress,code:string):Promise<number>{
 if(!/^[0-9]{6}$/.test(code))throw Error('종목코드 오류')
 const token=await getKbAccessToken(env)
 const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'}
 const body=(dataBody:unknown)=>JSON.stringify({
  dataHeader:{ipAddr:'127.0.0.1',macAddr:'00:00:00:00:00:00'},dataBody
 })
 const fetchRead=accountRead(env.KB_MARKET_EGRESS)??fetchKbObserved
 const valuationResponse=await fetchRead(kbBaseUrl(env)+'/api/v1/ssqm2952',{
  method:'POST',headers,body:body({excg_mktpr_ccd:'A'}),
  signal:AbortSignal.timeout(15000)
 })
 if(!valuationResponse.ok)throw Error('KB 자산평가 보유수량 조회 실패')
 const valuation:any=await valuationResponse.json()
 if(String(valuation?.dataHeader?.resultCode)!=='200'||!Array.isArray(valuation?.dataBody?.Record1))
  throw Error('KB 자산평가 수량 검증 실패')
 let valuationShares=0
 for(const row of valuation.dataBody.Record1){
  const rawCode=String(row?.is_cd??'').trim().replace(/^A(?=[0-9]{6}$)/,'')
  if(rawCode!==code){if(!rawCode)throw Error('KB 자산평가 종목코드 누락');continue}
  const rawQuantity=row?.hld_q??row?.ec_q
  if(rawQuantity===null||rawQuantity===undefined||rawQuantity==='')
   throw Error('KB 자산평가 보유수량 누락')
  const q=num(rawQuantity)
  if(!Number.isSafeInteger(q))throw Error('KB 자산평가 보유수량 오류')
  valuationShares+=q
 }
 if(!Number.isSafeInteger(valuationShares))throw Error('KB 자산평가 수량 합산 오류')
 let availableShares=0,nextKey=''
 const seen=new Set<string>()
 for(let page=0;page<10;page++){
  const response=await fetchRead(kbBaseUrl(env)+'/api/v1/ssqm1801',{
   method:'POST',headers,body:body({mkt_tm_ccd:'1',nxt_key:nextKey,inq_clsf:'0',is_no:''}),
   signal:AbortSignal.timeout(15000)
  })
  if(!response.ok)throw Error('KB 실제 보유종목 조회 실패')
  const holdings:any=await response.json()
  if(String(holdings?.dataHeader?.resultCode)!=='200'||!Array.isArray(holdings?.dataBody?.Record1))
   throw Error('KB 보유종목 응답 검증 실패')
  for(const row of holdings.dataBody.Record1){
   const rawCode=String(row?.is_no??'').trim().replace(/^A(?=[0-9]{6}$)/,'')
   if(!rawCode)throw Error('KB 보유종목코드 누락 · 실주문 차단')
   if(rawCode!==code)continue
   const q=stockQuantity(row,'is_no','gnrl_q')
   if(q===null)throw Error('국내주식 보유수량 확인 실패')
   // gnrl_q stays 0 for shares bought today, while ordr_psbl_q already counts them.
   const sellable=num(row?.ordr_psbl_q)
   availableShares+=Number.isSafeInteger(sellable)?Math.max(q,sellable):q
  }
  if(!Number.isSafeInteger(availableShares))throw Error('KB 보유종목 수량 합산 오류')
  const next=String(holdings.dataBody.nxt_key??'').trim()
  if(!next){
   if(valuationShares!==availableShares)
    throw Error('KB 계좌평가·보유종목 수량 불일치 · 실주문 차단')
   return valuationShares
  }
  if(seen.has(next))throw Error('KB 보유종목 다음키 반복')
  seen.add(next);nextKey=next
 }
 throw Error('KB 보유종목 페이지 한도 초과 · 실주문 차단')
}
/** Read-only SSQM1801 orderable stock check before any live SELL. This is KB's own answer to
 * how many shares may be sold now, and the same request the account screen shows. */
export async function readKbSellableQuantity(env:KbCredentials&KbAccountEgress,code:string):Promise<number>{
 if(!/^[0-9]{6}$/.test(code))throw Error('종목코드 오류')
 const token=await getKbAccessToken(env)
 const fetchRead=accountRead(env.KB_MARKET_EGRESS)??fetchKbObserved
 let nextKey='',total=0
 const seen=new Set<string>()
 for(let page=0;page<10;page++){
  const response=await fetchRead(kbBaseUrl(env)+'/api/v1/ssqm1801',{
   method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
   body:JSON.stringify({dataHeader:{ipAddr:'127.0.0.1',macAddr:'00:00:00:00:00:00'},
     dataBody:{inq_clsf:'0',is_no:'',mkt_tm_ccd:'1',nxt_key:nextKey}}),
   signal:AbortSignal.timeout(15000)
  })
  if(!response.ok)throw Error('KB 주문가능 보유수량 HTTP 오류')
  const payload:any=await response.json()
  if(String(payload?.dataHeader?.resultCode)!=='200'||!Array.isArray(payload?.dataBody?.Record1))
   throw Error('KB 주문가능 보유수량 검증 실패')
  for(const row of payload.dataBody.Record1){
   if(String(row?.is_no??'').trim().replace(/^A(?=[0-9]{6}$)/,'')!==code)continue
   const n=num(row?.ordr_psbl_q)
   if(!Number.isSafeInteger(n))throw Error('KB 매도 가능 수량 숫자 오류')
   total+=n
  }
  const next=String(payload.dataBody.nxt_key??'').trim()
  if(!next){
   if(!Number.isSafeInteger(total))throw Error('매도 가능 수량 합계 오류')
   return total
  }
  if(seen.has(next))throw Error('KB 보유수량 다음키 반복')
  seen.add(next);nextKey=next
 }
 throw Error('KB 주문가능 보유수량 페이지 한도 초과')
}
/** This is the ONLY entry point for prospective live trades from Cron. */
export async function processLiveFill(db:Db|undefined,env:LiveEnv,fill:LiveFill,now=new Date()):Promise<string>{
 if(!db||!hardSwitch(env))return 'locked'
 const gate=await getLiveGate(db,env,now)
 if(!gate.enabled)return 'locked'
 if(!fill||fill.test||!['BUY','SELL'].includes(fill.side)||!/^[0-9]{6}$/.test(String(fill.code))||
    !Number.isSafeInteger(fill.price)||fill.price<1||!Number.isSafeInteger(fill.quantity)||fill.quantity<1||
    !/^[A-Za-z0-9:_.-]{1,120}$/.test(fill.id||''))return 'invalid_signal'
 const age=now.getTime()-Date.parse(fill.at)
 if(!Number.isFinite(age)||age<0||age>90_000)return 'stale_signal'
 const tick=liveOrderTick(fill.price)
 const price=(fill.side==='BUY'?Math.floor(fill.price/tick):Math.ceil(fill.price/tick))*tick
 if(!Number.isSafeInteger(price))return 'invalid_signal'
 const orderFill={...fill,price}
 return fill.side==='BUY'?submitLiveBuy(db,env,orderFill,now,'persistent'):submitLiveSell(db,env,orderFill,now)
}
// Local fail-closed guards precede expensive broker reads. This does not
// replace the atomic reservation, the final fresh account reads or the gate.
export async function inspectBuyJournal(db:Db,now:Date,manual=false,requiredCash=0){
 try{
  const summary=await readLiveBuyJournalSummary(db,tradingDay(now),manual)
  if(dailyBuysBlocked(summary.dailyBuys,manual)||summary.active>0||summary.symbols>=LIVE_MAX_POSITIONS)return 'risk_blocked' as const
  // A cheaper candidate may still fit what open positions leave of the budget.
  if(summary.principal+requiredCash>MAX_PILOT_WON)return 'budget_exceeded' as const
  if(manual){
   const cancel=await db.prepare("SELECT COUNT(*) AS n "+openCancelSql).first()
   if(num(cancel?.n)!==0)return 'risk_blocked' as const
  }
  return summary
 }catch{return 'journal_unavailable' as const}
}
async function inspectLiveBuy(db:Db,env:LiveEnv,fill:Pick<LiveFill,'code'|'price'|'quantity'>,now:Date,manual:boolean,checkHistory:boolean){
 const quantity=manual?fill.quantity:1
 if(quantity!==1||liveBuyRequiredCash(fill.price)>MAX_PILOT_WON)return 'budget_exceeded'
 const early=await inspectBuyJournal(db,now,manual,liveBuyRequiredCash(fill.price))
 if(typeof early==='string')return early
 if(!manual){
  // Exit tracking allows one automatic round trip per symbol. Never buy a
  // symbol again when the engine could not sell it afterwards.
  try{
   const sold=await db.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE side='SELL' AND code=?").bind(fill.code).first()
   if(num(sold?.n)!==0)return 'symbol_already_traded'
   const open=await db.prepare('SELECT COUNT(*) AS n FROM live_order_journal WHERE code=? AND '+openBuySql).bind(fill.code).first()
   if(num(open?.n)!==0)return 'already_held_in_real_account'
  }catch{return 'journal_unavailable'}
 }
 if(manual){
  const history=await inspectManualHistory(db,env,fill.code,now)
  if(history.decision!=='pass')return history.decision
 }
 const [buyingPower,holdings]=await Promise.allSettled([
  readKbBuyingPower(env,fill.code),readKbHeldQuantity(env,fill.code),
 ])
 if(buyingPower.status==='rejected')
  return holdings.status==='rejected'?'buy_account_checks_failed':'buying_power_unverified'
 if(holdings.status==='rejected')return 'buy_holdings_unverified'
 const balances=buyingPower.value,held=holdings.value
 if(held>0)return 'already_held_in_real_account'
 let summary
 try{summary=await readLiveBuyJournalSummary(db,tradingDay(now),manual)}catch{return 'journal_unavailable'}
 const preview=evaluateBuyPreview(fill.code,fill.price,quantity,balances,{
  now,manual,dailyBuys:summary.dailyBuys,activeTrialOrders:summary.active,otherTrialSymbols:summary.symbols
 })
 if(preview.requiredCash>Math.min(balances.orderableCash,balances.buyingPower))return 'insufficient_cash'
 if(!preview.permitted||summary.principal+preview.requiredCash>MAX_PILOT_WON)return 'risk_blocked'
 // Persistent consent replaces the daily click, so check the current day's
 // KB order-history path before placing a new buy.
 if(checkHistory){
  try{
   const history=await listKbRecentOrders(env,1,now)
   if(history.partial||history.checkedDates.length!==1)return 'history_unavailable'
  }catch{return 'history_unavailable'}
 }
 return {quantity,requiredCash:preview.requiredCash}
}
export async function diagnoseAutoBuy(db:Db,env:LiveEnv,now=new Date()){
 const gate=await getLiveGate(db,env,now)
 if(!gate.enabled)return {decision:'locked'}
 const scan=await readLiveScan(db)
 const item=scan?.candidates.find(candidate=>/^\d{6}$/.test(candidate?.code)&&
  Number.isSafeInteger(candidate.trigger)&&liveBuyRequiredCash(candidate.trigger)<=MAX_PILOT_WON)
 if(!scan||!item)return {decision:'no_sample'}
 const tick=liveOrderTick(item.trigger)
 const sample={code:item.code,name:typeof item.name==='string'?item.name.slice(0,80):item.code,
  price:Math.floor(item.trigger/tick)*tick,quantity:1,scanAt:scan.checkedAt}
 const check=await inspectLiveBuy(db,env,sample,now,false,gate.persistent)
 return {sample,decision:typeof check==='string'?check:'prechecks_passed'}
}
async function submitLiveBuy(db:Db,env:LiveEnv,fill:LiveFill,now:Date,mode:'persistent'|'manual',observe?:BrokerWriteObserver):Promise<string>{
 const manual=mode==='manual'
 const check=await inspectLiveBuy(db,env,fill,now,manual,mode==='persistent')
 if(typeof check==='string')return check
 const {quantity,requiredCash}=check
 if(mode==='persistent'){
  const checkedAt=new Date()
  if(!inSession(checkedAt)||tradingDay(checkedAt)!==tradingDay(now))return 'locked'
  if(checkedAt.getTime()-Date.parse(fill.at)>90_000)return 'stale_signal'
 }
 const day=tradingDay(now),stamp=now.toISOString()
 if(manual){
  const checkedAt=new Date()
  if(!inSession(checkedAt)||tradingDay(checkedAt)!==day)return 'manual_locked'
 }
 const id=manual?'manual-buy-'+fill.id:identity('BUY',fill.id)
 const gate=manual?manualGateSql:automaticGateSql
 const cancelGuard=manual?" AND NOT EXISTS (SELECT 1 "+openCancelSql+")":''
 // Automatic counts all daily attempts. Manual checks unreviewed failures
 // and the failure ceiling, not accepted orders that were fully canceled.
 const dailyGuard=manual
  ?"NOT EXISTS (SELECT 1 FROM live_order_journal WHERE trading_day=? AND side='BUY' AND state='REJECTED' AND retry_exempt=0) "+
   "AND (SELECT COUNT(*) FROM live_order_journal WHERE trading_day=? AND side='BUY' AND filled_quantity>0)<"+LIVE_DAILY_BUYS
  :"(SELECT COUNT(*) FROM live_order_journal WHERE trading_day=? AND side='BUY')<"+LIVE_DAILY_BUYS
 const attemptGuard=manual?" AND (SELECT COUNT(*) FROM live_order_journal WHERE trading_day=? AND side='BUY' AND state='REJECTED')<"+MAX_MANUAL_BUY_FAILURES:''
 const tradedGuard=manual?'':" AND NOT EXISTS (SELECT 1 FROM live_order_journal WHERE side='SELL' AND code=?)"
 const sql="INSERT OR IGNORE INTO live_order_journal (id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) "+
   "SELECT ?,?,?, 'BUY',?,?,?,'RESERVED',NULL,0,?,? WHERE "+gate+" "+
   "AND "+dailyGuard+" "+
   "AND NOT EXISTS (SELECT 1 FROM live_order_journal WHERE state NOT IN ('REJECTED','CANCELED','FILLED') OR (code=? AND "+openBuySql+")) "+
   "AND (SELECT COUNT(DISTINCT code) FROM live_order_journal WHERE "+openBuySql+")<"+LIVE_MAX_POSITIONS+" "+
   "AND (SELECT COALESCE(SUM(reserved_won),0) FROM live_order_journal WHERE "+openBuySql+")+?<="+MAX_PILOT_WON+tradedGuard+cancelGuard+attemptGuard
 const saved=await db.prepare(sql).bind(id,day,fill.code,quantity,fill.price,requiredCash,stamp,stamp,...(manual?[]:[persistentApproval]),...(manual?[day,day]:[day]),fill.code,requiredCash,...(manual?[day]:[fill.code])).run()
 if(!changed(saved))return 'duplicate_or_blocked'
 return claimAndSubmit(db,env,id,fill.code,'BUY',quantity,fill.price,now,manual,observe)
}
async function submitLiveSell(db:Db,env:LiveEnv,fill:LiveFill,now:Date):Promise<string>{
 const owned=await db.prepare("SELECT COALESCE(SUM(CASE WHEN side='BUY' THEN filled_quantity ELSE -filled_quantity END),0) AS shares FROM live_order_journal WHERE code=? AND id NOT LIKE 'manual-buy-%'").bind(fill.code).first()
 const shares=num(owned?.shares)
 if(!Number.isSafeInteger(shares)||shares<1)return 'no_trial_shares'
 const buy=await db.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE code=? AND id NOT LIKE 'manual-buy-%' AND side='BUY' AND (state='FILLED' OR (state='CANCELED' AND filled_quantity>0))").bind(fill.code).first()
 const existing=await db.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE code=? AND "+blockingSellSql).bind(fill.code).first()
 if(num(buy?.n)!==1||num(existing?.n)!==0)return 'sell_not_safe'
 // The settled balance is 0 until a purchase settles, so requiring it would block every
 // stop loss for two trading days. The orderable quantity alone proves the shares can be sold.
 let sellable:number
 try{sellable=await readKbSellableQuantity(env,fill.code)}catch{return 'account_not_verified'}
 if(sellable<shares)return 'real_holding_insufficient'
 const id=identity('SELL',fill.id),day=tradingDay(now),stamp=now.toISOString()
 const sql="INSERT OR IGNORE INTO live_order_journal (id,trading_day,code,side,quantity,limit_price,reserved_won,state,broker_order_id,filled_quantity,created_at,updated_at) "+
  "SELECT ?,?,?,'SELL',?,?,0,'RESERVED',NULL,0,?,? WHERE "+automaticGateSql+" "+
  "AND NOT EXISTS(SELECT 1 FROM live_order_journal WHERE code=? AND "+blockingSellSql+") "+
  // Another symbol's open order must not delay this position's stop loss.
  "AND NOT EXISTS(SELECT 1 FROM live_order_journal WHERE code=? AND state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED'))"
 const saved=await db.prepare(sql).bind(id,day,fill.code,shares,fill.price,stamp,stamp,persistentApproval,fill.code,fill.code).run()
 if(!changed(saved))return 'duplicate_or_blocked'
 return claimAndSubmit(db,env,id,fill.code,'SELL',shares,fill.price,now)
}
async function claimAndSubmit(db:Db,env:LiveEnv,id:string,code:string,side:'BUY'|'SELL',quantity:number,price:number,now:Date,manual=false,observe?:BrokerWriteObserver):Promise<string>{
 // A durable pre-send marker is installed atomically with the claim.
 // The subsequent POST fence must be won before the adapter may send.
 const pending:BrokerWriteDiagnostic={request_id:crypto.randomUUID(),tr:side==='BUY'?'SSAM1802':'SSAM1801',
  side,stage:'pre_send',outcome:'awaiting_post_fence',duration_ms:0,post_started:false,journal_saved:true}
 const pendingJson=JSON.stringify(pending)
 const claimed=await db.prepare("UPDATE live_order_journal SET state='SENDING',updated_at=?,write_diagnostic=? WHERE id=? AND state='RESERVED' AND "+
  (manual?manualGateSql:automaticGateSql))
  .bind(new Date().toISOString(),pendingJson,id,...(manual?[]:[persistentApproval])).run()
 if(!changed(claimed))return 'not_claimed'
 // A crash AFTER claiming cannot lead to another submission. That row remains SENDING.
 const checkAt=new Date()
 const allowed=manual?await manualGateOpen(db,env,checkAt):(await getLiveGate(db,env,checkAt)).enabled
 if(!allowed||tradingDay(checkAt)!==tradingDay(now)){
  // Only this invocation owns the claim, and no broker call has occurred.
  const diagnostic:BrokerWriteDiagnostic={request_id:crypto.randomUUID(),tr:side==='BUY'?'SSAM1802':'SSAM1801',
   side,stage:'pre_send',outcome:'gate_closed',duration_ms:0,post_started:false,journal_saved:true}
  const closed=await db.prepare("UPDATE live_order_journal SET state='REJECTED',updated_at=?,write_diagnostic=?,retry_exempt=? WHERE id=? AND state='SENDING' AND broker_order_id IS NULL AND filled_quantity=0")
   .bind(checkAt.toISOString(),JSON.stringify(diagnostic),side==='BUY'?1:0,id).run()
  const saved=changed(closed)
  try{observe?.({...diagnostic,journal_saved:saved})}catch{}
  return saved?'disarmed_after_claim':'unknown_order_result'
 }
 let diagnostic:BrokerWriteDiagnostic|undefined
 let result
 try{result=await submitKbLimitOnce(env,side,{code,quantity,price},
  value=>{diagnostic=value},
  async()=>{
   const at=new Date()
   if(tradingDay(at)!==tradingDay(now)||!inSession(at))return false
   const open=manual?await manualGateOpen(db,env,at):(await getLiveGate(db,env,at)).enabled
   if(!open)return false
   // CAS against the original pending marker. A recovery or lost claim
   // prevents POST. Once this fence is persisted, absence is NOT proof.
   const authorized=JSON.stringify({...pending,outcome:'post_fence_committed',post_started:true})
   const fence=await db.prepare("UPDATE live_order_journal SET write_diagnostic=?,updated_at=? WHERE id=? AND state='SENDING' AND write_diagnostic=? AND broker_order_id IS NULL AND filled_quantity=0 AND "+
    (manual?manualGateSql:automaticGateSql)).bind(authorized,at.toISOString(),id,pendingJson,...(manual?[]:[persistentApproval])).run()
   return changed(fence)
  })}
 catch{return 'unknown_order_result'}
 const state=result.state==='ACCEPTED'?'ACCEPTED':result.state==='REJECTED'?'REJECTED':'UNKNOWN'
 let saved=false
 try{
  // A missing diagnostic or ambiguous POST can never grant a retry.
  const proof=diagnostic as BrokerWriteDiagnostic|undefined
  const unsent=side==='BUY'&&result.state==='REJECTED'&&!!result.notSent&&proof?.post_started===false
  const stored=await db.prepare("UPDATE live_order_journal SET state=?,broker_order_id=?,updated_at=?,write_diagnostic=?,retry_exempt=? WHERE id=? AND state='SENDING' AND filled_quantity=0")
   .bind(state,result.state==='ACCEPTED'?result.brokerOrderNo:null,new Date().toISOString(),proof?JSON.stringify({...proof,journal_saved:true}):null,unsent?1:0,id).run()
  saved=changed(stored)
 }catch{/* Never retry an order after failure to persist its result. */}
 if(diagnostic){
  const final={...(diagnostic as BrokerWriteDiagnostic),journal_saved:saved}
  console.log(JSON.stringify({event:'kb_order_journal',request_id:final.request_id,saved,state}))
  try{observe?.(final)}catch{/* Observability must not affect the order outcome. */}
 }
 if(!saved)return 'unknown_order_result'
 if(result.state==='REJECTED'&&result.notSent==='authentication')return 'order_auth_not_sent'
 if(result.state==='REJECTED'&&result.notSent==='pre_send')return 'disarmed_after_claim'
 return result.state==='ACCEPTED'?'accepted_not_filled':result.state==='REJECTED'?'rejected':'unknown_order_result'
}
/**
 * Cancel unresolved BUY/SELL limit orders after 5 minutes of age.
 * A durable UNIQUE cancel claim is persisted BEFORE contacting KB, so duplicated Cron
 * invocations never send two cancels. When KB still shows the order open five minutes after a
 * cancel without a positive answer, the claim is renewed once per five minutes: a cancel names
 * its original order, so repeating it can never affect another order.
 * An accepted cancel request is NOT proof that the remaining shares were canceled.
 */
export async function cancelStaleLiveOrders(
 db:Db|undefined,env:LiveEnv,now=new Date()
):Promise<{attempted:number;accepted:number;unknown:number;skipped:number}>{
 const result={attempted:0,accepted:0,unknown:0,skipped:0}
 if(!db||!hardSwitch(env)||!(await getLiveGate(db,env,now)).enabled)return result
 const staleBefore=new Date(now.getTime()-5*60_000).toISOString()
 // An order of an earlier day lapsed at that close; reconciliation settles it without a cancel.
 const rowsResult=await db.prepare(
  "SELECT * FROM live_order_journal WHERE state IN ('ACCEPTED','PARTIAL') AND broker_order_id IS NOT NULL AND id NOT LIKE 'manual-buy-%' AND trading_day=? AND created_at<=? AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=live_order_journal.id) ORDER BY created_at ASC LIMIT 10"
 ).bind(tradingDay(now),staleBefore).all()
 const repeats=await db.prepare(
  "SELECT o.*,c.updated_at AS cancel_updated_at FROM live_order_journal o JOIN live_cancel_journal c ON c.order_id=o.id "+
  "WHERE o.state IN ('ACCEPTED','PARTIAL','CANCEL_REQUESTED') AND o.broker_order_id IS NOT NULL AND o.id NOT LIKE 'manual-buy-%' AND o.trading_day=? "+
  "AND c.status IN ('CLAIMED','UNKNOWN','REJECTED') AND c.updated_at<=? ORDER BY o.created_at ASC LIMIT 10"
 ).bind(tradingDay(now),staleBefore).all()
 const rows=[...(rowsResult?.results??[]),...(repeats?.results??[])]
 for(const raw of rows){
  const row=rowFromDb(raw)
  if(!/^[0-9]{1,15}$/.test(row.brokerOrderId||'')||!Number.isSafeInteger(row.filledQuantity)||
      row.filledQuantity>=row.quantity||row.filledQuantity<0){
   result.skipped++;continue
  }
  // IMPORTANT: an ACK may be stale. Read the broker status before claiming.
  // If the broker reports a fill, let reconciliation settle it first.
  let broker
  try{broker=await lookupKbOrder(env,dateToKb(row.tradingDay),row.brokerOrderId!,row.code,row.side)}
  catch{result.skipped++;continue}
  if(!broker.found||!broker.order||broker.order.filledQuantity<row.filledQuantity||
     broker.order.orderQuantity!==row.quantity||broker.order.orderPrice!==row.limitPrice||
     broker.order.remainingQuantity<=0){
   result.skipped++;continue
  }
  // Conditional claim: simultaneous Cron executions cannot both send. A repeat must win
  // the same comparison against the previous attempt's timestamp.
  const claim=raw.cancel_updated_at?await db.prepare(
   "UPDATE live_cancel_journal SET status='CLAIMED',cancel_order_no=NULL,updated_at=? WHERE order_id=? AND broker_order_id=? "+
   "AND status IN ('CLAIMED','UNKNOWN','REJECTED') AND updated_at=?"
  ).bind(new Date().toISOString(),row.id,row.brokerOrderId,raw.cancel_updated_at).run():await db.prepare(
   "INSERT OR IGNORE INTO live_cancel_journal(order_id,broker_order_id,status,cancel_order_no,claimed_at,updated_at) "+
   "SELECT id,broker_order_id,'CLAIMED',NULL,?,? FROM live_order_journal "+
   "WHERE id=? AND state IN ('ACCEPTED','PARTIAL') AND broker_order_id=? "+
   "AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=?)"
  ).bind(now.toISOString(),now.toISOString(),row.id,row.brokerOrderId,row.id).run()
  if(!changed(claim)){result.skipped++;continue}
  result.attempted++
  try{
   const marked=await db.prepare(
    "UPDATE live_order_journal SET state='CANCEL_REQUESTED',updated_at=? "+
    "WHERE id=? AND state IN ('ACCEPTED','PARTIAL','CANCEL_REQUESTED') AND broker_order_id=?"
   ).bind(new Date().toISOString(),row.id,row.brokerOrderId).run()
   if(!changed(marked)){result.unknown++;continue}
  }catch{result.unknown++;continue}
  // If the user disarms in the interim, NEVER send a cancel write. Claim remains.
  if(!(await getLiveGate(db,env,new Date())).enabled){result.unknown++;continue}
  let status:'ACKNOWLEDGED'|'UNKNOWN'|'REJECTED'='UNKNOWN'
  let cancelNo:string|null=null
  try{
   const ack=await submitKbCancelOnce(env,row.code,row.brokerOrderId!)
   status=ack.state==='ACCEPTED'?'ACKNOWLEDGED':ack.state==='REJECTED'?'REJECTED':'UNKNOWN'
   if(ack.state==='ACCEPTED')cancelNo=ack.brokerOrderNo
  }catch{status='UNKNOWN'}
  try{
   await db.prepare(
    "UPDATE live_cancel_journal SET status=?,cancel_order_no=?,updated_at=? "+
    "WHERE order_id=? AND status='CLAIMED'"
   ).bind(status,cancelNo,new Date().toISOString(),row.id).run()
  }catch{status='UNKNOWN'}
  if(status==='ACKNOWLEDGED')result.accepted++
  else result.unknown++
 }
 return result
}

/** Read-only reconciliation. An accepted cancel acknowledgment NEVER proves
 * the original open shares were canceled. Terminal CANCELED requires an
 * independent SSQM2341 completion row linked by both order numbers, plus
 * quantity conservation. Ambiguous results remain CANCEL_REQUESTED.
 */
export async function resolveMissingLiveOrder(db:Db,env:LiveEnv,id:string,now=new Date()){
 if(!/^[A-Za-z0-9:_.-]{1,120}$/.test(id))return {decision:'ineligible'} as const
 const raw=await db.prepare('SELECT * FROM live_order_journal WHERE id=?').bind(id).first()
 if(!raw)return {decision:'ineligible'} as const
 const row=rowFromDb(raw)
 const date=new Date(row.tradingDay+'T03:00:00.000Z')
 // No historic UNKNOWN or generic REJECTED row receives a retry exemption.
 let proof:BrokerWriteDiagnostic|undefined
 try{proof=JSON.parse(raw.write_diagnostic||'null')??undefined}catch{}
 const rejected=row.state==='REJECTED'&&raw.retry_exempt===0&&proof?.side==='BUY'&&
  proof.stage==='response'&&proof.outcome==='broker_rejected'&&proof.post_started===true&&
  proof.journal_saved===true&&proof.order_number_absent===true&&proof.process_flag==='E'&&
  /^\d{3}$/.test(proof.result_code||'')&&proof.result_code!=='200'&&/^\d{4}$/.test(proof.process_code||'')&&
  Number.isInteger(proof.http_status)&&((proof.http_status!>=200&&proof.http_status!<300)||(proof.http_status!>=400&&proof.http_status!<500))
 // KB answered with its non-success flag and no order number, or with L545
 // (symbol not tradable on NXT, so smart routing was refused). It stays UNKNOWN
 // until complete broker history also shows no order for this symbol.
 const declined=row.state==='UNKNOWN'&&raw.retry_exempt===0&&proof?.side==='BUY'&&proof.tr==='SSAM1802'&&
  proof.stage==='response'&&proof.outcome==='unverified_ack'&&proof.post_started===true&&proof.journal_saved===true&&
  proof.http_status===200&&proof.result_code==='200'&&proof.process_flag==='B'&&
  /^[A-Z0-9]{4}$/.test(proof.process_code||'')&&proof.process_code!=='0005'&&
  (proof.order_number_absent===true||proof.process_code==='L545')
 const unsentPending=(row.state==='RESERVED'||(row.state==='SENDING'&&proof?.side==='BUY'&&proof.tr==='SSAM1802'&&
  proof.stage==='pre_send'&&proof.outcome==='awaiting_post_fence'&&proof.post_started===false&&proof.journal_saved===true))
 // Only RESERVED or a new fenced pre-POST claim can prove no order was sent.
 // Legacy SENDING and POST-fenced rows must remain uncertain.
 if((row.state!=='UNKNOWN'&&!rejected&&!unsentPending)||row.brokerOrderId!==null||row.filledQuantity!==0||
    row.side!=='BUY'||row.quantity!==1||!/^\d{6}$/.test(row.code)||
    !Number.isSafeInteger(row.limitPrice)||row.limitPrice<1||
    !Number.isSafeInteger(row.reservedWon)||row.reservedWon<row.limitPrice||row.reservedWon>MAX_PILOT_WON||
    !Number.isFinite(date.getTime())||
    tradingDay(date)!==row.tradingDay||row.tradingDay>tradingDay(now))return {decision:'ineligible'} as const
 const sameDay=row.tradingDay===tradingDay(now)
 const age=now.getTime()-Date.parse(row.updatedAt)
 if((sameDay||rejected||declined||unsentPending)&&(!Number.isFinite(age)||age<300_000))return {decision:'too_recent'} as const
 const gate=await db.prepare('SELECT enabled,trading_day FROM live_execution_gate WHERE id=1').first()
 if(gate?.enabled!==0)return {decision:'locked'} as const
 const day=dateToKb(row.tradingDay)
 try{
  const history=await listKbRecentOrders(env,1,date,env.KB_MARKET_EGRESS)
  if(history.partial||history.checkedDates.length!==1||history.checkedDates[0]!==day){
   const status=history.failedBusinessCodes[day]
   return {decision:'history_unavailable',day:row.tradingDay,
    reason:history.failedReasons[day]??'INCOMPLETE',attempts:history.failedAttempts[day],
    businessCode:status?[status.resultCode,status.processCode,status.processFlag].join('/'):undefined} as const
  }
  if(history.orders.some(order=>order.code===row.code))return {decision:'broker_record_found'} as const
 }catch(error){
  return {decision:'history_unavailable',day:row.tradingDay,
   reason:classifyKbOrderHistoryError(error),attempts:undefined,businessCode:undefined} as const
 }
 if(unsentPending){
  // Atomic competition with the claim and the pre-POST fence. Neither an
  // old worker nor the fenced worker can send after this CAS wins.
  const evidence:BrokerWriteDiagnostic={request_id:proof?.request_id||crypto.randomUUID(),tr:'SSAM1802',side:'BUY',
   stage:'pre_send',outcome:'unsent_recovered',duration_ms:0,post_started:false,journal_saved:true}
  const update=await db.prepare(
   "UPDATE live_order_journal SET state='REJECTED',retry_exempt=1,updated_at=?,write_diagnostic=? WHERE id=? AND state=? AND retry_exempt=0 "+
   "AND side='BUY' AND broker_order_id IS NULL AND filled_quantity=0 AND updated_at=? AND write_diagnostic IS ? "+
   "AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=?) AND "+manualGateSql
  ).bind(now.toISOString(),JSON.stringify(evidence),id,row.state,row.updatedAt,raw.write_diagnostic??null,id).run()
  return {decision:changed(update)?'retry_verified':'ineligible'} as const
 }
 if(rejected||declined){
  // Rejection + full history + explicit operator confirmation. Preserve audit.
  const update=await db.prepare(
   "UPDATE live_order_journal SET state='REJECTED',retry_exempt=1,updated_at=? WHERE id=? AND state=? AND retry_exempt=0 "+
   "AND side='BUY' AND broker_order_id IS NULL AND filled_quantity=0 AND updated_at=? AND write_diagnostic=? "+
   "AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=?) AND "+manualGateSql
  ).bind(now.toISOString(),id,row.state,row.updatedAt,raw.write_diagnostic,id).run()
  return {decision:changed(update)?'retry_verified':'ineligible'} as const
 }
 // A same-day absence is evidence of no visible order, not a definitive
 // rejection during the session. Keep UNKNOWN until 15:40 KST, then require
 // a fresh complete history read. The daily claim is retained in all cases.
 const local=new Date(now.getTime()+9*3_600_000)
 if(sameDay&&local.getUTCHours()*60+local.getUTCMinutes()<940)
  return {decision:'no_record_today'} as const
 const resolved=transitionOrder(row,'REJECTED',0,null,now)
 const update=await db.prepare(
  "UPDATE live_order_journal SET state=?,updated_at=? WHERE id=? AND trading_day=? AND code=? "+
  "AND side='BUY' AND quantity=? AND limit_price=? AND reserved_won=? AND state='UNKNOWN' AND broker_order_id IS NULL "+
  "AND filled_quantity=0 AND updated_at=? AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=?) "+
  "AND EXISTS (SELECT 1 FROM live_execution_gate WHERE id=1 AND enabled=0)"
 ).bind(resolved.state,resolved.updatedAt,id,row.tradingDay,row.code,row.quantity,row.limitPrice,row.reservedWon,row.updatedAt,id).run()
 return {decision:changed(update)?'resolved':'ineligible'} as const
}

/** Recover an uncertain historical order only after the operator identifies the
 * exact original KB order in M-able. This operation is read-only at KB: never
 * submit a BUY, SELL or cancel, and never infer cancellation from a zero remainder.
 * The date-scoped complete history must prove the original and, if applicable,
 * its linked completed cancellation. Keep all order claims and the daily limit.
 */
export async function recoverMissingLiveOrder(
 db:Db,env:LiveEnv,id:string,brokerOrderNo:string,cancelOrderNo='',now=new Date()
){
 const fail=(decision:string,message:string)=>({decision,message})
 if(!/^[A-Za-z0-9:_.-]{1,120}$/.test(id)||!/^\d{1,15}$/.test(brokerOrderNo)||
    (cancelOrderNo!==''&&(!/^\d{1,15}$/.test(cancelOrderNo)||cancelOrderNo===brokerOrderNo)))
  return fail('ineligible','원주문번호와 취소 주문번호를 확인해 주세요.')
 const raw=await db.prepare('SELECT * FROM live_order_journal WHERE id=?').bind(id).first()
 if(!raw)return fail('ineligible','주문 원장을 찾지 못했습니다.')
 const row=rowFromDb(raw)
 const date=new Date(row.tradingDay+'T03:00:00.000Z')
 const age=now.getTime()-Date.parse(row.updatedAt)
 let sendProof:BrokerWriteDiagnostic|undefined
 try{sendProof=JSON.parse(raw.write_diagnostic||'null')??undefined}catch{}
 const fenced=sendProof?.outcome==='post_fence_committed'&&sendProof.stage==='pre_send'&&sendProof.post_started===true&&sendProof.journal_saved===true&&sendProof.side===row.side&&sendProof.tr===(row.side==='BUY'?'SSAM1802':'SSAM1801')
 const missing=['UNKNOWN','SENDING'].includes(row.state)&&row.brokerOrderId===null&&row.filledQuantity===0
 const known=['ACCEPTED','PARTIAL'].includes(row.state)&&row.brokerOrderId===brokerOrderNo&&!!cancelOrderNo
 if((!missing&&!known)||
    !['BUY','SELL'].includes(row.side)||!/^\d{6}$/.test(row.code)||
    !Number.isSafeInteger(row.quantity)||row.quantity<1||
    !Number.isSafeInteger(row.limitPrice)||row.limitPrice<1||
    !Number.isFinite(date.getTime())||tradingDay(date)!==row.tradingDay||
    row.tradingDay>tradingDay(now)||(row.state==='SENDING'&&row.tradingDay===tradingDay(now)&&(!fenced||age<300_000))||!Number.isFinite(age)||age<120_000)
  return fail('ineligible','응답 미확정 주문 또는 기존 접수 주문의 취소 증빙만 확인할 수 있습니다. 당일 SENDING은 전송 허가 증빙이 있고 5분이 지난 경우에만 복구합니다.')
 // Explicit operator recovery is not permitted while automatic ordering is armed.
 const gate=await db.prepare('SELECT enabled,trading_day FROM live_execution_gate WHERE id=1').first()
 if(gate?.enabled!==0)return fail('locked','실계좌 자동매매를 잠근 뒤 복구해 주세요.')
 const day=dateToKb(row.tradingDay)
 let history
 try{history=await listKbRecentOrders(env,1,date,env.KB_MARKET_EGRESS)}
 catch(error){return fail('history_unavailable','KB 주문내역 조회 실패 · '+classifyKbOrderHistoryError(error))}
 if(history.partial||history.checkedDates.length!==1||history.checkedDates[0]!==day)
  return fail('history_unavailable','KB 주문내역 조회 미완료 · '+(history.failedReasons[day]??'INCOMPLETE'))
 const sameIntent=history.orders.filter(order=>order.code===row.code&&order.side===row.side&&
  order.orderQuantity===row.quantity&&order.orderPrice===row.limitPrice&&
  (!order.originalOrderNo||/^0+$/.test(order.originalOrderNo))&&
  (!order.cancelOrAmend||/^0+$/.test(order.cancelOrAmend)))
 if(sameIntent.length!==1||sameIntent[0].orderNo!==brokerOrderNo)
  return fail('ambiguous','원주문번호·종목·수량·지정가가 유일하게 일치하지 않습니다. 원장과 잠금을 유지합니다.')
 const original=sameIntent[0]
 if(original.filledQuantity<row.filledQuantity||original.filledQuantity>row.quantity)
  return fail('ambiguous','KB 체결수량 검증 실패 · 원장을 유지합니다.')
 let next:'ACCEPTED'|'PARTIAL'|'FILLED'|'CANCELED'
 let filled=original.filledQuantity
 if(cancelOrderNo){
  let proof
  try{proof=confirmKbCancelLines(history.orders,brokerOrderNo,cancelOrderNo,row.code,row.side,row.quantity,row.filledQuantity)}
  catch{return fail('cancel_unverified','KB 취소 증빙 검증 실패 · 원장을 유지합니다.')}
  if(proof.fullyFilled){next='FILLED';filled=row.quantity}
  else if(proof.confirmed){next='CANCELED';filled=proof.filledQuantity}
  else return fail('cancel_unverified','KB 최종 취소 증빙이 확인되지 않았습니다. M-able 내역을 다시 확인해 주세요.')
 }else if(original.filledQuantity===row.quantity&&original.remainingQuantity===0)next='FILLED'
 else if(original.remainingQuantity>0&&original.filledQuantity+original.remainingQuantity===row.quantity)
  next=original.filledQuantity>0?'PARTIAL':'ACCEPTED'
 else return fail('cancel_unverified','미체결 수량이 0인 것만으로 취소 완료를 판단할 수 없습니다. KB 취소 주문번호를 확인해 주세요.')
 // Same-day fenced SENDING may be recovered from positive broker evidence only.
 // Validate via UNKNOWN without persisting an intermediate state.
 const uncertain=row.state==='SENDING'?transitionOrder(row,'UNKNOWN',0,null,now):row
 transitionOrder(uncertain,next,filled,brokerOrderNo,now)
 const update=await db.prepare(
  "UPDATE live_order_journal SET state=?,broker_order_id=?,filled_quantity=?,updated_at=? "+
  "WHERE id=? AND trading_day=? AND code=? AND side=? AND quantity=? AND limit_price=? "+
  "AND state=? AND broker_order_id IS ? AND filled_quantity=? AND updated_at=? "+
  "AND EXISTS (SELECT 1 FROM live_execution_gate WHERE id=1 AND enabled=0) "+
  "AND NOT EXISTS (SELECT 1 FROM live_cancel_journal WHERE order_id=?) "+
  "AND NOT EXISTS (SELECT 1 FROM live_order_journal WHERE broker_order_id=? AND id<>?)"
 ).bind(next,brokerOrderNo,filled,now.toISOString(),id,row.tradingDay,row.code,row.side,row.quantity,
  row.limitPrice,row.state,row.brokerOrderId,row.filledQuantity,row.updatedAt,id,brokerOrderNo,id).run()
 if(!changed(update))return fail('ineligible','주문 상태 또는 잠금이 변경됐거나 이미 연결된 주문번호입니다.')
 return {decision:'recovered',state:next,message:next==='CANCELED'?'KB 취소 완료 증빙 확인 · 원장 종결':
  next==='FILLED'?'KB 원주문번호 및 체결 수량 복구 완료':'KB 원주문번호 복구 완료 · 기존 체결 감시로 이어집니다.'}
}

/** Close a filled manual buy that was sold outside this engine (M-able).
 * Read-only at KB. Zero holdings alone are not proof because a balance can lag
 * a fill, so a matching filled sell in KB history is also required.
 */
export async function closeManualPosition(db:Db,env:LiveEnv,id:string,now=new Date()){
 const fail=(decision:string,message:string)=>({decision,message})
 if(!/^manual-buy-[A-Za-z0-9-]{1,100}$/.test(id))return fail('ineligible','수동 매수 기록만 종결할 수 있습니다.')
 const raw=await db.prepare('SELECT * FROM live_order_journal WHERE id=?').bind(id).first()
 if(!raw)return fail('ineligible','주문 원장을 찾지 못했습니다.')
 const row=rowFromDb(raw)
 let proof:Record<string,unknown>={}
 try{const value=JSON.parse(raw.write_diagnostic||'null');if(value&&typeof value==='object'&&!Array.isArray(value))proof=value}catch{}
 if(row.side!=='BUY'||!['FILLED','CANCELED'].includes(row.state)||!Number.isSafeInteger(row.filledQuantity)||
    row.filledQuantity<1||!/^\d{6}$/.test(row.code)||proof.position_closed_at)
  return fail('ineligible','체결된 수동 매수 중 아직 종결되지 않은 기록만 처리할 수 있습니다.')
 const gate=await db.prepare('SELECT enabled,trading_day FROM live_execution_gate WHERE id=1').first()
 if(gate?.enabled!==0)return fail('locked','실계좌 자동매매를 잠근 뒤 종결해 주세요.')
 let history
 try{history=await listKbRecentOrders(env,5,now,env.KB_MARKET_EGRESS)}
 catch(error){return fail('history_unavailable','KB 주문내역 조회 실패 · '+classifyKbOrderHistoryError(error))}
 if(history.partial||history.checkedDates.length!==5)
  return fail('history_unavailable','KB 최근 5거래일 주문내역 조회 미완료 · 잠시 후 다시 시도해 주세요.')
 const since=dateToKb(row.tradingDay)
 const filled=(side:'BUY'|'SELL')=>history.orders.filter(order=>order.code===row.code&&order.side===side&&order.orderDate>=since)
  .reduce((sum,order)=>sum+order.filledQuantity,0)
 if(filled('SELL')<Math.max(row.filledQuantity,filled('BUY')))
  return fail('sell_unverified','KB 최근 5거래일 내역에서 매수 수량만큼의 매도 체결을 확인하지 못했습니다. 기록을 유지합니다.')
 let held:number
 try{held=await readKbHeldQuantity(env,row.code)}
 catch{return fail('holding_unverified','KB 보유수량 교차 확인 실패 · 기록을 유지합니다.')}
 if(held!==0)return fail('still_held','KB 계좌에 해당 종목이 '+held+'주 남아 있습니다. 매도 직후라면 잔고 반영 후 다시 시도해 주세요.')
 const update=await db.prepare(
  "UPDATE live_order_journal SET write_diagnostic=?,updated_at=? WHERE id=? AND side='BUY' AND state=? AND filled_quantity=? "+
  "AND updated_at=? AND write_diagnostic IS ? AND "+manualGateSql
 ).bind(JSON.stringify({...proof,position_closed_at:now.toISOString()}),now.toISOString(),id,row.state,row.filledQuantity,
  row.updatedAt,raw.write_diagnostic??null).run()
 if(!changed(update))return fail('ineligible','주문 상태 또는 잠금이 변경됐습니다. 새로고침 후 다시 확인해 주세요.')
 return {decision:'closed',message:'KB 매도 체결과 보유 0주 확인 · 수동 매수 기록을 종결했습니다.'}
}

const SETTLED_ABSENT_MS=5*60_000
/** An automatic sell KB never answered, or one interrupted before its result was saved. Either
 * KB's complete list shows the order, which is then tracked, or it shows no sell of this stock
 * at all after five minutes, which ends the attempt so that the stop loss can try again. */
async function settleUnansweredSell(db:Db,env:LiveEnv,row:OrderRecord,now:Date):Promise<string|null>{
 const age=now.getTime()-Date.parse(row.updatedAt)
 // A server run may still be sending this order.
 if(!Number.isFinite(age)||(row.state!=='UNKNOWN'&&age<SETTLED_ABSENT_MS))return 'KB 응답 대기 중'
 const history=await completeDayHistory(env,row)
 if(typeof history==='string')return history
 const sells=history.filter(order=>order.code===row.code&&order.side==='SELL'&&/^0*$/.test(order.originalOrderNo))
 const known=await db.prepare("SELECT broker_order_id FROM live_order_journal WHERE broker_order_id IS NOT NULL AND trading_day=?").bind(row.tradingDay).all()
 const taken=new Set((known?.results??[]).map((item:any)=>String(item.broker_order_id)))
 const unclaimed=sells.filter(order=>!taken.has(order.orderNo))
 if(unclaimed.length){
  const match=unclaimed.filter(order=>order.orderQuantity===row.quantity&&order.orderPrice===row.limitPrice)
  if(unclaimed.length!==1||match.length!==1)return 'KB에 같은 종목의 다른 매도 주문이 있어 구분할 수 없음'
  const saved=await db.prepare("UPDATE live_order_journal SET state='ACCEPTED',broker_order_id=?,updated_at=? "+
   "WHERE id=? AND state=? AND broker_order_id IS NULL AND filled_quantity=0 AND updated_at=? "+
   "AND NOT EXISTS (SELECT 1 FROM live_order_journal WHERE broker_order_id=?)")
   .bind(match[0].orderNo,now.toISOString(),row.id,row.state,row.updatedAt,match[0].orderNo).run()
  return changed(saved)?null:'주문 상태 변경됨'
 }
 if(age<SETTLED_ABSENT_MS)return 'KB 내역에 아직 없음'
 // The state comparison also stops an interrupted run from sending afterwards.
 const saved=await db.prepare("UPDATE live_order_journal SET state='REJECTED',updated_at=?,write_diagnostic=? "+
  "WHERE id=? AND side='SELL' AND state=? AND broker_order_id IS NULL AND filled_quantity=0 AND updated_at=?")
  .bind(now.toISOString(),JSON.stringify({side:'SELL',tr:'SSAM1801',stage:'response',outcome:'absence_verified',post_started:false}),
   row.id,row.state,row.updatedAt).run()
 return changed(saved)?null:'주문 상태 변경됨'
}
/** Every KB order of the row's own trading day, or the reason the list is not complete. */
async function completeDayHistory(env:LiveEnv,row:OrderRecord){
 const day=dateToKb(row.tradingDay)
 try{
  const history=await listKbRecentOrders(env,1,new Date(row.tradingDay+'T03:00:00.000Z'),env.KB_MARKET_EGRESS)
  return history.partial||history.checkedDates.length!==1||history.checkedDates[0]!==day
   ?'KB 주문내역 조회 미완료 · '+(history.failedReasons[day]??'INCOMPLETE'):history.orders
 }catch(error){return 'KB 주문내역 조회 실패 · '+classifyKbOrderHistoryError(error)}
}
/** Settles an order whose cancel was never acknowledged, or a day order left from an earlier
 * trading day. Returns what KB's complete list proves, or the reason nothing is proven yet. */
async function settleFromDayHistory(env:LiveEnv,row:OrderRecord,lapsed:boolean):Promise<{state:'FILLED'|'CANCELED'|'OPEN';filled:number}|string>{
 const orders=await completeDayHistory(env,row)
 if(typeof orders==='string')return orders
 const own=orders.filter(order=>order.code===row.code&&order.side===row.side)
 const original=own.filter(order=>order.orderNo===row.brokerOrderId)
 if(original.length!==1)return 'KB 내역에서 원주문을 찾지 못함'
 const {orderQuantity,orderPrice,filledQuantity,remainingQuantity}=original[0]
 if(orderQuantity!==row.quantity||orderPrice!==row.limitPrice||filledQuantity<row.filledQuantity||filledQuantity>row.quantity)
  return 'KB 원주문 내용 불일치'
 if(filledQuantity===row.quantity)return {state:'FILLED',filled:filledQuantity}
 for(const cancel of own.filter(order=>order.originalOrderNo===row.brokerOrderId))try{
  const proof=confirmKbCancelLines(own,row.brokerOrderId!,cancel.orderNo,row.code,row.side,row.quantity,row.filledQuantity)
  if(proof.confirmed)return {state:'CANCELED',filled:proof.filledQuantity}
 }catch{/* Not proof; the checks below still apply. */}
 // These are regular-session day orders, so nothing of them survives that day's close.
 if(lapsed)return {state:'CANCELED',filled:filledQuantity}
 return remainingQuantity>0?{state:'OPEN',filled:filledQuantity}:'KB 취소 완료 표시 대기'
}

export async function reconcileLiveOrders(db:Db|undefined,env:LiveEnv,now=new Date()):Promise<{checked:number;updated:number;unresolved:number;reasons:Record<string,string>}>{
 // Why each order could not be settled in this run, for the owner's delay notice.
 const reasons:Record<string,string>={}
 if(!db)return {checked:0,updated:0,unresolved:0,reasons}
 const result=await db.prepare("SELECT * FROM live_order_journal WHERE state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED') ORDER BY created_at LIMIT 10").all()
 const rows=Array.isArray(result?.results)?result.results:[]
 let checked=0,updated=0,unresolved=0
 for(const raw of rows){
  const row=rowFromDb(raw)
  if(!row.brokerOrderId){
   if(row.side!=='SELL'){unresolved++;continue}
   checked++
   try{
    const reason=await settleUnansweredSell(db,env,row,now)
    if(reason){reasons[row.id]=reason;unresolved++}else updated++
   }catch{unresolved++}
   continue
  }
  let actual:null|Awaited<ReturnType<typeof lookupKbOrder>>['order']=null
  let canceled=false
  let canceledFilled=row.filledQuantity
  const lapsed=row.tradingDay<tradingDay(now)
  let useHistory=lapsed
  if(row.state==='CANCEL_REQUESTED'){
   let cancelInfo:any
   try{
    cancelInfo=await db.prepare('SELECT status,cancel_order_no,broker_order_id FROM live_cancel_journal WHERE order_id=?')
     .bind(row.id).first()
   }catch{unresolved++;continue}
   if(cancelInfo?.status!=='ACKNOWLEDGED')useHistory=true
   if(!useHistory&&cancelInfo?.status==='ACKNOWLEDGED'&&
      cancelInfo?.broker_order_id===row.brokerOrderId&&
      /^[0-9]{1,15}$/.test(String(cancelInfo?.cancel_order_no??''))&&
      cancelInfo.cancel_order_no!==row.brokerOrderId){
    let proof
    try{
     proof=await lookupKbCancelEvidence(env,dateToKb(row.tradingDay),
      row.brokerOrderId,String(cancelInfo.cancel_order_no),row.code,row.side,
      row.quantity,row.filledQuantity)
    }catch{unresolved++;continue}
    checked++
    if(proof.confirmed){
     canceled=true
     canceledFilled=proof.filledQuantity
    }else if(proof.fullyFilled){
     actual={orderNo:row.brokerOrderId,code:row.code,side:row.side,
       orderQuantity:row.quantity,filledQuantity:row.quantity,remainingQuantity:0,
       orderPrice:row.limitPrice,cancelOrAmend:'',originalOrderNo:''}
    }else if(proof.original){
     actual=proof.original
    }else{unresolved++;continue}
   }
  }
  if(useHistory){
   const settled=await settleFromDayHistory(env,row,lapsed)
   checked++
   if(typeof settled==='string'){reasons[row.id]=settled;unresolved++;continue}
   if(settled.state==='CANCELED'){canceled=true;canceledFilled=settled.filled}
   else actual={orderNo:row.brokerOrderId,code:row.code,side:row.side,orderQuantity:row.quantity,
    filledQuantity:settled.filled,remainingQuantity:row.quantity-settled.filled,orderPrice:row.limitPrice,cancelOrAmend:'',originalOrderNo:''}
  }
  if(!actual&&!canceled){
   let found
   // Stop-loss checks start only after a fill is confirmed, so this read also gets the Seoul route.
   try{found=await lookupKbOrder(env,dateToKb(row.tradingDay),row.brokerOrderId,row.code,row.side,env.KB_MARKET_EGRESS)}
   catch(error){reasons[row.id]=describeOrderLookupError(error);unresolved++;continue}
   checked++
   if(!found.found||!found.order){reasons[row.id]='KB 오늘 내역에 이 주문번호 없음';unresolved++;continue}
   actual=found.order
  }
  if(canceled){
   try{
    transitionOrder(row,'CANCELED',canceledFilled,row.brokerOrderId)
    const update=await db.prepare(
     "UPDATE live_order_journal SET state='CANCELED',filled_quantity=?,updated_at=? "+
     "WHERE id=? AND state IN ('ACCEPTED','PARTIAL','CANCEL_REQUESTED') AND filled_quantity=? AND broker_order_id=? AND state=?"
    ).bind(canceledFilled,new Date().toISOString(),row.id,row.filledQuantity,row.brokerOrderId,row.state).run()
    if(changed(update))updated++;else unresolved++
   }catch{unresolved++}
   continue
  }
  if(!actual){unresolved++;continue}
  if(actual.orderQuantity!==row.quantity||actual.orderPrice!==row.limitPrice||
     actual.filledQuantity<row.filledQuantity){
    reasons[row.id]='주문 내용 불일치 · KB '+actual.orderQuantity+'주 × '+actual.orderPrice+'원, 체결 '+actual.filledQuantity+'주'
    unresolved++;continue
  }
  let next:'ACCEPTED'|'PARTIAL'|'FILLED'|'CANCEL_REQUESTED'
  if(actual.filledQuantity===row.quantity&&actual.remainingQuantity===0)next='FILLED'
  else if(actual.remainingQuantity>0)
   next=row.state==='CANCEL_REQUESTED'?'CANCEL_REQUESTED':actual.filledQuantity>0?'PARTIAL':'ACCEPTED'
  else{reasons[row.id]='KB 체결·미체결 수량이 주문 수량과 맞지 않음';unresolved++;continue}
  if(next===row.state&&actual.filledQuantity===row.filledQuantity)continue
  try{
   transitionOrder(row,next,actual.filledQuantity,row.brokerOrderId)
   const updatedRow=await db.prepare('UPDATE live_order_journal SET state=?,filled_quantity=?,updated_at=? WHERE id=? AND state=? AND filled_quantity=? AND broker_order_id=?')
    .bind(next,actual.filledQuantity,new Date().toISOString(),row.id,row.state,row.filledQuantity,row.brokerOrderId).run()
   if(changed(updatedRow))updated++;else unresolved++
  }catch{unresolved++}
 }
 return {checked,updated,unresolved,reasons}
}
