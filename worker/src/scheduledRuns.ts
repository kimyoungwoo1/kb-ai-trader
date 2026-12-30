import {hasKrxCalendar,isKrxRegularSession,krxOpenMinute,kstTradingDay} from '../../src/marketSession'
import {cancelStaleLiveOrders,getLiveGate,reconcileLiveOrders,type LiveEnv} from './liveExecution'
import {announceBlockedSells,announceLiveOrders,announceUnconfirmedOrders} from './liveOrderNotices'
import {runLiveEntries,runLiveExits,type ExitCheck} from './liveStrategy'
import {ensureKbToken} from './kbToken'
import type {Post} from './marketScan'
import {publishNotification} from './notifications'
import {runMonitoredScan} from './scanMonitor'

/**
 * The two jobs of a market minute. Each has its own Cron trigger, so a slow or stopped
 * candidate search cannot hold up stop losses, fill confirmation or cancels.
 * They may overlap: orders are guarded by the journal's conditional writes, not by timing.
 */
type Env=LiveEnv&Parameters<typeof publishNotification>[0]
const MINUTE=60_000

/** Must equal the second trigger in worker/wrangler.jsonc. Any other trigger runs the order watch. */
export const CANDIDATE_SEARCH_CRON='* 0-6 * * MON-FRI'
const cronKey=(cron:string)=>cron.trim().toLowerCase().replace(/\s+/g,' ')
export const isCandidateSearchCron=(cron:string|undefined)=>!!cron&&cronKey(cron)===cronKey(CANDIDATE_SEARCH_CRON)

// Both triggers start in the same second. The stop loss asks KB, and for a missing token, first.
const SEARCH_START_DELAY_MS=2_000
const WATCH_STALLED_MS=5*MINUTE
// Longer, because a changed trigger can take up to 15 minutes to start after a deployment.
const SEARCH_STALLED_MS=20*MINUTE
const ALERT_REPEAT_MS=30*MINUTE

const attempt=async(label:string,work:()=>Promise<unknown>)=>{
 try{await work()}catch{console.warn(label+' unavailable')}
}

/** Stop losses, fill confirmation and cancels. Runs every market minute and once after the close. */
export async function runOrderWatch(env:Env,post:Post,phase:'market'|'close'|'off',scheduledAt:Date,now=new Date()):Promise<void>{
 const db=env.PAPER_DB
 if(!db)return
 // Right after each order step, so the owner hears of an order before it fills.
 const announce=()=>attempt('Live order notices',()=>announceLiveOrders(env))
 if(phase==='market'){
  // Stop losses need the token as well, so a missing one is requested before anything else.
  if((await getLiveGate(db,env,now)).enabled)await ensureKbToken(env)
  let exits:ExitCheck={held:0,failed:1}
  await attempt('Live exit check',async()=>{exits=await runLiveExits(db,env,post)})
  await attempt('Order watch log',()=>recordWatch(db,exits,now))
  await announce()
  await attempt('Live blocked sell notices',()=>announceBlockedSells(env,exits.blocked??[]))
 }
 // Reconcile only known KB order IDs; never infer that an unanswered
 // order was rejected and never submit a duplicate order.
 let unconfirmed:Record<string,string>={}
 await attempt('Real pilot reconciliation',async()=>{unconfirmed=(await reconcileLiveOrders(db,env)).reasons})
 await announce()
 await attempt('Live order delay notices',()=>announceUnconfirmedOrders(env,unconfirmed))
 if(phase==='market'){
  // Cancel still-open limit orders at most once after 5 minutes.
  // An irrevocable D1 cancel claim is written before any broker request.
  // Every ordinary deployment remains hard-locked from real order writes.
  await attempt('Real pilot cancellation monitoring',()=>cancelStaleLiveOrders(db,env))
  await attempt('Exit failure notice',()=>announceExitFailures(env))
  await attempt('Candidate search liveness check',()=>announceStalled(env,'search'))
 }
 if(phase==='close')await closeDay(env,scheduledAt)
}

/** Looks for stocks to buy and sends the buys. Nothing here is needed to protect a holding. */
export async function runCandidateSearch(env:Env,post:Post,now=new Date()):Promise<void>{
 const db=env.PAPER_DB
 if(!db)return
 await attempt('Order watch liveness check',()=>announceStalled(env,'watch'))
 await new Promise(resolve=>setTimeout(resolve,SEARCH_START_DELAY_MS))
 const outcome=await runMonitoredScan(db,post,(await getLiveGate(db,env,now)).enabled,now)
 const announce=()=>attempt('Live order notices',()=>announceLiveOrders(env))
 await attempt('Live entry account or quote read',()=>runLiveEntries(db,env,post))
 await announce()
 // A buy that filled at once gets its stop loss from the next minute on, without waiting for the watch to see it.
 await attempt('Real pilot reconciliation',()=>reconcileLiveOrders(db,env))
 await announce()
 await attempt('Notification monitoring',async()=>{
  // A 3-error streak triggers a single event keyed by the beginning of the streak.
  // A successful scan immediately after an error streak triggers recovery.
  const rows=await db.prepare(
   "SELECT slot,result,message FROM server_paper_cron_runs WHERE result NOT IN ('kb_cooldown','idle','busy') ORDER BY slot DESC LIMIT 5"
  ).all()
  const recent=(rows.results||[]) as Array<{slot:number;result:string;message:string}>
  const current=recent[0]
  if(current?.result==='error'&&recent.length>=3&&recent.slice(0,3).every(x=>x.result==='error')){
   const recentAlert=await db.prepare("SELECT id FROM paper_notifications WHERE kind='error' AND created_at>? ORDER BY id DESC LIMIT 1")
    .bind(new Date(Date.now()-ALERT_REPEAT_MS).toISOString()).first()
   if(!recentAlert)await publishNotification(env,{eventKey:'error:'+current.slot,kind:'error',
    title:'KB AI TRADER · 매수 후보 검사 연속 오류',
    body:'최근 3회 매수 후보 검사 실패 · '+current.message.slice(0,160)+' · 보유 종목 손절·익절 확인은 따로 실행됩니다.'})
  }
  if(outcome.result==='scanned'&&!outcome.partial&&
   current?.result===outcome.result&&recent[1]?.result==='error'){
   await publishNotification(env,{eventKey:'recovery:'+current.slot,kind:'recovery',
    title:'KB AI TRADER · 서버 검사 복구',
    body:'매수 후보 검사 재개 · '+current.message.slice(0,150)})
  }
 })
}

