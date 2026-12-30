import {isKrxRegularSession as isRegularSession,kstTradingDay} from '../../src/marketSession'
export {isKrxRegularSession as isRegularSession,kstTradingDay} from '../../src/marketSession'
import {entryRangeDecision,readDailyRange} from './dailyRange'
import {readLiveScan,readScanReport} from './marketScan'
import {summarizeRuns,type ScanRun} from './scanReport'
import {readUniverseStatus} from './liveUniverse'
import {stockNames} from './liveOrderNotices'
import {dailyBuysBlocked,readLiveBuyJournalSummary} from './liveOrderJournal'
import {LIVE_BUY_LIMIT_LABEL,LIVE_BUY_LIMIT_WON,LIVE_MAX_POSITIONS,LIVE_DAILY_BUYS,LIVE_BUY_CONFIRMATION,liveBuyRequiredCash} from '../../src/livePilotLimits'
import { getLiveGate, disarmLiveTrading, armLiveTrading, submitManualLimitBuy, diagnoseManualBuy, diagnoseAutoBuy, resolveMissingLiveOrder, recoverMissingLiveOrder, closeManualPosition, type LiveEnv } from './liveExecution'
import { evaluateBuyPreview, readKbBuyingPower } from './liveRiskPreflight'
import { lookupKbOrder, listKbRecentOrders, listKbRecentOrdersForView } from './kbOrderContract'
import {KbAuthError,readKbTokenLog} from './kbToken'
import type {BrokerWriteDiagnostic} from './kbOrderSubmit'
import {diagnoseLiveReadiness} from './liveReadiness'
/**
 * Real-money trial guard. This version is a deliberately fail-closed
 * readiness layer. Manual buys require a separate explicit confirmation.
 * Real execution requires an independently verified KB order/contract
 * implementation (including ack, fill, cancel and unknown-status reconciliation).
 */
