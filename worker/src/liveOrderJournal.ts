import {LIVE_BUY_LIMIT_LABEL,LIVE_BUY_LIMIT_WON,LIVE_DAILY_BUYS} from '../../src/livePilotLimits'
/**
 * Real order safety journal — preparation only.
 * State validation only: no broker HTTP requests belong in this module. An acknowledged order,
 * rejected order, or uncertain transport failure must NEVER be assumed
 * filled. UNKNOWN requires broker-side reconciliation before another attempt.
 */
export const ORDER_STATES=[
 'RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','FILLED','REJECTED','CANCEL_REQUESTED','CANCELED',
] as const
export type OrderState=typeof ORDER_STATES[number]
export type OrderIntent={
 id:string;tradingDay:string;code:string;side:'BUY'|'SELL';
 quantity:number;limitPrice:number;reservedWon:number
}
export type OrderRecord=OrderIntent&{
 state:OrderState;brokerOrderId:string|null;filledQuantity:number;updatedAt:string
}
const edges:Readonly<Record<OrderState,readonly OrderState[]>>={
 RESERVED:['SENDING','REJECTED'],
 SENDING:['UNKNOWN','ACCEPTED','REJECTED'],
 UNKNOWN:['ACCEPTED','PARTIAL','FILLED','REJECTED','CANCELED'],
 ACCEPTED:['PARTIAL','FILLED','CANCEL_REQUESTED','CANCELED','UNKNOWN'],
 PARTIAL:['PARTIAL','FILLED','CANCEL_REQUESTED','CANCELED','UNKNOWN'],
 FILLED:[], REJECTED:[],
 CANCEL_REQUESTED:['CANCEL_REQUESTED','FILLED','CANCELED','UNKNOWN'],
 CANCELED:[],
}
const fixedDay=(s:string)=>/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(s)
export function validateOrderIntent(intent:OrderIntent):string|null{
 if(!/^[0-9]{6}$/.test(intent?.code||''))return '종목코드 오류'
 if(!/^[A-Za-z0-9_:-]{1,120}$/.test(intent?.id||''))return '주문 의도 ID 오류'
 if(!fixedDay(intent?.tradingDay||''))return '거래일 오류'
 if(intent.side!=='BUY'&&intent.side!=='SELL')return '매매 구분 오류'
 if(!Number.isSafeInteger(intent.quantity)||intent.quantity<=0)return '주문 수량 오류'
 if(!Number.isSafeInteger(intent.limitPrice)||intent.limitPrice<=0)return '주문 지정가 오류'
 if(!Number.isSafeInteger(intent.reservedWon)||intent.reservedWon<0)return '예약 금액 오류'
 if(intent.side==='BUY'&&(intent.quantity*intent.limitPrice>LIVE_BUY_LIMIT_WON||
     intent.reservedWon!==intent.quantity*intent.limitPrice))return LIVE_BUY_LIMIT_LABEL+' 매수 한도/예약 금액 오류'
 return null
}
export function transitionOrder(row:OrderRecord,next:OrderState,filledQuantity=row.filledQuantity,
 brokerOrderId=row.brokerOrderId,at=new Date()):OrderRecord{
 if(!ORDER_STATES.includes(next)||!edges[row.state]?.includes(next))
   throw Error('허용되지 않은 주문 상태 전환: '+row.state+' → '+next)
 if(!Number.isSafeInteger(filledQuantity)||filledQuantity<row.filledQuantity||filledQuantity>row.quantity)
   throw Error('체결수량 오류 또는 체결수량 역행')
 if(next==='FILLED'&&filledQuantity!==row.quantity)throw Error('전체 체결 수량 검증 실패')
 if(next==='PARTIAL'&&(filledQuantity<=0||filledQuantity>=row.quantity))
   throw Error('부분 체결 수량 검증 실패')
 if((next==='ACCEPTED'||next==='PARTIAL'||next==='FILLED')&&!brokerOrderId)
   throw Error('증권사 주문번호 없는 체결/접수 상태 금지')
 if(row.brokerOrderId&&brokerOrderId!==row.brokerOrderId)
   throw Error('증권사 주문번호 변경 불가')
 if(!Number.isFinite(at.getTime()))throw Error('유효하지 않은 처리 시간')
 return {...row,state:next,filledQuantity,brokerOrderId,updatedAt:at.toISOString()}
}
export function canSendBrokerOrder(row:OrderRecord):boolean{
 // Only a persisted RESERVED row may be submitted exactly once. Once SENDING
 // was persisted, timeouts become UNKNOWN and MUST NOT resend.
 return row.state==='RESERVED'&&validateOrderIntent(row)===null
}
export function mustReconcileBeforeNextOrder(row:OrderRecord):boolean{
 return ['SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED'].includes(row.state)
}
export const LIVE_ORDER_API_CONTRACT={
 buy:{tr:'SSAM1802',method:'POST',path:'/api/v1/ssam1802'},
 sell:{tr:'SSAM1801',method:'POST',path:'/api/v1/ssam1801'},
 fills:{tr:'SSQM2341',method:'POST',path:'/api/v1/ssqm2341'},
 // These paths identify candidate KB operations only. Never send an order
 // without validating the provider's full field-level contract and responses.
 verified:false,
} as const

