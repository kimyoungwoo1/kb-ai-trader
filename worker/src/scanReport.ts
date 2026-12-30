import {DIP_ENTRY,previousCloseOf,type SignalInput,type TradeSignal} from '../../src/tradeSignals'
import type {ScanHealth,ScanReport,ScanReportStock} from '../../src/liveHealth'
import type {Pending} from './liveCandidates'
import {LIVE_BUY_LIMIT_WON,liveBuyRequiredCash,tickAtOrAbove,tickAtOrBelow} from '../../src/livePilotLimits'

/**
 * Explains the latest market scan on the live screen. Display only: nothing here
 * decides a trade. tradeSignals.ts stays the single source of the buy decision,
 * and a test checks that missedChecks agrees with it.
 */
const numeric=(value:unknown):number|null=>{
 if(value===null||value===undefined||String(value).trim()==='')return null
 const result=Number(String(value).replace(/,/g,'').trim())
 return Number.isFinite(result)?result:null
}
const signed=(value:number)=>(value>0?'+':'')+value.toFixed(1)+'%'

/** Null when the quote is incomplete; otherwise every unmet buy condition with its measured value. */
export function missedChecks(stock:SignalInput):string[]|null{
 const [price,volume,open,high,low,average,value]=[stock.price,stock.volume,stock.openPrice,
  stock.highPrice,stock.lowPrice,stock.averagePrice,stock.tradeValue].map(numeric)
 const previousClose=previousCloseOf(stock)
 if(stock.quoteError||price===null||price<=0||previousClose===null||volume===null||open===null||open<=0||high===null||low===null||
  high<low||high<price||low>price||average===null||average<=0||value===null||value<=0)return null
 const missed:string[]=[],rate=(price/previousClose-1)*100
 if(rate<=DIP_ENTRY.minRatePct)missed.push('전일 대비 '+signed(rate)+' (-3%보다 덜 빠져야 함)')
 else if(rate>=DIP_ENTRY.maxRatePct)missed.push('전일 대비 '+signed(rate)+' (+1% 미만 필요)')
 if(low>previousClose*DIP_ENTRY.lowRatio)missed.push('오늘 저가 전일 대비 '+signed((low/previousClose-1)*100)+' (-1.5% 이하로 눌린 적 필요)')
 if(price<average*DIP_ENTRY.averageRatio)missed.push('평균 체결가 대비 '+signed((price/average-1)*100)+' (+0.2% 이상 필요)')
 if(value<3_000_000_000)missed.push('거래대금 '+Math.floor(value/100_000_000)+'억원 (30억원 이상 필요)')
 if(volume<20_000)missed.push('거래량 '+volume.toLocaleString('ko-KR')+'주 (2만주 이상 필요)')
 return missed
}

/** How far the price is from the buy band when nothing else is missing, with the average traded
 * price as it was at the scan. A missing dip or thin trading has no single distance: undefined. */
export function buyMove(stock:SignalInput):ScanReportStock['move']{
 const missed=missedChecks(stock),price=numeric(stock.price),average=numeric(stock.averagePrice)
 const previousClose=previousCloseOf(stock)
 if(!missed?.length||price===null||average===null||previousClose===null)return undefined
 const low=tickAtOrAbove(Math.max(average*DIP_ENTRY.averageRatio,Math.floor(previousClose*(1+DIP_ENTRY.minRatePct/100))+1))
 const high=tickAtOrBelow(Math.ceil(previousClose*(1+DIP_ENTRY.maxRatePct/100))-1)
 const target=price<low?low:high
 if(low>high||target===price||liveBuyRequiredCash(target)>LIVE_BUY_LIMIT_WON)return undefined
 // The same check that explains the misses decides whether this price alone would be enough.
 const moved={...stock,price:target,changeRate:(target/previousClose-1)*100,previousClose,
  highPrice:Math.max(numeric(stock.highPrice)!,target),lowPrice:Math.min(numeric(stock.lowPrice)!,target)}
 if(numeric(stock.lowPrice)!>previousClose*DIP_ENTRY.lowRatio||missedChecks(moved)?.length!==0)return undefined
 return {price:target,pct:(target/price-1)*100}
}