export const LIVE_TRIAL_BUDGET=LIVE_BUY_LIMIT_WON
export const LIVE_TRIAL_DAILY_BUYS=LIVE_DAILY_BUYS
export const LIVE_TRIAL_MAX_SYMBOLS=LIVE_MAX_POSITIONS
type Db=any
export type TrialCandidate={
  eventId:string;code:string;name:string;quantity:number;limitPrice:number;
  reason:string;createdAt:string;side:'BUY'|'SELL';
}
const reply=(data:unknown,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}})
export function validateTrialCandidate(value:TrialCandidate,now=new Date()):string|null{
  if(!value||value.side!=='BUY')return '실매수 후보만 허용'
  if(!/^[0-9]{6}$/.test(value.code))return '유효하지 않은 종목코드'
  if(value.quantity!==1)return '수량 오류'
  if(!Number.isSafeInteger(value.limitPrice)||value.limitPrice<1)return '지정가 오류'
  if(liveBuyRequiredCash(value.limitPrice)>LIVE_TRIAL_BUDGET)return LIVE_BUY_LIMIT_LABEL+' 한도 초과'
  if(!isRegularSession(now))return '정규장 외 주문 금지'
  if(!value.eventId||value.eventId.length>140)return '후보 ID 오류'
  const age=now.getTime()-Date.parse(value.createdAt)
  if(!Number.isFinite(age)||age<0||age>120_000)return '120초 초과 신호'
  return null
}
const limits={budget:LIVE_TRIAL_BUDGET,maxDailyBuys:LIVE_TRIAL_DAILY_BUYS,maxSymbols:LIVE_TRIAL_MAX_SYMBOLS,orderType:'지정가'}
export async function liveTrialApi(db:Db|undefined,input:unknown,env?:LiveEnv):Promise<Response>{
  if(!db)return reply({success:false,message:'실계좌 보호용 D1 연결이 필요합니다.'},503)
  const body=input&&typeof input==='object'?input as Record<string,unknown>:{}
  const action=String(body.action||'status')
  try{
    if(action==='status'||action==='manualStatus'){
      const full=action==='status'
      const settings=full?await db.prepare('SELECT enabled,updated_at FROM live_trial_settings WHERE id=1').first():null
      const rows=full?await db.prepare('SELECT id,trading_day,event_id,code,name,side,quantity,limit_price,notional,reason,status,created_at FROM live_trial_candidates ORDER BY id DESC LIMIT 30').all():null
      const gate=await getLiveGate(db,env||{})
      const journal=await db.prepare("SELECT j.id,j.trading_day,j.code,j.side,j.quantity,j.limit_price,j.reserved_won,j.state,j.broker_order_id,j.filled_quantity,j.created_at,j.updated_at,j.retry_exempt,j.write_diagnostic,c.status AS cancel_status,c.cancel_order_no FROM live_order_journal j LEFT JOIN live_cancel_journal c ON c.order_id=j.id ORDER BY j.created_at DESC LIMIT 20").all()
      const progress=full?await readLiveProgress(db):null
      const autoFills=full?await readAutoFills(db):null
      return reply({success:true,enabled:gate.enabled,armed:gate.armed,persistent:gate.persistent,hardEnabled:gate.hardEnabled,brokerOrdersVerified:false,
        mode:gate.armed?'ARMED_PILOT':'LOCKED_PILOT',limits,updatedAt:settings?.updated_at||null,
        ...(full?{candidates:rows?.results||[],progress,autoFills}:{}),orders:journal.results||[],gate,
        message:gate.armed?(gate.persistent?'자동매매 승인 유지 · 정규장에만 주문':'기존 당일 승인 · 계속 유지하려면 잠금 후 다시 활성화')+
        (gate.enabled?'':' · 정규장 대기'):'실주문 잠금 상태 · 보유·예수금 조회만 동작합니다.'})
    }
    if(action==='manualBuy'){
      if(body.confirmation!=='지정가 실매수 확인'||!env?.KB_APP_KEY||!env.KB_APP_SECRET)
        return reply({success:false,message:'실주문 확인 문구와 KB 연결 설정을 확인해 주세요.'},423)
      const id=typeof body.requestId==='string'?body.requestId:''
      let diagnostic:BrokerWriteDiagnostic|undefined
      const decision=await submitManualLimitBuy(db,env,{
        id,code:typeof body.code==='string'?body.code:'',
        quantity:typeof body.quantity==='number'?body.quantity:NaN,
        price:typeof body.limitPrice==='number'?body.limitPrice:NaN,
      },new Date(),value=>{diagnostic=value})
      return reply({success:decision==='accepted_not_filled',decision,
        ...(diagnostic?{diagnostic}:{})},decision==='accepted_not_filled'?200:409)
    }
    if(action==='manualDiagnostic'){
      if(!env?.KB_APP_KEY||!env.KB_APP_SECRET)return reply({success:false,message:'KB 인증 설정 없음'},503)
      return reply(await diagnoseManualBuy(db,env,{code:typeof body.code==='string'?body.code:'',quantity:typeof body.quantity==='number'?body.quantity:NaN,price:typeof body.limitPrice==='number'?body.limitPrice:NaN}))
    }
    if(action==='autoDiagnostic'){
      // A large, always-listed stock shows whether the price history source is reachable at all.
      const [result,reference]=await Promise.all([diagnoseAutoBuy(db,env||{}),readDailyRange('005930')])
      if(result.decision==='prechecks_passed'&&result.sample){
        const range=entryRangeDecision(result.sample.price,await readDailyRange(result.sample.code))
        if(range!=='pass')result.decision=range
      }
      return reply({success:true,...result,rangeSource:reference?'ok':'unavailable',checkedAt:new Date().toISOString()})
    }
    if(action==='recoverOrder'){
      if(body.confirmation!=='M-able 원주문 일치 확인'||!env?.KB_APP_KEY||!env.KB_APP_SECRET)
        return reply({success:false,message:'동일 계좌의 원주문번호와 실제 주문 내역 확인이 필요합니다.'},400)
      const result=await recoverMissingLiveOrder(db,env,
        typeof body.orderId==='string'?body.orderId:'',
        typeof body.brokerOrderNo==='string'?body.brokerOrderNo:'',
        typeof body.cancelOrderNo==='string'?body.cancelOrderNo:'')
      return reply({success:result.decision==='recovered',...result},result.decision==='recovered'?200:409)
    }
    if(action==='closeManualPosition'){
      if(body.confirmation!=='M-able 전량 매도 확인'||!env?.KB_APP_KEY||!env.KB_APP_SECRET)
        return reply({success:false,message:'M-able 전량 매도 확인이 필요합니다.'},400)
      const result=await closeManualPosition(db,env,typeof body.orderId==='string'?body.orderId:'')
      return reply({success:result.decision==='closed',...result},result.decision==='closed'?200:409)
    }
    if(action==='resolveMissingOrder'){
      if(body.confirmation!=='KB 주문내역 없음 확인'||!env?.KB_APP_KEY||!env.KB_APP_SECRET)
        return reply({success:false,message:'동일 계좌의 KB 주문내역 확인이 필요합니다.'},400)
      const result=await resolveMissingLiveOrder(db,env,typeof body.orderId==='string'?body.orderId:'')
      const {decision}=result
      if(result.decision==='history_unavailable'){
        const business=result.businessCode?' · KB 업무코드 '+result.businessCode:''
        const attempts=result.attempts?.length?' · '+result.attempts.join(' / '):''
        return reply({success:false,message:result.day+' KB 주문내역 조회 미완료 ('+result.reason+')'+business+attempts+' · 원장 유지, 잠시 후 다시 대조해 주세요.'},409)
      }
      const messages={
        retry_verified:'미전송 또는 KB 거부·주문번호 없는 비정상 응답 증빙 및 전체 내역 대조 완료 · 수동 재시험 가능 (당일 실패 3회 제한, 자동매매 일일 제한 유지).',
        resolved:'해당 주문일 KB 전체 조회에서 일치 종목의 주문이 없어 미확정 기록을 종결했습니다. 자동매매의 당일 매수 제한은 유지됩니다.',
        no_record_today:'KB 전체 주문내역에도 해당 종목 없음 · 15:40 KST 이후 다시 대조하여 종결할 수 있습니다. 현재 미확정 주문 차단 유지.',
        too_recent:'주문 갱신 후 5분이 지나면 내역 대조를 할 수 있습니다.',
        locked:'실계좌 자동매매를 잠근 뒤 대조해 주세요.',
        broker_record_found:'해당 날짜에 같은 종목의 KB 주문이 있습니다. 주문번호와 상태를 대조해 주세요.',
        ineligible:'종결할 수 없는 주문이거나 처리 중 상태가 변경됐습니다.',
      }
      return reply({success:decision==='resolved'||decision==='no_record_today'||decision==='retry_verified',decision,message:messages[decision]},decision==='resolved'||decision==='no_record_today'||decision==='retry_verified'?200:409)
    }
    if(action==='readiness'){
      // Read-only D1/KB checks; never runs a broker order or changes the gate.
      const diagnostic=await diagnoseLiveReadiness(db,env||{})
      return reply(diagnostic)
    }
    if(action==='preflight'){
      const code=String(body.code||''),quantity=Number(body.quantity),limitPrice=Number(body.limitPrice)
      if(!env?.KB_APP_KEY||!env?.KB_APP_SECRET)
        return reply({success:false,message:'KB 실계좌 인증 설정이 없어 주문 안전성 점검을 중단합니다.'},503)
      if(!/^[0-9]{6}$/.test(code)||quantity!==1||
        !Number.isSafeInteger(limitPrice)||limitPrice<1||
        liveBuyRequiredCash(limitPrice)>LIVE_TRIAL_BUDGET)
        return reply({success:false,locked:true,message:'종목코드·주문 수량·지정가·'+LIVE_BUY_LIMIT_LABEL+' 한도를 확인해 주세요.'},400)
      const day=kstTradingDay()
      // Read authoritative order journal first. Never infer safety from a
      // browser-local balance or uncommitted simulated position.
      let journal
      try{journal=await readLiveBuyJournalSummary(db,day,body.manual===true)}
      catch{return reply({success:false,locked:true,message:'D1 실주문 원장 검증 실패 · 안전 차단'},503)}
      // Read-only request against KB's per-symbol buying power endpoint.
      // A provider error is a rejection of this preflight, NEVER a trade trigger.
      let balances
      try{balances=await readKbBuyingPower(env,code)}
      catch{return reply({success:false,locked:true,message:'KB 주문가능금액 실조회 실패 · 주문 안전성 점검 보류'},503)}
      const preview=evaluateBuyPreview(code,limitPrice,quantity,balances,{
        manual:body.manual===true,dailyBuys:journal.dailyBuys,activeTrialOrders:journal.active,
        otherTrialSymbols:journal.symbols,
      })
      if(journal.principal+preview.requiredCash>LIVE_TRIAL_BUDGET){
        preview.permitted=false
        preview.reasons.push('기존 시험 주문 예약금 포함 '+LIVE_BUY_LIMIT_LABEL+' 한도 초과')
      }
      return reply({success:true,locked:true,executionEnabled:false,mode:'READ_ONLY_PREFLIGHT',
        preview,message:preview.permitted?
          '실계좌 주문가능금액·시험 한도 점검 통과. 실제 주문은 잠금 상태로 전송되지 않았습니다.':
          '실계좌 주문 안전성 점검에서 차단 조건이 발견됐습니다. 실제 주문은 전송되지 않았습니다.'})
    }
    if(action==='recentOrders'){
      if(!env?.KB_APP_KEY||!env?.KB_APP_SECRET)
        return reply({success:false,message:'KB 조회 인증 설정 없음'},503)
      const days=Number(body.days??3)
      if(days!==1&&days!==3&&days!==5)
        return reply({success:false,message:'최근 1·3·5거래일 중 선택해 주세요.'},400)
      const result=await listKbRecentOrdersForView(env,days as 1|3|5)
      return reply({success:true,...result,
        message:result.partial?'일부 날짜 조회가 완료되지 않았습니다. 누락된 날짜를 확인하세요.':
          result.orders.length?'최근 국내주식 주문·체결 내역 조회 완료':
          '조회 범위에 국내주식 주문 기록 없음 · 오래된 보유종목/해외주식은 해당하지 않을 수 있습니다.'})
    }
    if(action==='lookup'){
      if(!env?.KB_APP_KEY||!env?.KB_APP_SECRET)return reply({success:false,message:'KB 조회 인증 설정 없음'},503)
      const orderNo=String(body.orderNo||''),code=String(body.code||'')
      const day=String(body.day||''),side=body.side==='SELL'?'SELL':body.side==='BUY'?'BUY':null
      if(!side||!/^[0-9]{1,15}$/.test(orderNo)||!/^[0-9]{6}$/.test(code)||
         !/^20[0-9]{6}$/.test(day))return reply({success:false,message:'조회 조건 확인 필요'},400)
      // Read-only KB SSQM2341: returns only matching order, never the full
      // brokerage account order list or access token.
      const result=await lookupKbOrder(env,day,orderNo,code,side)
      return reply({success:true,...result,message:result.found?
        '증권사 주문/체결 조회 결과':'조회 날짜에 일치하는 주문 없음 · 미접수 확정은 아님'})
    }
    if(action==='disable'){
      if(!(await disarmLiveTrading(db)))return reply({success:false,message:'D1 실주문 잠금 설정 실패'},503)
      await db.prepare("INSERT INTO live_trial_settings(id,enabled,updated_at) VALUES(1,0,?) ON CONFLICT(id) DO UPDATE SET enabled=0,updated_at=excluded.updated_at")
        .bind(new Date().toISOString()).run()
      return reply({success:true,enabled:false,message:'실주문 신규 발송 차단. 기존 접수 주문은 별도 확인이 필요합니다.'})
    }
    if(action==='arm'){
      // Even with the explicit deployment flag, do not arm on a stale
      // or unreachable KB order-history service. This check does not submit.
      if(String(body.confirmation||'')!==LIVE_BUY_CONFIRMATION)
        return reply({success:false,enabled:false,message:LIVE_BUY_LIMIT_LABEL+' 실거래 실행 확인 문구가 일치하지 않습니다.'},423)
      if(!env?.KB_APP_KEY||!env?.KB_APP_SECRET)
        return reply({success:false,enabled:false,message:'KB 주문조회 인증 정보가 없습니다.'},423)
      try {
        // Seoul route first, then direct. Every buy still repeats its own direct check.
        const verified=await listKbRecentOrders(env,1,new Date(),env.KB_MARKET_EGRESS)
        if(verified.partial||verified.checkedDates.length!==1){
          const date=verified.failedDates[0]
          const reason=date?verified.failedReasons[date]:'INCOMPLETE'
          const business=date?verified.failedBusinessCodes[date]:null
          const code=business?
            ' · 업무코드 '+business.resultCode+'/'+business.processCode+'/'+business.processFlag+' · '+String(business.processMessage||'미제공'):''
          return reply({success:false,enabled:false,
            message:'KB 주문·체결조회 미완료 ('+String(reason||'UNKNOWN')+code+(date&&verified.failedAttempts[date]?' · '+verified.failedAttempts[date].join(' / '):'')+') · 실주문 차단. 상태를 확인하고 재시도하세요.'},423)
        }
      }catch(error){
        const reason=error instanceof KbAuthError?
          (error.rateLimited?'KB 인증 요청 제한':'KB OAuth 인증 실패 (HTTP '+error.httpStatus+')'):
          error instanceof Error&&error.name==='TimeoutError'?'주문조회 시간 초과':
          '주문조회 연결/응답 실패'
        return reply({success:false,enabled:false,
          message:reason+' · 실주문 잠금 유지. KB 인증 및 주문조회 정상화 후 재시도하세요.'},423)
      }
      const success=await armLiveTrading(db,env||{},String(body.confirmation||''))
      return reply({success,enabled:success,message:success?
        '실계좌 자동매매를 활성화했습니다. 직접 잠글 때까지 정규장마다 주문 조건을 검사합니다.':
        '서버 실거래 잠금 또는 확인 조건 미충족 · 실주문 비활성화'},success?200:423)
    }
    if(action==='enable'||action==='order'||action==='buy'||action==='sell'||action==='cancel')
      return reply({success:false,enabled:false,message:'실주문 차단: KB 공식 주문·체결·취소 API 검증 전에는 활성화 및 주문을 허용하지 않습니다.'},423)
    return reply({success:false,message:'지원하지 않는 시험매매 요청입니다.'},400)
  }catch{
    return reply({success:false,message:'시험매매 안전 상태를 확인할 수 없어 모든 실주문을 차단합니다.'},503)
  }
}
export async function observePaperFill(db:Db|undefined,fill:any,now=new Date()):Promise<boolean>{
  if(!db||fill?.side!=='BUY'||fill?.test)return false
  // Only server-generated strategy events may create audit entries.
  // We intentionally never call a broker order endpoint here.
  const candidate:TrialCandidate={
    eventId:String(fill.id||''),code:String(fill.code||''),name:String(fill.name||'').slice(0,80),
    side:'BUY',quantity:1,limitPrice:Number(fill.price),
    reason:String(fill.reason||'').slice(0,200),createdAt:String(fill.at||'')
  }
  const problem=validateTrialCandidate(candidate,now)
  if(problem)return false
  const date=kstTradingDay(now)
  // At most 1 unique BUY candidate per trading day, even after Cron replays.
  // Any conflict is ignored rather than replaced or retried.
  const result=await db.prepare(
    "INSERT OR IGNORE INTO live_trial_candidates(trading_day,event_id,code,name,side,quantity,limit_price,notional,reason,status,created_at) VALUES(?,?,?,?,'BUY',?,?,?,?,'DRY_RUN_ONLY',?)"
  ).bind(date,candidate.eventId,candidate.code,candidate.name,candidate.quantity,
    candidate.limitPrice,candidate.quantity*candidate.limitPrice,candidate.reason,now.toISOString()).run()
  return (result.meta?.changes||0)===1
}


