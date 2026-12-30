import {publishNotification} from './notifications'
import {readLiveUniverse} from './liveUniverse'
import {readLiveScan} from './marketScan'

/**
 * Tells the owner about every real order from the moment KB answers it, before any fill.
 * Reads the order journal only and never changes it. The notification inbox keeps one entry
 * per order and stage, so repeated or overlapping server runs cannot send a notice twice.
 */
type Env=Parameters<typeof publishNotification>[0]
type Row={id:string;code:string;side:'BUY'|'SELL';quantity:number;limit_price:number;filled_quantity:number;
 state:string;broker_order_id:string|null;write_diagnostic:string|null;updated_at:string}

/** Older changes stay silent, so a deployment never announces past orders. */
const RECENT_MS=10*60_000
/** A send that is still unanswered after this long was interrupted. */
const STUCK_SENDING_MS=2*60_000

export function orderNotice(row:Row,name:string,now=new Date()):{stage:string;title:string;body:string}|null{
 const side=row.side==='BUY'?'매수':'매도'
 const label=name===row.code?row.code:name+' ('+row.code+')'
 const order=label+' '+row.quantity+'주 × '+Number(row.limit_price).toLocaleString('ko-KR')+'원'
 const number=row.broker_order_id?' · KB 주문번호 '+row.broker_order_id:''
 const make=(stage:string,result:string,detail:string)=>
  ({stage,title:side+' '+result+' · '+name,body:order+' · '+detail+number})
 const retry=row.side==='SELL'?' 매도 조건이 유지되면 새 가격으로 다시 주문합니다.':''
 let diagnostic:any=null
 try{diagnostic=JSON.parse(row.write_diagnostic||'null')}catch{/* Shown without the KB reason. */}
 switch(row.state){
  case 'ACCEPTED':return make('accepted','주문 접수','KB가 주문을 접수했습니다. 아직 체결 전입니다.')
  case 'PARTIAL':return make('partial-'+row.filled_quantity,'일부 체결',row.filled_quantity+'주 체결')
  case 'FILLED':return make('filled','체결 완료',row.filled_quantity+'주 모두 체결됐습니다.')
  case 'CANCELED':return make('canceled','주문 취소',row.filled_quantity>0?
   row.filled_quantity+'주 체결 후 나머지 취소':'체결 없이 취소됐습니다.'+retry)
  case 'REJECTED':{
   if(diagnostic?.outcome==='absence_verified')
    return make('rejected','주문 없음 확인','KB 주문내역에 이 주문이 없어 기록을 종결했습니다.'+retry)
   if(diagnostic?.post_started===false)
    return make('rejected','주문 미전송','전송 직전 확인에 실패해 KB로 보내지 않았습니다.'+retry)
   const reason=typeof diagnostic?.process_message==='string'&&diagnostic.process_message!=='미제공'?
    ' KB 안내: '+diagnostic.process_message.slice(0,120):''
   return make('rejected','주문 거부','KB가 주문을 받지 않았습니다.'+reason+(retry&&' 10분 이상 지난 뒤 다시 시도합니다.'))
  }
  case 'SENDING':if(!(now.getTime()-Date.parse(row.updated_at)>=STUCK_SENDING_MS))return null
  // An interrupted send is as uncertain as an unanswered one.
  // falls through
  case 'UNKNOWN':return make('unknown','주문 결과 미확인','접수 여부를 알 수 없습니다. M-able에서 주문내역을 확인해 주세요.')
  default:return null
 }
}

const COLUMNS='id,code,side,quantity,limit_price,filled_quantity,state,broker_order_id,write_diagnostic,updated_at'
export async function stockNames(db:any,now:Date):Promise<Map<string,string>>{
 const names=new Map<string,string>()
 try{
  for(const item of [...(await readLiveUniverse(db,now)??[]),...((await readLiveScan(db))?.candidates??[])])
   if(item.name)names.set(item.code,item.name)
 }catch{/* The stock code alone still identifies the order. */}
 return names
}

