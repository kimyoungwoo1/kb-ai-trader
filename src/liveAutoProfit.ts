import {findAccountHolding,type AccountHolding} from './liveAccountView'
import {LIVE_STOP_LOSS_RATIO,LIVE_TAKE_PROFIT_RATIO,tickAtOrAbove,tickAtOrBelow} from './livePilotLimits'

/** One automatic order with at least one filled share. Manual buys are never included. */
export type AutoFill={code:string;name?:string|null;side:'BUY'|'SELL';filled_quantity:number;limit_price:number;trading_day:string}
export type AutoProfitRow={
 code:string;name:string|null;status:'held'|'sold';quantity:number;
 /** Per share. `exit` is the current price while held and the sale price once sold. */
 entry:number;exit:number|null;profit:number|null;ratePct:number|null;pricedAt?:string;soldDay?:string
 /** Only while held, with a known price and one buy order to measure from. */
 target?:SaleTarget
}
/** The first orderable prices that trigger an automatic sale, and the change each still needs in %. */
export type SaleTarget={profitPrice:number;profitPct:number;lossPrice:number;lossPct:number}
export type AutoProfit={
 rows:AutoProfitRow[];bought:number;realized:number;unrealized:number;total:number;
 /** Return on the cost of the rows that could be valued; null when none could. */
 ratePct:number|null;soldCount:number;heldCount:number;unpriced:number
}
/** `basis` is the buy order price, which the engine measures from; KB's average price can be lower. */
export function saleTarget(basis:number,price:number):SaleTarget{
 const profitPrice=tickAtOrAbove(basis*LIVE_TAKE_PROFIT_RATIO),lossPrice=tickAtOrBelow(basis*LIVE_STOP_LOSS_RATIO)
 return {profitPrice,profitPct:(profitPrice/price-1)*100,lossPrice,lossPct:(lossPrice/price-1)*100}
}
const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0

/** Profit of the shares the engine itself bought, before fees and tax. The journal keeps the
 * limit price, not the fill price: a buy never fills above it and a sale never below it, so
 * the ledger part can only understate the gross profit. */
export function autoProfit(fills:AutoFill[],holdings:AccountHolding[]):AutoProfit{
 const byCode=new Map<string,{name:string|null;buys:number;buyQ:number;buyWon:number;sellQ:number;sellWon:number;soldDay?:string}>()
 for(const fill of fills){
  const quantity=Number(fill.filled_quantity),price=Number(fill.limit_price)
  if(!positive(quantity)||!positive(price))continue
  const item=byCode.get(fill.code)??{name:null,buys:0,buyQ:0,buyWon:0,sellQ:0,sellWon:0}
  item.name=item.name||fill.name||null
  if(fill.side==='BUY'){item.buys++;item.buyQ+=quantity;item.buyWon+=quantity*price}
  else{item.sellQ+=quantity;item.sellWon+=quantity*price;item.soldDay=fill.trading_day}
  byCode.set(fill.code,item)
 }
 const held:AutoProfitRow[]=[],sold:AutoProfitRow[]=[]
 let bought=0,valued=0,realized=0,unrealized=0,unpriced=0
 for(const [code,item] of byCode){
  if(!item.buyQ||item.sellQ>item.buyQ)continue
  const holding=findAccountHolding(holdings,code)
  const name=item.name||(holding?.name&&holding.name!=='종목명 없음'?holding.name:null)
  const ledgerEntry=item.buyWon/item.buyQ
  bought+=item.buyWon
  if(item.sellQ){
   const exit=item.sellWon/item.sellQ,profit=Math.round((exit-ledgerEntry)*item.sellQ)
   realized+=profit;valued+=ledgerEntry*item.sellQ
   sold.push({code,name,status:'sold',quantity:item.sellQ,entry:ledgerEntry,exit,profit,
    ratePct:(exit/ledgerEntry-1)*100,soldDay:item.soldDay})
  }
  const quantity=item.buyQ-item.sellQ
  if(!quantity)continue
  // KB's average price is the real fill price, but only while every held share is the engine's.
  const entry=holding?.quantity===quantity&&positive(holding.averagePrice)?holding.averagePrice:ledgerEntry
  const exit=holding&&holding.quantity>=quantity&&positive(holding.currentPrice)?holding.currentPrice:null
  if(exit===null){
   unpriced++
   held.push({code,name,status:'held',quantity,entry,exit,profit:null,ratePct:null})
   continue
  }
  const profit=Math.round((exit-entry)*quantity)
  unrealized+=profit;valued+=entry*quantity
  held.push({code,name,status:'held',quantity,entry,exit,profit,ratePct:(exit/entry-1)*100,pricedAt:holding?.pricedAt,
   ...(item.buys===1?{target:saleTarget(ledgerEntry,exit)}:{})})
 }
 sold.sort((a,b)=>(b.soldDay??'').localeCompare(a.soldDay??''))
 const total=realized+unrealized
 return {rows:[...held,...sold],bought,realized,unrealized,total,ratePct:valued?total/valued*100:null,
  soldCount:sold.length,heldCount:held.length,unpriced}
}