// Automatic orders still count every buy attempt. Manual buys do not have
// a daily accepted-order count cap, but filled buys share the same daily limit. Keep a separate three-failure safety cap
// and require evidence before releasing any rejected or uncertain attempt.
export const MAX_MANUAL_BUY_FAILURES=3
// A pilot buy stops occupying the one-symbol slot only when KB-confirmed sells
// cover every filled share. A manual buy is sold outside this engine, so it stays
// open until the operator closes it against KB evidence (closeManualPosition).
const closedBuySql="(live_order_journal.id NOT LIKE 'manual-buy-%' AND live_order_journal.state IN ('FILLED','CANCELED') AND EXISTS ("+
 "SELECT 1 FROM live_order_journal sold WHERE sold.side='SELL' AND sold.state='FILLED' AND sold.code=live_order_journal.code "+
 "AND sold.created_at>=live_order_journal.created_at AND sold.filled_quantity>=live_order_journal.filled_quantity))"
const closedManualSql="(live_order_journal.id LIKE 'manual-buy-%' AND live_order_journal.state IN ('FILLED','CANCELED') AND "+
 "CASE WHEN json_valid(live_order_journal.write_diagnostic) THEN json_extract(live_order_journal.write_diagnostic,'$.position_closed_at') IS NOT NULL ELSE 0 END)"
export const openBuySql="(side='BUY' AND (state NOT IN ('REJECTED','CANCELED') OR (state='CANCELED' AND filled_quantity>0)) AND NOT "+closedBuySql+" AND NOT "+closedManualSql+")"
/** A cancel without a positive answer matters only while its order is unfinished. */
export const openCancelSql="FROM live_cancel_journal WHERE status IN ('CLAIMED','UNKNOWN','REJECTED') AND NOT EXISTS ("+
 "SELECT 1 FROM live_order_journal ended WHERE ended.id=live_cancel_journal.order_id AND ended.state IN ('FILLED','CANCELED','REJECTED'))"
/** A sell that is running or filled. One that ended without selling must not end the stop loss. */
export const blockingSellSql="side='SELL' AND state NOT IN ('REJECTED','CANCELED')"
// Automatic: every attempt today, capped at LIVE_DAILY_BUYS. Manual: unreviewed
// failures, plus today's fills once they reach the limit, so any count blocks.
export const dailyBuysBlocked=(count:number,manual:boolean)=>count>=(manual?1:LIVE_DAILY_BUYS)
export async function readLiveBuyJournalSummary(db:any,day:string,manual=false){
 const daily=manual
  ? "SELECT CASE WHEN COUNT(*)>="+MAX_MANUAL_BUY_FAILURES+" THEN COUNT(*) ELSE COALESCE(SUM(CASE WHEN retry_exempt=0 THEN 1 ELSE 0 END),0) END+("+
    "SELECT CASE WHEN COUNT(*)>="+LIVE_DAILY_BUYS+" THEN COUNT(*) ELSE 0 END FROM live_order_journal bought WHERE bought.trading_day=? AND bought.side='BUY' AND bought.filled_quantity>0) AS n FROM live_order_journal WHERE trading_day=? AND side='BUY' AND state='REJECTED'"
  : "SELECT COUNT(*) AS n FROM live_order_journal WHERE trading_day=? AND side='BUY'"
 const [buy,active,held,principal]=await Promise.all([
  db.prepare(daily).bind(...(manual?[day,day]:[day])).first(),
  db.prepare("SELECT COUNT(*) AS n FROM live_order_journal WHERE state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','CANCEL_REQUESTED')").first(),
  db.prepare("SELECT COUNT(DISTINCT code) AS n FROM live_order_journal WHERE "+openBuySql).first(),
  db.prepare("SELECT COALESCE(SUM(reserved_won),0) AS n FROM live_order_journal WHERE "+openBuySql).first()
 ])
 const values=[buy?.n,active?.n,held?.n,principal?.n].map(value=>{
  if(value===null||value===undefined||value==='')return NaN
  const number=Number(value)
  return Number.isSafeInteger(number)&&number>=0?number:NaN
 })
 if(values.some(v=>!Number.isSafeInteger(v)))throw Error('D1 원장 위험금액 조회 실패')
 return {dailyBuys:values[0],active:values[1],symbols:values[2],principal:values[3]}
}
