export type ScanReportStock={code:string;name:string;price:number|null;outcome:'candidate'|'missed'|'blocked'|'no_data';trigger:number|null;ceiling?:number|null;reasons:string[]}
/** held: why this scan could not lead to a buy even for a stock that met every condition. */
export type ScanReport={checkedAt:string;held:string|null;stocks:ScanReportStock[]}

export type ScanHealth={
 lastRunAt:string|null;lastCompleteAt:string|null;rounds:number;completed:number
 causes:{label:string;count:number}[];problem:{message:string;at:string}|null;report:ScanReport|null;buyBlock:string|null
}
export type Verdict={tone:'good'|'info'|'warn'|'muted';title:string;detail:string}

// The server records a run every minute and starts a scan every five.
const RUN_STALE_MS=5*60_000
const SCAN_STALE_MS=12*60_000
const ago=(ms:number)=>ms<60_000?'방금':Math.floor(ms/60_000)+'분 전'

/** One plain answer to "is automatic trading really running?". Never used for trading. */
export function scanVerdict(health:ScanHealth|null|undefined,enabled:boolean,armed:boolean,now=new Date()):Verdict{
 if(!armed)return {tone:'muted',title:'꺼져 있음',detail:'실주문이 잠겨 있어 매수 후보를 검사하지 않습니다.'}
 if(!enabled)return {tone:'muted',title:'장 시작 대기 중',detail:'정규장(평일 09:00~15:30)에만 매수 후보를 검사합니다.'}
 if(!health)return {tone:'warn',title:'작동 여부 확인 불가',detail:'서버 검사 기록을 읽지 못했습니다.'}
 const age=(at:string|null)=>at?Math.max(0,now.getTime()-Date.parse(at)):Infinity
 const sinceOpen=now.getTime()-Date.parse(new Date(now.getTime()+9*3600_000).toISOString().slice(0,10)+'T09:00:00+09:00')
 if(Math.min(age(health.lastRunAt),sinceOpen)>RUN_STALE_MS)
  return {tone:'warn',title:'서버 감시가 멈춘 것 같습니다',
   detail:health.lastRunAt?'마지막 기록이 '+ago(age(health.lastRunAt))+'입니다. 원래는 1분마다 기록됩니다.':'오늘 서버 기록이 없습니다. 원래는 1분마다 기록됩니다.'}
 const report=health.report,problem=health.problem
 // A newer hold or failure means the latest attempt cannot lead to a buy.
 if(problem&&(!health.lastCompleteAt||problem.at>health.lastCompleteAt)){
  // Stocks without a quote are asked again a minute later; the others are already judged.
  if(/정밀검사 \d+\/\d+종목 완료 · 매수 후보/.test(problem.message))return health.buyBlock
   ?{tone:'info',title:'정상 작동 중 · 새 매수는 멈춤',detail:health.buyBlock+' · '+problem.message}
   :{tone:'good',title:'정상 작동 중 · 일부 종목은 다시 확인 중',detail:problem.message}
  return {tone:'warn',title:'작동 중 · 최근 검사로는 매수 보류',detail:problem.message}
 }
 if(!health.lastCompleteAt)return sinceOpen>SCAN_STALE_MS
  ?{tone:'warn',title:'작동 중 · 아직 완료된 검사 없음',detail:'켠 직후라면 5분 안에 첫 검사가 시작됩니다.'}
  :{tone:'info',title:'작동 중 · 첫 검사 대기',detail:'매수 후보 검사는 5분마다 시작됩니다.'}
 if(age(health.lastCompleteAt)>SCAN_STALE_MS)
  return {tone:'warn',title:'작동 중 · 검사가 늦어지고 있음',detail:'마지막으로 완료된 검사가 '+ago(age(health.lastCompleteAt))+'입니다. 원래는 5분마다 검사합니다.'}
 if(report?.held)return {tone:'warn',title:'작동 중 · 최근 검사로는 매수 보류',detail:report.held}
 const done=ago(age(health.lastCompleteAt))+(report?' '+report.stocks.length+'종목':'')+' 검사 완료'
 if(health.buyBlock)return {tone:'info',title:'정상 작동 중 · 새 매수는 멈춤',detail:health.buyBlock+' · '+done}
 if(!report)return {tone:'good',title:'정상 작동 중',detail:done+' · 종목별 결과는 다음 검사부터 표시'}
 const met=report.stocks.filter(stock=>stock.outcome==='candidate').length
 return {tone:'good',title:'정상 작동 중',detail:done+' · '+(met?'조건 충족 '+met+'종목, 주문 직전 가격 확인':'조건에 맞는 종목이 없어 매수하지 않음')}
}
