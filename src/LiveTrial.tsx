import {LIVE_BUY_CONFIRMATION,LIVE_BUY_LIMIT_LABEL,LIVE_BUY_LIMIT_WON,LIVE_MAX_POSITIONS,LIVE_DAILY_BUYS,LIVE_MAX_DAILY_RANGE_PCT} from './livePilotLimits'
import {kstTradingDay} from './marketSession'
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, Lock, RefreshCw, ShieldCheck, Clock } from 'lucide-react'
import {scanVerdict,currentChecks,type ScanHealth} from './liveHealth'
import LiveOrderLookup from './LiveOrderLookup'
import LiveAccountHoldings from './LiveAccountHoldings'
import LiveReadiness from './LiveReadiness'
import LiveAutoProfit from './LiveAutoProfit'
import type {AutoFill} from './liveAutoProfit'
import {isPositionClosed,domesticCode,reservedPilotAmount,type AccountHolding,type AccountValuation} from './liveAccountView'
export type LiveOrder={id:string;code:string;side:'BUY'|'SELL';trading_day:string;quantity:number;limit_price:number;reserved_won:number;filled_quantity:number;state:string;broker_order_id:string|null;cancel_status?:string|null;cancel_order_no?:string|null;updated_at:string;retry_exempt?:number;write_diagnostic?:string|null}
type LiveProgress={
 scan:{checkedAt:string;candidates:number}|null;universe?:{date:string|null;count:number;total:number;ready:boolean;building:boolean;error:string|null}|null;health?:ScanHealth|null;token?:{issuedAt:string|null;failures:number;failedAt:string|null;reason:string|null}|null;tick:{result:string;message:string;finished_at:string;scanned:number}|null;
 decisions:{event_id:string;code:string;side:string;decision:string;checked_at:string}[]
}
type TrialStatus={enabled:boolean;armed?:boolean;hardEnabled?:boolean;mode:string;message:string;limits:{budget:number;maxDailyBuys:number;maxSymbols:number;orderType:string};orders?:LiveOrder[];candidates?:{code:string;name?:string|null}[];progress?:LiveProgress|null;autoFills?:AutoFill[]|null}
type AutoDiagnostic={decision:string;rangeSource?:'ok'|'unavailable';checkedAt:string;sample?:{name:string;code:string;price:number;scanAt?:string}}
const API='/api/live/trial'
const decisionLabels:Record<string,string>={
 accepted_not_filled:'KB 주문 접수 · 체결 확인 대기', rejected:'KB 주문 거부',
 order_auth_not_sent:'KB 인증 실패 · 실제 주문 미전송 (자동매매 재시도 없음)',
 unknown_order_result:'주문 접수 여부 미확정 · 원장 확인 필요',
 budget_exceeded:`1주와 현금 여유분이 ${LIVE_BUY_LIMIT_LABEL} 한도를 초과해 매수 보류`,
 insufficient_cash:'주문 미전송 · KB 주문가능금액 부족',
 history_unavailable:'KB 주문·체결 조회 미확인 · 신규 매수 보류',
 buying_power_unverified:'주문 미전송 · KB 주문가능금액 확인 실패',
 buy_holdings_unverified:'주문 미전송 · KB 보유수량 교차 확인 실패',
 buy_account_checks_failed:'주문 미전송 · KB 주문가능금액과 보유수량 모두 확인 실패',
 account_not_verified:'주문 미전송 · KB 계좌 또는 주문가능금액 조회 실패',
 already_held_in_real_account:'실계좌에 이미 보유한 종목',
 symbol_already_traded:'자동매매로 이미 매도 주문한 종목 · 재매수 제외',
 range_too_wide:`최근 20일 하루 평균 변동폭이 ${LIVE_MAX_DAILY_RANGE_PCT}% 이상 · 매수 제외`,
 range_unverified:'주문 미전송 · 최근 20일 변동폭 확인 실패',
 price_suspect:'주문 안 함 · KB가 보낸 가격이 실제 시세와 맞지 않아 무시',
 journal_unavailable:'서버 주문 원장 확인 실패', risk_blocked:'주문 한도 또는 위험 조건 미충족',
 duplicate_or_blocked:'중복 주문 또는 원장 제한으로 보류', not_claimed:'서버 주문 전송권 미확보',
 disarmed_after_claim:'전송 직전 잠금 또는 정규장 종료', stale_signal:'신호 유효시간 초과',
 invalid_signal:'신호 데이터 검증 실패', no_trial_shares:'시험매매로 보유한 수량 없음',
 sell_not_safe:'시험 매도 조건 미충족', real_holding_insufficient:'실계좌 매도 가능 수량 부족',
 execution_error:'주문 처리 상태 확인 필요 · 원장 확인',
}
type Tone='good'|'info'|'warn'|'muted'
// Ordinary skips stay quiet; anything not listed here is shown as needing a look.
const quietDecisions=new Set(['budget_exceeded','already_held_in_real_account','symbol_already_traded','range_too_wide',
 'risk_blocked','duplicate_or_blocked','not_claimed','disarmed_after_claim','stale_signal','no_trial_shares','sell_not_safe'])