async function recordWatch(db:any,{held,failed,reason}:ExitCheck,now:Date){
 await db.prepare('INSERT INTO live_order_watch_runs(slot,finished_at,held,failed,reason) VALUES(?,?,?,?,?) '+
  'ON CONFLICT(slot) DO UPDATE SET finished_at=excluded.finished_at,held=excluded.held,failed=excluded.failed,reason=excluded.reason')
  .bind(Math.floor(now.getTime()/MINUTE),new Date().toISOString(),held,failed,reason??null).run()
}

/** Three stop-loss checks in a row that could not read a price or the journal, and the end of such a streak. */
export async function announceExitFailures(env:Env,now=new Date()):Promise<void>{
 const db=env.PAPER_DB!
 const {results}=await db.prepare('SELECT slot,failed,reason FROM live_order_watch_runs ORDER BY slot DESC LIMIT 4').all()
 const rows=(results??[]) as Array<{slot:number;failed:number;reason:string|null}>
 const streak=(from:number)=>rows.length>=from+3&&rows.slice(from,from+3).every(row=>row.failed>0)
 if(streak(0)){
  await publishNotification(env,{eventKey:'exit-failed:'+Math.floor(now.getTime()/ALERT_REPEAT_MS),kind:'error',
   title:'KB AI TRADER · 보유 종목 매도 감시 연속 실패',
   body:'최근 3회 연속으로 손절·익절을 확인하지 못했습니다.'+(rows[0].reason?' 이유: '+rows[0].reason+'.':'')+' M-able에서 직접 확인해 주세요.'})
 }else if(rows[0]?.failed===0&&streak(1)){
  await publishNotification(env,{eventKey:'exit-recovered:'+rows[0].slot,kind:'recovery',
   title:'KB AI TRADER · 보유 종목 매도 감시 복구',body:'손절·익절 확인을 다시 하고 있습니다.'})
 }
}

const jobs={
 watch:{table:'live_order_watch_runs',limit:WATCH_STALLED_MS,title:'주문 감시 멈춤',
  body:'손절·익절과 체결 확인이 실행되지 않고 있습니다. 보유 종목을 M-able에서 직접 확인해 주세요.'},
 search:{table:'server_paper_cron_runs',limit:SEARCH_STALLED_MS,title:'매수 후보 검사 멈춤',
  body:'새 매수 후보를 찾지 못하고 있습니다. 보유 종목 손절·익절 확인은 계속 실행 중입니다.'},
} as const
/** Each job reports the other one when it stops leaving records, because a stopped job cannot report itself. */
export async function announceStalled(env:Env,job:keyof typeof jobs,now=new Date()):Promise<boolean>{
 if(!isKrxRegularSession(now))return false
 const {table,limit,title,body}=jobs[job]
 const last=await env.PAPER_DB!.prepare('SELECT finished_at FROM '+table+' ORDER BY slot DESC LIMIT 1').first()
 // No record at all: the job has never run since it was introduced, so nothing has stopped yet.
 const at=Date.parse(last?.finished_at??'')
 if(!Number.isFinite(at))return false
 const day=kstTradingDay(now),open=Date.parse(day+'T00:00:00+09:00')+krxOpenMinute(day)*MINUTE
 const silent=now.getTime()-Math.max(at,open)
 if(silent<limit)return false
 return publishNotification(env,{eventKey:'stalled-'+job+':'+Math.floor(now.getTime()/ALERT_REPEAT_MS),kind:'error',
  title:'KB AI TRADER · '+title,body:Math.floor(silent/MINUTE)+'분째 기록이 없습니다. '+body})
}

async function closeDay(env:Env,scheduledAt:Date){
 const kst=new Date(scheduledAt.getTime()+9*3600_000)
 const nextYear=kst.getUTCFullYear()+1
 if(kst.getUTCMonth()===11&&!hasKrxCalendar(nextYear))
  await attempt('Calendar notice',()=>publishNotification(env,{eventKey:'krx-calendar:'+nextYear,kind:'error',title:'KB AI TRADER · 휴장일 목록 필요',
   body:nextYear+'년 휴장일이 앱에 아직 없습니다. 넣지 않으면 공휴일에도 주문이 나갈 수 있습니다.'}))
 for(const table of ['server_paper_cron_runs','live_order_watch_runs'])
  await attempt('Cron history pruning',()=>env.PAPER_DB!.prepare('DELETE FROM '+table+' WHERE slot < ?')
   .bind(Math.floor(scheduledAt.getTime()/MINUTE)-14*24*60).run())
}