/** Read-only evidence for the live screen that the server is really checking the market today. */
async function readScanHealth(db:Db,now=new Date()){
  try{
    const today=Math.floor(Date.parse(kstTradingDay(now)+'T00:00:00+09:00')/60_000)
    const [runs,report,journal]=await Promise.all([
      db.prepare('SELECT slot,result,message,finished_at FROM server_paper_cron_runs WHERE slot>=? ORDER BY slot').bind(today).all(),
      readScanReport(db),
      readLiveBuyJournalSummary(db,kstTradingDay(now)),
    ])
    return {
      ...summarizeRuns((runs.results??[]) as ScanRun[]),report,
      buyBlock:dailyBuysBlocked(journal.dailyBuys,false)?'오늘 매수 시도 횟수를 모두 사용':
        journal.active>0?'처리 중인 주문이 있어 결과 확인 대기':
        journal.symbols>=LIVE_MAX_POSITIONS?'동시 보유 종목 수가 가득 참':
        journal.principal>=LIVE_BUY_LIMIT_WON?'매수 한도를 모두 사용':null,
    }
  }catch{return null}
}

/** Every filled automatic order, for the profit panel. The ledger list above stops at 20 rows
 * and also holds refused orders, so a total from it would silently lose older trades. */
async function readAutoFills(db:Db,now=new Date()){
  try{
    const found=await db.prepare("SELECT code,side,filled_quantity,limit_price,trading_day,"+
      "(SELECT name FROM live_trial_candidates c WHERE c.code=live_order_journal.code ORDER BY c.id DESC LIMIT 1) AS name "+
      "FROM live_order_journal WHERE filled_quantity>0 AND id NOT LIKE 'manual-buy-%' ORDER BY created_at").all()
    const rows:Array<{code:string;name:string|null}>=found.results??[]
    if(rows.every(row=>row.name))return rows
    const names=await stockNames(db,now)
    return rows.map(row=>({...row,name:row.name||names.get(row.code)||null}))
  }catch{return null}
}