const decisionTone=(decision:string):Tone=>decision==='accepted_not_filled'?'info':quietDecisions.has(decision)?'muted':'warn'
function orderTone(order:LiveOrder):Tone{
 if(isPositionClosed(order))return 'muted'
 if(order.cancel_status==='UNKNOWN')return 'warn'
 if(order.state==='FILLED')return 'good'
 if(order.state==='PARTIAL'||order.state==='ACCEPTED')return 'info'
 if(order.state==='CANCEL_REQUESTED')return order.cancel_status==='ACKNOWLEDGED'?'info':'warn'
 if(order.state==='CANCELED')return order.filled_quantity===0?'muted':order.side==='BUY'?'good':'warn'
 return order.state==='REJECTED'?'muted':'warn'
}
const shortTime=(value:string)=>{
 const date=new Date(value)
 if(!Number.isFinite(date.getTime()))return '시각 확인 불가'
 const today=kstTradingDay(date)===kstTradingDay()
 return date.toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hourCycle:'h23',hour:'2-digit',minute:'2-digit',
  ...(today?{}:{month:'numeric',day:'numeric'})})
}
const won=(value:number)=>value.toLocaleString('ko-KR')+'원'
function StockName({code,name}:{code:string;name?:string}){
 return <span className="live-stock"><strong>{name||code}</strong>{name&&<small>{code}</small>}</span>
}
const SideTag=({side}:{side:string})=><span className={'live-side '+(side==='BUY'?'is-buy':'is-sell')}>{side==='BUY'?'매수':'매도'}</span>
export function orderStatusLabel(order:LiveOrder):string{
 if(isPositionClosed(order))return '매도 확인 · 종결'
 if(order.state==='CANCELED')return order.filled_quantity>0?
   order.side==='BUY'?
    '미체결분 취소 완료 · '+order.filled_quantity+'주 매수 체결 보유':
    '미체결분 취소 완료 · '+order.filled_quantity+'주 매도 체결 · 잔여 보유분 확인 필요':
   '미체결분 취소 완료'
 if(order.state==='CANCEL_REQUESTED'){
   if(order.cancel_status==='ACKNOWLEDGED')return '취소 요청 접수 · 증권사 최종 취소 확인 대기'
   if(order.cancel_status==='UNKNOWN')return '취소 응답 불명 · 재전송 금지 · 수동 확인 필요'
   if(order.cancel_status==='REJECTED')return '취소 요청 거부 · 원주문 확인 필요'
   return '취소 요청 처리 여부 불명 · 재전송 금지'
 }
 if(order.state==='FILLED')return '체결 완료'
 if(order.state==='PARTIAL')return '부분체결 · 잔여 주문 진행'
 if(order.state==='ACCEPTED')return '주문 접수 · 체결 확인 중'
 if(order.state==='SENDING'||order.state==='UNKNOWN')return '주문 응답 불명 · 중복 주문 차단'
 if(order.state==='REJECTED')return order.retry_exempt===1?'주문 종료 · 수동 재시험 예외 확인':'주문 종료 · 체결 없음'
 return order.state
}
type StoredOrderProof={outcome?:string;stage?:string;post_started?:boolean;order_number_absent?:boolean;process_flag?:string;result_code?:string;process_code?:string;process_message?:string;http_status?:number;duration_ms?:number;request_id?:string;journal_saved?:boolean}
function storedOrderProof(order:LiveOrder):StoredOrderProof|null{
 try{const d=JSON.parse(order.write_diagnostic||'null');return d&&typeof d==='object'?d:null}catch{return null}
}
function canReviewRejection(order:LiveOrder){
 const d=storedOrderProof(order)
 return order.state==='REJECTED'&&order.side==='BUY'&&order.retry_exempt===0&&!order.broker_order_id&&order.filled_quantity===0&&
  d?.outcome==='broker_rejected'&&d.stage==='response'&&d.post_started===true&&d.order_number_absent===true&&d.process_flag==='E'&&d.journal_saved===true
}
export function LiveOrderEvidence({order}:{order:LiveOrder}){
 const d=storedOrderProof(order)
 if(!d)return null
 const labels:Record<string,string>={token_unavailable:'인증 실패',gate_closed:'전송 전 잠금',awaiting_post_fence:'전송 허가 기록 전 · 처리 중',post_fence_committed:'전송 허가 기록 완료 · 접수 여부 미확정',unsent_recovered:'미전송 원장 복구',timeout:'응답 시간 초과',transport_error:'통신 오류',non_json:'응답 형식 오류',unverified_ack:'접수 응답 미확인',broker_rejected:'KB 거부',accepted:'KB 접수'}
 return <p className="notification-hint">{[
  labels[d.outcome||'']||'전송 진단',
  d.outcome==='post_fence_committed'?'POST 실행 여부 미확정':d.outcome==='awaiting_post_fence'?'미전송 확정 전 대기':d.post_started===false?'실제 주문 POST 미전송':d.post_started===true?'주문 POST 시도':'',
  typeof d.http_status==='number'?'HTTP '+d.http_status:'',
  [d.result_code,d.process_code,d.process_flag].filter(Boolean).join('/'),
  d.process_message?'KB 안내: '+d.process_message:d.process_code==='L545'?'NXT에서 거래할 수 없는 종목이라 KB가 거절':'',
  d.outcome==='unverified_ack'?(d.order_number_absent===true?'응답에 주문번호 없음':d.order_number_absent===false?'응답에 주문번호 값 있음':''):'',
  typeof d.duration_ms==='number'?d.duration_ms+'ms':'',
  d.request_id?'진단 ID '+d.request_id:'',
  order.retry_exempt===1?'수동 재시험 예외 확인 · 접수 및 시도 한도 재검사 필요':'',
 ].filter(Boolean).join(' · ')}</p>
}
// Shared by the automatic and manual order ledgers. This only reads KB history
// and reconciles a verified D1 record; it does not send a broker order.
export function LiveOrderRecovery({order,token,locked,onRefresh}:{order:LiveOrder;token:string;locked:boolean;onRefresh:()=>void|Promise<void>}){
 const [open,setOpen]=useState(false)
 const [original,setOriginal]=useState(order.broker_order_id??'')
 const [cancel,setCancel]=useState('')
 const [confirmed,setConfirmed]=useState(false)
 const [pending,setPending]=useState(false)
 const [feedback,setFeedback]=useState('')
 const [absenceOpen,setAbsenceOpen]=useState(false)
 const [absenceConfirmed,setAbsenceConfirmed]=useState(false)
 const today=kstTradingDay()
 const proof=storedOrderProof(order)
 const missing=(order.state==='UNKNOWN'||(order.state==='SENDING'&&(order.trading_day<today||proof?.outcome==='post_fence_committed')))&&!order.broker_order_id&&
  order.filled_quantity===0&&order.trading_day<=today
 const rejected=canReviewRejection(order)
 const declined=order.state==='UNKNOWN'&&proof?.outcome==='unverified_ack'&&proof.process_flag==='B'&&(proof.order_number_absent===true||proof.process_code==='L545')
 const unsent=order.side==='BUY'&&!order.broker_order_id&&order.filled_quantity===0&&
  (order.state==='RESERVED'||(order.state==='SENDING'&&proof?.outcome==='awaiting_post_fence'&&proof.post_started===false))
 const absence=(missing&&order.state==='UNKNOWN'&&order.side==='BUY')||rejected||unsent
 const known=(order.state==='ACCEPTED'||order.state==='PARTIAL')&&!!order.broker_order_id&&!order.cancel_status
 if(!missing&&!known&&!absence&&!pending&&!feedback)return null
 const ready=locked&&confirmed&&/^\d{1,15}$/.test(original.trim())&&
  (!cancel.trim()||(/^\d{1,15}$/.test(cancel.trim())&&cancel.trim()!==original.trim()))&&(!known||!!cancel.trim())
 const compareAbsence=async()=>{
  if(!absence||!locked||!absenceConfirmed||pending)return
  setPending(true);setFeedback('')
  try{
   const response=await fetch(API,{method:'POST',cache:'no-store',signal:AbortSignal.timeout(110_000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
    body:JSON.stringify({action:'resolveMissingOrder',orderId:order.id,confirmation:'KB 주문내역 없음 확인'})})
   const data=await response.json().catch(()=>null)
   setFeedback(data?.message||'KB 전체 주문내역 대조 실패 · 기존 원장 유지')
   if(response.ok&&data?.success===true)setAbsenceOpen(false)
  }catch{setFeedback('KB 대조 응답 미확인 · 새로고침 후 원장을 확인해 주세요.')}
  finally{setPending(false);setAbsenceConfirmed(false);void onRefresh()}
 }
 const recover=async()=>{
  if(!ready||pending)return
  setPending(true);setFeedback('')
  try{
   const response=await fetch(API,{method:'POST',cache:'no-store',signal:AbortSignal.timeout(110_000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
    body:JSON.stringify({action:'recoverOrder',orderId:order.id,brokerOrderNo:original.trim(),
      cancelOrderNo:cancel.trim(),confirmation:'M-able 원주문 일치 확인'})})
   const data=await response.json().catch(()=>null)
   setFeedback(data?.message||'KB 대조 결과 확인 실패 · 기존 원장 유지')
   if(response.ok&&data?.success===true)setOpen(false)
  }catch{setFeedback('KB 대조 응답 미확인 · 새로고침 후 원장을 확인해 주세요.')}
  finally{setPending(false);setConfirmed(false);void onRefresh()}
 }
 return <div style={{display:'grid',gap:8,marginTop:10}}>
  {absence&&<button type="button" className="outline-button" disabled={!locked||pending}
   onClick={()=>{setAbsenceOpen(value=>!value);setOpen(false);setFeedback('');setAbsenceConfirmed(false)}}>KB 주문내역 대조</button>}
  {absenceOpen&&absence&&<div style={{display:'grid',gap:8}}>
   <p className="notification-hint">{order.trading_day} · {order.code} · 동일 계좌의 M-able 전체 주문내역(미체결·거부·체결 포함)을 먼저 확인하세요. KB 전체 조회가 완료된 경우에만 종결할 수 있습니다. {unsent?'예약/전송 전 기록과 KB 전체 내역을 대조합니다. 최소 5분 후 전송 차단을 원자적으로 확정할 수 있는 경우에만 수동 재시험이 가능합니다.':rejected?'명시적 KB 거부 증빙과 전체 주문내역을 대조한 뒤 수동 재시험 예외를 부여합니다. 최소 5분 후 가능하며 수동 접수 횟수 제한은 없지만 당일 실패 3회 제한은 유지합니다.':declined?'KB가 접수를 거절한 것으로 보이는 기록입니다. 최소 5분 후 KB 전체 주문내역에 해당 종목이 없으면 바로 종결하고 수동 재시험이 가능합니다. 만약 원주문이 뒤늦게 접수되면 재시험과 겹쳐 1주가 더 체결될 수 있습니다. 당일 실패 3회 제한은 유지합니다.':'당일 미확정 내역 없음은 15:40 KST 이후 다시 조회해 종결하며 자동매매의 당일 매수 제한은 유지합니다.'}</p>
   <label><input type="checkbox" checked={absenceConfirmed} disabled={pending} onChange={e=>setAbsenceConfirmed(e.target.checked)}/> M-able 전체 주문내역에 해당 종목 주문이 없습니다.</label>
   <button type="button" className="outline-button" disabled={!locked||!absenceConfirmed||pending} onClick={()=>void compareAbsence()}>
    {pending?'KB 전체 주문내역 대조 중…':'내역 없음 확인 · KB 대조 시작'}</button>
  </div>}
  {(missing||known)&&<button type="button" className="outline-button" disabled={!locked||pending}
   onClick={()=>{setOpen(value=>!value);setAbsenceOpen(false);setFeedback('')}}>{missing?'KB 주문번호 복구 / 취소 확인':'KB 취소 완료 대조'}</button>}
  {(missing||known)&&!locked&&<p className="notification-hint">실계좌 자동매매를 잠근 뒤 복구할 수 있습니다.</p>}
  {open&&(missing||known)&&<div style={{display:'grid',gap:8}}>
   <p className="notification-hint">{order.trading_day} · 동일 계좌의 M-able 원주문을 확인해 주세요. 실제 취소는 M-able에서 진행하고, 완료된 취소 주문번호를 입력하세요. 이 기능은 신규 주문이나 취소 요청을 전송하지 않습니다.</p>
   <label>KB 원주문번호 <input className="live-trial-field" inputMode="numeric" maxLength={15}
     disabled={pending||known} value={original} onChange={e=>{setOriginal(e.target.value);setConfirmed(false)}} /></label>
   <label>KB 취소 주문번호 {missing?'(취소된 경우만)':''} <input className="live-trial-field" inputMode="numeric" maxLength={15}
     disabled={pending} value={cancel} onChange={e=>{setCancel(e.target.value);setConfirmed(false)}} /></label>
   <label><input type="checkbox" checked={confirmed} disabled={pending} onChange={e=>setConfirmed(e.target.checked)}/> M-able에서 동일 주문임을 확인했습니다.</label>
   <button type="button" className="outline-button" disabled={!ready||pending} onClick={()=>void recover()}>
    {pending?'KB 주문·취소 증빙 대조 중…':'KB 내역 검증 및 원장 복구'}</button>
  </div>}
  {feedback&&<p role="status" aria-live="polite">{feedback}</p>}
 </div>
}
type Props={
  token:string;holdings:AccountHolding[];accountSummary:AccountValuation|null;
  deposit:Record<string,unknown>|null;depositMessage:string;accountMessage:string;
  accountLoading:boolean;onRefreshAccount:()=>void|Promise<void>
}
// Every tab stays mounted, so a diagnostic or a half-filled recovery form survives switching.
const LIVE_TABS=[['profit','수익'],['progress','진행 상황'],['orders','주문 기록']] as const
type LiveTab=typeof LIVE_TABS[number][0]
export default function LiveTrial({token,holdings,accountSummary,deposit,depositMessage,accountMessage,accountLoading,onRefreshAccount}:Props){
  const [status,setStatus]=useState<TrialStatus|null>(null)
  const [error,setError]=useState('')
  const [statusError,setStatusError]=useState('')
  const [busy,setBusy]=useState(false)
  const [feedback,setFeedback]=useState('')
  const [diagnostic,setDiagnostic]=useState<AutoDiagnostic|null>(null)
  const [diagnosticError,setDiagnosticError]=useState('')
  const [checkingDiagnostic,setCheckingDiagnostic]=useState(false)
  const [confirmation,setConfirmation]=useState('')
  const [tab,setTab]=useState<LiveTab>('profit')
  // Account data is centrally loaded once by App after login.
  // Switching to this menu must never start a second brokerage lookup.
  // The existing explicit Refresh button still calls App's shared refresh.
  const arm=async()=>{
    setBusy(true);setError('');setFeedback('')
    try{
      const response=await fetch(API,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({action:'arm',confirmation})})
      const data=await response.json()
      if(!response.ok||!data.success)throw Error(data.message||'서버 실거래 잠금 상태')
      setConfirmation('')
      await load()
      setFeedback('✓ '+String(data.message||'자동매매 승인 완료')+' · 실제 주문이 발생할 수 있습니다.')
    }catch(e){setError(e instanceof Error?e.message:'활성화 불가')}
    finally{setBusy(false)}
  }
  const load=useCallback(async()=>{
    try{
      const response=await fetch(API,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({action:'status'}),cache:'no-store',signal:AbortSignal.timeout(15_000)})
      const data=await response.json()
      if(!response.ok||!data.success)throw Error(data.message||'조회 실패')
      setStatus(data);setStatusError('')
    }catch(e){setStatusError(e instanceof Error?e.message:'서버 연결 오류')}
  },[token])
  useEffect(()=>{void load();const id=setInterval(()=>void load(),30000);return()=>clearInterval(id)},[load])
  const disable=async()=>{
    setBusy(true);setError('');setFeedback('')
    try{
      const response=await fetch(API,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({action:'disable'})})
      const data=await response.json()
      if(!response.ok||!data.success)throw Error(data.message||'잠금 실패')
      await load()
      setFeedback('✓ '+(data.message||'실주문 잠금 상태를 확인했습니다.')+' · '+new Date().toLocaleTimeString('ko-KR'))
    }catch(e){setError(e instanceof Error?e.message:'잠금 실패')}finally{setBusy(false)}
  }
  async function runDiagnostic(){
    setCheckingDiagnostic(true);setDiagnostic(null);setDiagnosticError('')
    try{
      const response=await fetch(API,{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({action:'autoDiagnostic'}),signal:AbortSignal.timeout(110_000)})
      const data=await response.json()
      if(!response.ok||data.success!==true)throw Error('자동매매 진단에 실패했습니다.')
      setDiagnostic(data)
    }catch{setDiagnosticError('서버 또는 KB 조회를 완료하지 못했습니다.')}
    finally{setCheckingDiagnostic(false)}
  }
  const armed=status?.armed??status?.enabled??false
  const autoOrders=status?.orders?.filter(order=>!order.id.startsWith('manual-buy-'))??[]
  const attention=autoOrders.filter(order=>orderTone(order)==='warn').length
  const uncertain=!status||!!statusError
  const [stateTone,stateTitle]=uncertain?['unknown','실주문 상태 확인 필요']:!armed?['locked','실주문 잠금']:
    status.enabled?['active','실계좌 자동매매 활성화']:['waiting','실계좌 자동매매 · 정규장 대기']
  const StateIcon=uncertain?AlertTriangle:!armed?Lock:status.enabled?ShieldCheck:Clock
  const reserved=reservedPilotAmount(status?.orders)
  const names=new Map<string,string>()
  for(const row of [...(status?.candidates??[]),...holdings])if(row.name&&row.name!=='종목명 없음')names.set(domesticCode(row.code),row.name)
  const decisions=status?.progress?.decisions??[]
  const health=status?.progress?.health
  const kbToken=status?.progress?.token
  const orders=status?.orders??[]
  const heldCodes=new Set(orders.filter(order=>order.side==='BUY'&&order.filled_quantity>0&&!isPositionClosed(order)&&
    !orders.some(sale=>sale.side==='SELL'&&sale.state==='FILLED'&&sale.code===order.code&&sale.trading_day>=order.trading_day)).map(order=>order.code))
  const verdict=status&&!statusError?scanVerdict(health,status.enabled,armed):null
  const decisionRow=(item:LiveProgress['decisions'][number])=><li key={item.event_id} className="live-log-row">
    <time dateTime={item.checked_at}>{shortTime(item.checked_at)}</time>
    <SideTag side={item.side}/><StockName code={item.code} name={names.get(item.code)}/>
    <span className={'live-log-result is-'+decisionTone(item.decision)}>{decisionLabels[item.decision]??'주문 판단 결과 확인 필요'}</span>
  </li>
  return <section className="notification-page live-page">
    <div className="page-heading"><div>
      <h1>실계좌 자동매매</h1><p>실주문 잠금, 주문·체결, 자동매매 진행 상황을 확인합니다.</p></div>
      <button className="outline-button" disabled={busy} onClick={()=>void load()}><RefreshCw size={16}/> 새로고침</button>
    </div>
    <div className={'panel live-status is-'+stateTone}>
      <div className="live-status-head">
        <span className="live-status-icon"><StateIcon size={26}/></span>
        <div><h2>{stateTitle}</h2>
          <p>{status?(statusError?'마지막으로 확인한 상태: ':'')+status.message:statusError?'서버 상태를 확인하지 못했습니다. 이전에 자동매매를 켜 두었다면 자동 주문이 계속될 수 있습니다.':'서버에서 실주문 상태를 확인하고 있습니다.'}</p></div>
        <button className={'outline-button'+(armed||uncertain?' live-lock-button':'')} disabled={busy} onClick={()=>void disable()}><Lock size={16}/> {armed||uncertain?'실주문 잠그기':'실주문 잠금 확인'}</button>
      </div>
      {feedback&&<p role="status" aria-live="polite" className="live-trial-inline-success"><CheckCircle2 size={16}/>{feedback}</p>}
      {(error||statusError)&&<p role="alert" className="live-trial-inline-error is-icon"><AlertTriangle size={16}/>{error||statusError}</p>}
      {attention>0&&<p role="alert" className="live-trial-inline-error is-icon"><AlertTriangle size={16}/>증권사 확인이 필요한 주문이 {attention}건 있습니다. ‘주문 기록’ 탭에서 확인해 주세요.</p>}
      <dl className="live-facts">
        <div className="live-budget"><dt>매수 한도 사용</dt>
          <dd>{reserved===null?'확인 전':won(reserved)}<small> / {won(LIVE_BUY_LIMIT_WON)}</small></dd>
          <progress aria-label="매수 한도 사용" max={LIVE_BUY_LIMIT_WON} value={reserved??0}/>
          <p>최근 주문 원장의 예약금 기준 · 지정가 주문 포함</p></div>
        <div><dt>하루 매수</dt><dd>최대 {LIVE_DAILY_BUYS}회</dd></div>
        <div><dt>동시 종목</dt><dd>최대 {LIVE_MAX_POSITIONS}개</dd></div>
        <div><dt>주문 방식</dt><dd>지정가 1주</dd><p>중복 후보는 서버에서 차단</p></div>
      </dl>
      {status?.hardEnabled&&!armed&&<div className="live-arm">
        <div role="alert"><h3><AlertTriangle size={18}/> 켜면 실제 KB 계좌에서 자동 주문이 발생할 수 있습니다</h3>
          <ul>
            <li>하루 최대 {LIVE_DAILY_BUYS}회, 주문당 1주, 동시 {LIVE_MAX_POSITIONS}종목, 수수료 여유금 포함 총 {LIVE_BUY_LIMIT_LABEL} 상한입니다.</li>
            <li>정밀검사 후보 중 예산에 맞는 종목의 후속 시세를 확인합니다.</li>
            <li><b>직접 잠글 때까지 다음 정규장에도 자동 주문이 전송될 수 있습니다.</b></li>
            <li>KB 주문번호와 체결을 증권사 앱에서 반드시 확인해 주세요.</li>
          </ul></div>
        <div className="live-arm-form">
          <label><span>켜려면 <b>{LIVE_BUY_CONFIRMATION}</b> 문구를 입력하세요.</span>
            <input className="live-trial-field" aria-label="실주문 활성화 확인 문구"
              placeholder={LIVE_BUY_CONFIRMATION} value={confirmation}
              onChange={e=>setConfirmation(e.target.value)}/></label>
          <button className="outline-button" disabled={busy||confirmation!==LIVE_BUY_CONFIRMATION}
            onClick={()=>void arm()}>자동매매 켜기</button>
        </div>
      </div>}
    </div>
    <div className="live-tabs" role="tablist" aria-label="자동매매 화면 구분">
      {LIVE_TABS.map(([key,label])=><button key={key} type="button" role="tab" aria-selected={tab===key} aria-controls={'live-tab-'+key}
        className={tab===key?'active':''} onClick={()=>setTab(key)}>{label}{key==='orders'&&attention>0&&<b>{attention}</b>}</button>)}
    </div>
    <div className="live-tab" role="tabpanel" id="live-tab-profit" hidden={tab!=='profit'}>
    <LiveAutoProfit fills={status?.autoFills} loaded={!!status||!!statusError} holdings={holdings} names={names}
      accountLoading={accountLoading} onRefreshAccount={onRefreshAccount}/>
    <details className="panel live-fold">
      <summary><span><strong>계좌 잔고·기존 보유종목</strong><small>주문 가능 현금, 평가금액, 보유 수량</small></span><ChevronDown size={18}/></summary>
      <LiveAccountHoldings holdings={holdings} summary={accountSummary} deposit={deposit}
        depositMessage={depositMessage} accountMessage={accountMessage} accountLoading={accountLoading}
        onRefreshAccount={onRefreshAccount} pilotOrders={status?.orders}/>
    </details>
    </div>
    <div className="live-tab" role="tabpanel" id="live-tab-progress" hidden={tab!=='progress'}>
    <div className="panel">
      <div className="panel-heading"><div><h3>실계좌 자동매매 진행 상황</h3><span>30초마다 자동 갱신</span></div>
        <button type="button" className="outline-button" disabled={checkingDiagnostic}
          onClick={()=>void runDiagnostic()}>{checkingDiagnostic?'진단 중…':'자동매매 진단'}</button>
      </div>
      {verdict&&<div className={'live-verdict is-'+verdict.tone}><strong>{verdict.title}</strong><p>{verdict.detail}</p></div>}
      {diagnosticError&&<p role="alert" className="live-trial-inline-error">{diagnosticError}</p>}
      {diagnostic&&<div role="status" className="notification-item">
        {diagnostic.sample&&<p>{diagnostic.sample.name} ({diagnostic.sample.code}) · 1주 · 진단 지정가 {won(diagnostic.sample.price)}
          {diagnostic.sample.scanAt&&' · 스캔 '+shortTime(diagnostic.sample.scanAt)}</p>}
        <p>{({prechecks_passed:'매수 사전 검사 통과 · 주문 예약 및 전송 단계는 진단 범위에서 제외됩니다.',
          locked:'자동매매 잠금 또는 정규장 대기',
          no_sample:'최근 검사에서 매수 조건을 충족한 후보가 없습니다. 오류가 아닙니다.'} as Record<string,string>)[diagnostic.decision]
          ?? decisionLabels[diagnostic.decision] ?? '진단 결과 확인 필요'}</p>
        {diagnostic.rangeSource&&<p>{diagnostic.rangeSource==='ok'?'변동폭 자료 연결 정상':'변동폭 자료 연결 실패 · 신규 자동매수 중단, 매도 감시는 계속'}</p>}
      </div>}
      {!status?.progress?<p className="live-empty">{status||statusError?'서버 진행 기록을 확인할 수 없습니다.':'서버 진행 상황 조회 중'}</p>:<>
        {statusError&&<p className="live-trial-inline-error">상태 조회 실패 · 아래는 마지막으로 확인한 기록입니다.</p>}
        <div className="live-pulse">
          <div><small>오늘 매수 후보 검사</small>{health?<>
            <strong>{health.rounds}번 중 {health.completed}번 완료</strong><span>5분마다 1번 · 중간에 막히면 다시 시도</span></>:<strong>기록 확인 불가</strong>}</div>
          <div><small>살 수 있는 종목 목록</small>{status.progress.universe?.ready?<>
            <strong>{status.progress.universe.total.toLocaleString('ko-KR')}종목 중 {status.progress.universe.count}종목</strong><span>{status.progress.universe.date} 기준</span></>
            :<strong>{status.progress.universe?.error??(status.progress.universe?.building?'작성 중 · 수급 상위 종목으로 검사':'아직 없음 · 수급 상위 종목으로 검사')}</strong>}</div>
          <div><small>최근 서버 감시</small>{status.progress.tick?<>
            <strong>{status.progress.tick.message}</strong><time dateTime={status.progress.tick.finished_at}>{shortTime(status.progress.tick.finished_at)}</time></>:<strong>기록 없음</strong>}</div>
        </div>
        {health&&status.enabled&&<>
          <h4 className="live-subheading">지금 상태</h4>
          <div className="live-pulse live-checks">{currentChecks(health,kbToken).map(check=><div key={check.label} className={'is-'+check.tone}>
            <small>{check.label}</small><strong>{check.state}</strong><span>{check.detail}{check.at?' · '+shortTime(check.at):''}</span></div>)}</div>
        </>}
        {!!(health?.causes.length||kbToken?.failures)&&<details className="live-more live-past"><summary>오늘 지난 실패 기록 (지금 상태와 별개)</summary>
          {!!kbToken?.failures&&<p className="notification-hint">KB 토큰 발급 실패 {kbToken.failures}회{kbToken.failedAt?' · 마지막 '+shortTime(kbToken.failedAt):''}{kbToken.reason?' · '+kbToken.reason:''}</p>}
          {!!health?.causes.length&&<p className="notification-hint">다시 시도한 이유: {health.causes.map(cause=>cause.label+' '+cause.count+'회').join(', ')}</p>}
          {health?.problem&&<p className="notification-hint">마지막 검사 실패 {shortTime(health.problem.at)} · {health.problem.message}</p>}
        </details>}
        {health?.report&&<>
          <h4 className="live-subheading">최근 검사한 종목 <small>{shortTime(health.report.checkedAt)} · {health.report.stocks.length}종목</small></h4>
          {health.report.held&&<p className="live-trial-inline-error">{health.report.held} · 이 검사로는 매수하지 않습니다.</p>}
          <ul className="live-log">{health.report.stocks.map(stock=><li key={stock.code} className="live-scan-row">
            <StockName code={stock.code} name={stock.name}/><span className="live-scan-price">{stock.price===null?'-':won(stock.price)}</span>
            {stock.outcome==='candidate'&&heldCodes.has(stock.code)?<span className="live-log-result is-muted">이미 보유 중 · 추가 매수하지 않음</span>
              :stock.outcome==='candidate'?<span className="live-log-result is-info">조건 충족 · 검사 후 3분 안에 {won(stock.trigger??0)}{stock.ceiling?'~'+won(stock.ceiling):' 이상'}이면 주문 직전 검사로 진행</span>
              :<span className={'live-log-result is-'+(stock.outcome==='missed'?'muted':'warn')}>{stock.move&&!heldCodes.has(stock.code)&&<b className="live-buy-move">매수 조건까지 {(stock.move.pct>0?'+':'')+stock.move.pct.toFixed(2)}% ({won(stock.move.price)})</b>}{stock.reasons.join(' · ')}</span>}
          </li>)}</ul>
          <p className="notification-hint">‘매수 조건까지’는 가격만 맞으면 되는 종목에만 검사 시점 기준으로 표시합니다. 평균 체결가가 계속 바뀌므로 다음 검사에서 달라질 수 있습니다.</p>
        </>}
        <h4 className="live-subheading">최근 주문 판단</h4>
        {decisions.length?<><ul className="live-log">{decisions.slice(0,5).map(decisionRow)}</ul>
          {decisions.length>5&&<details className="live-more"><summary>이전 판단 {decisions.length-5}건 더 보기</summary>
            <ul className="live-log">{decisions.slice(5).map(decisionRow)}</ul></details>}
        </>:<p className="live-empty">기록된 실주문 판단 없음 · 접수와 체결은 ‘주문 기록’ 탭에서 확인</p>}
      </>}
      <p className="notification-hint">진단은 최근 매수 후보 1건으로 주문 직전 검사까지만 점검하며, 실주문은 전송하지 않습니다.</p>
    </div>
    <details className="panel live-fold">
      <summary><span><strong>실거래 준비 점검</strong><small>주문 잠금과 KB 조회 연결 상태 점검</small></span><ChevronDown size={18}/></summary>
      <LiveReadiness token={token}/>
    </details>
    </div>
    <div className="live-tab" role="tabpanel" id="live-tab-orders" hidden={tab!=='orders'}>
    <div className="panel">
      <div className="panel-heading"><div><h3>실계좌 주문 원장</h3><span>자동매매가 보낸 최근 주문과 체결 상태</span></div></div>
      {!status?<p className="live-empty">서버 주문 원장 확인 대기</p>:autoOrders.length?<div className="live-orders">{autoOrders.map(order=>{
        const tone=orderTone(order)
        return <article key={order.id} className={'live-order is-'+tone}>
          <div className="live-order-head"><SideTag side={order.side}/><StockName code={order.code} name={names.get(order.code)}/>
            <span className={'live-badge is-'+tone}>{orderStatusLabel(order)}</span></div>
          <dl className="live-order-facts">
            <div><dt>주문</dt><dd>{order.quantity}주 × {won(order.limit_price)}</dd></div>
            <div><dt>체결</dt><dd>{order.filled_quantity}주</dd></div>
            <div><dt>KB 원주문번호</dt><dd>{order.broker_order_id||'확인 불가'}</dd></div>
            <div><dt>갱신</dt><dd><time dateTime={order.updated_at}>{shortTime(order.updated_at)}</time></dd></div>
          </dl>
          {order.cancel_order_no&&<p className="notification-hint">KB 취소 주문번호 {order.cancel_order_no} · {order.state==='CANCELED'?'증권사 취소 완료 증빙 확인':'취소 요청 접수 확인 · 최종 완료 미확정'}</p>}
          {(order.state==='UNKNOWN'||order.state==='SENDING'||order.cancel_status==='UNKNOWN')&&<p className="live-trial-inline-error">증권사 처리 여부를 확인하기 전까지 동일 주문을 자동으로 다시 보내지 않습니다.</p>}
          {storedOrderProof(order)&&(tone==='warn'||order.state==='REJECTED'?<LiveOrderEvidence order={order}/>:
            <details className="live-evidence"><summary>전송 기록 보기</summary><LiveOrderEvidence order={order}/></details>)}
          <LiveOrderRecovery order={order} token={token} locked={!!status&&!statusError&&!armed} onRefresh={load}/>
        </article>})}</div>:<p className="live-empty">자동매매 주문 기록 없음</p>}
      <p className="notification-hint">KB 주문번호가 확인되지 않은 주문은 새 주문으로 자동 재전송하지 않습니다. 잠금은 이미 접수된 주문을 취소하지 않습니다.</p>
    </div>
    <details className="panel live-fold">
      <summary><span><strong>KB 주문·체결 조회</strong><small>KB증권에 기록된 최근 주문 직접 확인</small></span><ChevronDown size={18}/></summary>
      <LiveOrderLookup token={token}/>
    </details>
    </div>
  </section>
}
