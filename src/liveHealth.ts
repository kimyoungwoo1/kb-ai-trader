import {kstTradingDay,krxOpenMinute} from './marketSession'
export type ScanReportStock={code:string;name:string;price:number|null;outcome:'candidate'|'missed'|'blocked'|'no_data';trigger:number|null;ceiling?:number|null;reasons:string[]
 /** Set when price is the only unmet condition: the nearest price that meets it, and the change needed in %. */
 move?:{price:number;pct:number}}
/** held: why this scan could not lead to a buy even for a stock that met every condition. */
export type ScanReport={checkedAt:string;held:string|null;stocks:ScanReportStock[]}

export type ScanHealth={
 lastRunAt:string|null;lastCompleteAt:string|null;rounds:number;completed:number
 causes:{label:string;count:number}[];problem:{message:string;at:string}|null;report:ScanReport|null;buyBlock:string|null
 /** Latest stop-loss check. misses: how many checks in a row could not read a price. Null without holdings. */
 exit?:{misses:number;at:string;detail:string|null}|null
 /** Latest run that skipped the scan because no buy could go out. */
 restedAt?:string|null
}
export type TokenLog={issuedAt:string|null;failures:number;failedAt:string|null;reason:string|null}
export type CurrentCheck={label:string;tone:'good'|'warn'|'info';state:string;detail:string;at:string|null}
export type Verdict={tone:'good'|'info'|'warn'|'muted';title:string;detail:string}

// The server records a run every minute and starts a scan every five.
const RUN_STALE_MS=5*60_000
const SCAN_STALE_MS=12*60_000
const ago=(ms:number)=>ms<60_000?'방금':Math.floor(ms/60_000)+'분 전'

/** The latest scan was skipped on purpose, so an older failure or a missing scan is no problem. */
const rested=({restedAt,lastCompleteAt,problem}:ScanHealth)=>!!restedAt&&restedAt>(lastCompleteAt??'')&&restedAt>(problem?.at??'')

/** One plain answer to "is automatic trading really running?". Never used for trading. */
export function scanVerdict(health:ScanHealth|null|undefined,enabled:boolean,armed:boolean,now=new Date()):Verdict{
 if(!armed)return {tone:'muted',title:'꺼져 있음',detail:'실주문이 잠겨 있어 매수 후보를 검사하지 않습니다.'}
 if(!enabled)return {tone:'muted',title:'장 시작 대기 중',detail:'정규장(휴장일을 뺀 평일 09:00~15:30)에만 매수 후보를 검사합니다.'}
 if(!health)return {tone:'warn',title:'작동 여부 확인 불가',detail:'서버 검사 기록을 읽지 못했습니다.'}
 const age=(at:string|null)=>at?Math.max(0,now.getTime()-Date.parse(at)):Infinity
 const today=kstTradingDay(now),sinceOpen=now.getTime()-Date.parse(today+'T00:00:00+09:00')-krxOpenMinute(today)*60_000
 if(Math.min(age(health.lastRunAt),sinceOpen)>RUN_STALE_MS)
  return {tone:'warn',title:'서버 감시가 멈춘 것 같습니다',
   detail:health.lastRunAt?'마지막 기록이 '+ago(age(health.lastRunAt))+'입니다. 원래는 1분마다 기록됩니다.':'오늘 서버 기록이 없습니다. 원래는 1분마다 기록됩니다.'}
 if(health.exit?.misses)return health.exit.misses===1
  ?{tone:'info',title:'작동 중 · 보유 종목 가격을 다시 확인하는 중',detail:'방금 가격을 읽지 못했습니다. 1분 뒤 다시 확인합니다.'}
  :{tone:'warn',title:'보유 종목 매도 감시 '+health.exit.misses+'번 연속 실패',detail:'지금은 자동 손절·익절을 판단하지 못합니다. M-able에서 직접 확인해 주세요.'}
 if(rested(health)){
  if(health.buyBlock)return {tone:'info',title:'정상 작동 중 · 새 매수는 멈춤',detail:health.buyBlock+' · 다시 살 수 있을 때까지 매수 후보 검사를 쉽니다.'}
  if(age(health.restedAt!)<=SCAN_STALE_MS)return {tone:'info',title:'작동 중 · 다음 검사 대기',detail:'매수 후보 검사는 5분마다 시작됩니다.'}
 }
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

/** What works right now, apart from failures earlier today that have already recovered. */
export function currentChecks(health:ScanHealth,token:TokenLog|null|undefined,now=new Date()):CurrentCheck[]{
 const {exit,problem,lastCompleteAt}=health
 const fresh=!!lastCompleteAt&&now.getTime()-Date.parse(lastCompleteAt)<=SCAN_STALE_MS
 // Any later KB read proves a usable token even when its issue was not logged.
 const worked=[token?.issuedAt,lastCompleteAt,exit&&!exit.misses?exit.at:null].filter((at):at is string=>!!at).sort().pop()??null
 const tokenFailed=!!token?.failedAt&&(!worked||token.failedAt>worked)
 return [
  tokenFailed?{label:'KB 토큰',tone:'warn',state:'발급 실패',detail:(token?.reason??'')+' · 매수와 자동 손절이 멈춥니다',at:token?.failedAt??null}
   :worked?{label:'KB 토큰',tone:'good',state:'정상',detail:token?.issuedAt?'KB에서 받은 시각':'KB 조회 성공으로 확인',at:token?.issuedAt??worked}
   :{label:'KB 토큰',tone:'info',state:'확인 전',detail:'오늘 KB 조회 기록 없음',at:null},
  !exit?{label:'보유 종목 매도 감시',tone:'info',state:'대상 없음',detail:'자동매매로 산 보유 종목이 없습니다',at:null}
   :exit.misses?{label:'보유 종목 매도 감시',tone:'warn',state:exit.misses+'번 연속 실패',detail:exit.detail??'가격 확인 실패 · 1분 뒤 다시 확인',at:exit.at}
   :{label:'보유 종목 매도 감시',tone:'good',state:'정상',detail:'1분마다 가격 확인',at:exit.at},
  rested(health)&&health.buyBlock?{label:'매수 후보 검사',tone:'info',state:'쉬는 중',detail:health.buyBlock,at:health.restedAt!}
   :fresh?{label:'매수 후보 검사',tone:'good',state:'정상',detail:'5분마다 검사',at:lastCompleteAt}
   :{label:'매수 후보 검사',tone:problem?'warn':'info',state:problem?'완료되지 않음':'첫 검사 대기',detail:problem?.message??'5분마다 검사',at:lastCompleteAt??problem?.at??null},
 ]
}