function buildReport(quotes:SignalInput[],signals:TradeSignal[],candidates:Pending[],checkedAt:string,held:string|null):ScanReport{
 const status=new Map(signals.map(signal=>[signal.code,signal.status]))
 const bands=new Map(candidates.map(item=>[item.code,item]))
 const rank={candidate:0,blocked:1,missed:2,no_data:3}
 const stocks=quotes.map((quote):ScanReportStock=>{
  const base={code:quote.code,name:String(quote.name).slice(0,40),price:numeric(quote.price),trigger:bands.get(quote.code)?.trigger??null,ceiling:bands.get(quote.code)?.ceiling??null}
  if(base.trigger!==null)return {...base,outcome:'candidate',reasons:[]}
  const missed=missedChecks(quote)
  if(!missed)return {...base,outcome:'no_data',reasons:['시세 일부 누락']}
  if(missed.length){
   const move=buyMove(quote)
   return {...base,outcome:'missed',reasons:missed,...(move?{move}:{})}
  }
  return {...base,outcome:'blocked',reasons:[held??(status.get(quote.code)==='위험 주의'?'뉴스·공시에서 위험 단어 발견':'매수 한도 또는 후보 수 초과')]}
 })
 return {checkedAt,held,stocks:stocks.sort((a,b)=>rank[a.outcome]-rank[b.outcome]||a.reasons.length-b.reasons.length)}
}

/** A display problem must never cost a scan its candidates. */
export function buildScanReport(...args:Parameters<typeof buildReport>):ScanReport|undefined{
 try{return buildReport(...args)}catch{return undefined}
}

/** Ends the message of a run that skipped the scan because no buy could go out. */
export const SCAN_RESTING=' · 매수 후보 검사 쉼'
export type ScanRun={slot:number;result:string;message:string;finished_at:string}
const SCAN_ROUND_MINUTES=5
function problemCause(message:string):string{
 if(/공시 검증/.test(message))return '공시 확인'
 if(/뉴스 검증/.test(message))return '뉴스 확인'
 if(!/정밀검사|KB /.test(message))return '기타'
 if(/토큰|KB 인증 서버/.test(message))return 'KB 토큰 발급'
 if(/타임아웃|시간초과|시간 초과/.test(message))return 'KB 시세 응답 지연'
 const http=/HTTP \d{3}/.exec(message)
 if(http)return 'KB 시세 '+http[0]
 if(/검사한도|시간 한도|미조회/.test(message))return 'KB 시세 검사 시간 부족'
 if(/호출제한/.test(message))return 'KB 호출 제한'
 if(/인증/.test(message))return 'KB 인증'
 if(/연결/.test(message))return 'KB 시세 연결 오류'
 return 'KB 시세 응답 오류'
}
/** One recorded run holds the exit check and the scan. A failed exit check is stored as an
 * error whatever the scan did, so the scan's own result is read back from its message. */
function splitRun(run:ScanRun):{exit:'ok'|'failed'|null;result:string;message:string}{
 const ok=/^보유 \d+종목 매도 감시 정상 · /.exec(run.message)
 if(ok)return {exit:'ok',result:run.result,message:run.message.slice(ok[0].length)}
 const failed=/^보유 종목 매도 감시 실패 \d+건(?: \([^)]*\))? · /.exec(run.message)
 if(!failed)return {exit:null,result:run.result,message:run.message}
 const message=run.message.slice(failed[0].length)
 return {exit:'failed',message,result:/^시장 정밀검사 \d+종목/.test(message)?'scanned':
  message.endsWith(SCAN_RESTING)||/검사 대기|재조회 대기|1분 구간|진행 중|처리 중|경합|시장 후보 없음/.test(message)?'idle':
  /^정밀검사 |신규 매수 보류/.test(message)?'scan_partial':'error'}
}
/** An unfinished scan is retried within its five-minute round, so rounds say more than attempts. */
export function summarizeRuns(runs:ScanRun[]):Omit<ScanHealth,'report'|'buyBlock'>{
 const rounds=new Set<number>(),completed=new Set<number>(),causes=new Map<string,number>()
 let lastCompleteAt:string|null=null,restedAt:string|null=null,problem:ScanHealth['problem']=null,exit:ScanHealth['exit']=null
 for(const run of runs){
  const {exit:exitResult,result,message}=splitRun(run)
  if(exitResult==='ok')exit={misses:0,at:run.finished_at,detail:null}
  if(exitResult==='failed'){
   causes.set('보유 종목 시세 확인',(causes.get('보유 종목 시세 확인')??0)+1)
   exit={misses:(exit?.misses??0)+1,at:run.finished_at,detail:/실패 \d+건 \(([^)]*)\)/.exec(run.message)?.[1]??null}
  }
  if(message.endsWith(SCAN_RESTING))restedAt=run.finished_at
  const round=Math.floor(run.slot/SCAN_ROUND_MINUTES)
  if(result==='scanned'){rounds.add(round);completed.add(round);lastCompleteAt=run.finished_at}
  else if(result==='scan_partial'||result==='error'){
   rounds.add(round)
   const cause=problemCause(message)
   causes.set(cause,(causes.get(cause)??0)+1)
   problem={message,at:run.finished_at}
  }
 }
 return {lastRunAt:runs.map(run=>run.finished_at).sort().at(-1)??null,lastCompleteAt,restedAt,rounds:rounds.size,completed:completed.size,problem,exit,
  causes:[...causes].map(([label,count])=>({label,count})).sort((a,b)=>b.count-a.count)}
}