export async function announceLiveOrders(env:Env,now=new Date()):Promise<number>{
 const db=env.PAPER_DB
 if(!db)return 0
 const found=await db.prepare('SELECT '+COLUMNS+' FROM live_order_journal WHERE updated_at>=? ORDER BY updated_at LIMIT 10')
  .bind(new Date(now.getTime()-RECENT_MS).toISOString()).all()
 const rows:Row[]=found?.results??[]
 if(!rows.length)return 0
 const names=await stockNames(db,now)
 let sent=0
 for(const row of rows)try{
  const notice=orderNotice(row,names.get(row.code)??row.code,now)
  if(notice&&await publishNotification(env,{eventKey:'order:'+row.id+':'+notice.stage,kind:'trade',
   title:notice.title,body:notice.body}))sent++
 }catch{console.warn('Live order notice unavailable')}
 return sent
}

/** An order KB accepted but whose result stays unread has no stop loss yet, so the owner must know. */
const UNCONFIRMED_AFTER_MS=3*60_000
const UNCONFIRMED_REPEAT_MS=30*60_000
export async function announceUnconfirmedOrders(env:Env,reasons:Record<string,string>,now=new Date()):Promise<number>{
 const db=env.PAPER_DB
 const ids=Object.keys(reasons)
 if(!db||!ids.length)return 0
 const found=await db.prepare('SELECT '+COLUMNS+" FROM live_order_journal WHERE state NOT IN ('FILLED','CANCELED','REJECTED') AND created_at<=? ORDER BY created_at LIMIT 10")
  .bind(new Date(now.getTime()-UNCONFIRMED_AFTER_MS).toISOString()).all()
 const rows=((found?.results??[]) as Row[]).filter(row=>ids.includes(row.id))
 if(!rows.length)return 0
 const names=await stockNames(db,now)
 let sent=0
 for(const row of rows)try{
  const name=names.get(row.code)??row.code
  if(await publishNotification(env,{eventKey:'order:'+row.id+':unconfirmed-'+Math.floor(now.getTime()/UNCONFIRMED_REPEAT_MS),
   kind:'trade',title:(row.side==='BUY'?'매수':'매도')+' 체결 확인 지연 · '+name,
   body:'KB 체결 결과를 아직 확인하지 못했습니다.'+
    (row.side==='BUY'?' 확인될 때까지 자동 손절·익절이 작동하지 않습니다.':'')+
    ' M-able에서 직접 확인해 주세요. 이유: '+reasons[row.id]}))sent++
 }catch{console.warn('Live order delay notice unavailable')}
 return sent
}

const blockedSellReasons:Record<string,string>={
 account_not_verified:'KB 주문 가능 수량 조회 실패',real_holding_insufficient:'KB 주문 가능 수량 부족',
 sell_not_safe:'매수 기록과 맞지 않음',no_trial_shares:'앱이 산 수량 없음',duplicate_or_blocked:'진행 중인 같은 종목 주문 있음',
 sell_refused_wait:'KB가 직전 매도 주문을 거부해 잠시 기다리는 중',
}
/** A stop loss or take profit that is due but was not sent. */
export async function announceBlockedSells(env:Env,blocked:Array<{code:string;decision:string}>,now=new Date()):Promise<number>{
 if(!env.PAPER_DB||!blocked.length)return 0
 const names=await stockNames(env.PAPER_DB,now)
 let sent=0
 for(const {code,decision} of blocked)try{
  const name=names.get(code)??code
  if(await publishNotification(env,{eventKey:'sell-blocked:'+code+':'+Math.floor(now.getTime()/UNCONFIRMED_REPEAT_MS),kind:'trade',
   title:'자동 매도 미전송 · '+name,
   body:'매도 조건이 됐지만 주문을 보내지 못했습니다. 자동으로 다시 시도합니다. M-able에서 직접 확인해 주세요. 이유: '+
    (blockedSellReasons[decision]??'주문 직전 확인 실패')}))sent++
 }catch{console.warn('Live blocked sell notice unavailable')}
 return sent
}