async function readLiveProgress(db:Db){
  try{
    const [scan,universe,health,token,tick,decisions]=await Promise.all([
      readLiveScan(db),
      readUniverseStatus(db).catch(()=>null),
      readScanHealth(db),
      readKbTokenLog(db),
      db.prepare("SELECT result,message,finished_at,scanned FROM server_paper_cron_runs WHERE result<>'idle' ORDER BY slot DESC LIMIT 1").first(),
      db.prepare('SELECT event_id,code,side,decision,checked_at FROM live_trial_activity ORDER BY checked_at DESC,event_id DESC LIMIT 10').all(),
    ])
    return {scan:scan?{checkedAt:scan.checkedAt,candidates:scan.candidates.length}:null,universe,health,token,tick:tick??null,decisions:decisions.results??[]}
  }catch{return null}
}

export async function recordLiveDecision(db:Db|undefined,fill:{id:string;code:string;side:string},decision:string,now=new Date()){
  if(!db||decision==='locked'||!/^\d{6}$/.test(fill.code)||
     !/^[A-Za-z0-9:_.-]{1,120}$/.test(fill.id)||!['BUY','SELL'].includes(fill.side))return
  // A signal held by a failed precheck can still be sent on the next minute's retry, so a real
  // order result replaces the earlier hold. Nothing replaces an order result.
  const outcomes="('accepted_not_filled','rejected','unknown_order_result','order_auth_not_sent')"
  await db.prepare('INSERT INTO live_trial_activity(event_id,code,side,decision,checked_at) VALUES(?,?,?,?,?) '+
    'ON CONFLICT(event_id) DO UPDATE SET decision=excluded.decision,checked_at=excluded.checked_at '+
    'WHERE excluded.decision IN '+outcomes+' AND live_trial_activity.decision NOT IN '+outcomes)
    .bind(fill.id,fill.code,fill.side,decision,now.toISOString()).run()
}
