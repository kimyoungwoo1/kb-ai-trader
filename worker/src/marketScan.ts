import {generateTradeSignals} from '../../src/tradeSignals'
import {applyCatalystGate,type CatalystSnapshot} from '../../src/marketCatalysts'
import {isKrxRegularSession as marketOpen,kstTradingDay} from '../../src/marketSession'
import {liveCandidates,type Pending} from './liveCandidates'
import type {ScanReport} from '../../src/liveHealth'
import {buildScanReport,SCAN_RESTING} from './scanReport'
import {automaticBuyBlock,readLiveBuyJournalSummary} from './liveOrderJournal'
import {pickUniverse,readLiveUniverse} from './liveUniverse'
import {LIVE_BUY_LIMIT_WON,liveBuyRequiredCash} from '../../src/livePilotLimits'

/**
 * Finds live buy candidates. It owns no positions, places no orders, and is not
 * needed by the live stop-loss checks. State lives in live_market_scan; the
 * retired paper ledger (server_paper_state, paper_backup_*) is never touched.
 */
type Db=any
export type Post=(path:string,data:unknown)=>Promise<any>
type ScanSymbol={code:string;name:string}
type ScanProgress={startedAt:number;symbols:ScanSymbol[];quotes:any[]}
export type LiveScan={checkedAt:string;candidates:Pending[]}
type ScanState={scan?:LiveScan;report?:ScanReport;progress?:ScanProgress;retryAfterSlot?:number}
type ScanRow={cycle_slot:number;busy_until:number;state_json:string}
export type ScanOutcome={
 result:'market_closed'|'stopped'|'idle'|'duplicate'|'busy'|'scanned'|'kb_cooldown'|'error'
 message:string;scanned:number;partial?:boolean
}
export class KbWatchUnavailable extends Error {}

// Reserve Free-plan subrequests for full DART pagination, news and retries.
const SCAN_SYMBOLS=14
const CANDIDATE_POOL=50
const SCAN_EVERY_MINUTES=5
const LEASE_MS=180_000
const PROGRESS_MS=180_000

const parseState=(raw:unknown):ScanState=>{
 // Only a cache of the latest scan: an unreadable value means "scan again".
 try{const value=JSON.parse(String(raw));return value&&typeof value==='object'?value:{}}catch{return {}}
}
export async function readLiveScan(db:Db):Promise<LiveScan|null>{
 const row=await db.prepare('SELECT state_json FROM live_market_scan WHERE id=1').first()
 const scan=row?parseState(row.state_json).scan:undefined
 return scan&&typeof scan.checkedAt==='string'&&Array.isArray(scan.candidates)?scan:null
}

/** For the live screen only. Unlike the candidates, it survives a later incomplete scan. */
export async function readScanReport(db:Db):Promise<ScanReport|null>{
 const row=await db.prepare('SELECT state_json FROM live_market_scan WHERE id=1').first()
 const report=row?parseState(row.state_json).report:undefined
 return report&&typeof report.checkedAt==='string'&&Array.isArray(report.stocks)?report:null
}

// Only normalized labels and public security codes reach the stored message.
// Never place a raw brokerage response, URL or credentials in D1 diagnostics.
function failureLabel(item:any,field:string){
 if(item.rate_limited||item.upstream_status===429)return '호출제한'
 if(item.token_expired||[401,403].includes(item.upstream_status))return '인증'
 const detail=String(item[field]||'')
 const http=/HTTP ([45][0-9]{2})/.exec(detail)
 if(http)return 'HTTP '+http[1]
 if(/타임아웃|시간 초과|timeout/i.test(detail))return '시간초과'
 if(/시간 한도/.test(detail))return '검사한도'
 if(/연결|network/i.test(detail))return '연결오류'
 if(/JSON|형식/.test(detail))return '응답형식'
 return detail?'응답오류':'값·시각 미확인'
}
function dartFailure(reply:any):string{
 if(reply?.stage==='missing_key')return 'DART 인증키 미설정'
 if(/^\d{3}$/.test(reply?.status??''))return 'DART 응답 코드 '+reply.status
 if(Number.isInteger(reply?.http_status)&&reply.http_status>=100&&reply.http_status<=599)return 'DART HTTP '+reply.http_status
 if(['TimeoutError','AbortError'].includes(reply?.error_type))return 'DART 요청 시간 초과'
 if(reply?.stage==='api_fetch')return 'DART 요청 실패'
 const paging=String(reply?.pagination_error??'')
 if(/^[0-9]{8}(?::[0-9]{8})? DART [가-힣0-9A-Za-z ()]+$/.test(paging)||
  /^DART 추가 페이지 (?:HTTP \d{3}|오류 (?:\d{3}|자료 없음)|연결 실패) \(\d+페이지\)$/.test(paging))return paging
 if(reply?.success===true&&Number.isInteger(reply.fetched_count)&&Number.isInteger(reply.total_count))
  return '공시 '+reply.fetched_count+'/'+reply.total_count+'건 수집'
 return ''
}
/** Shows on the live screen whether KB itself is slow and whether the backup reads help. */
function readSpeed(reads:any):string{
 if(!Number.isFinite(reads?.typicalMs)||!Number.isFinite(reads?.slowestMs))return ''
 const seconds=(ms:number)=>(ms/1000).toFixed(1)+'초'
 return ' · KB 응답 보통 '+seconds(reads.typicalMs)+', 최대 '+seconds(reads.slowestMs)+
  (reads.backups>0?' · 예비 조회 '+reads.backups+'회 중 '+reads.backupWins+'회 성공':'')
}
const fresh=(time:unknown)=>typeof time==='number'&&Date.now()-time>=0&&Date.now()-time<PROGRESS_MS
const quoteReady=(quote:any)=>!quote.quoteError&&Number.isFinite(quote.price)&&quote.price>0&&
 (quote.quoteReceivedAt===undefined||fresh(quote.quoteReceivedAt))
const flowReady=(quote:any)=>!quote.investorError&&(quote.investorReceivedAt===undefined||fresh(quote.investorReceivedAt))
const complete=(quote:any)=>!!quote&&quoteReady(quote)&&flowReady(quote)

async function discoverSymbols(db:Db,post:Post,slot:number,now:Date):Promise<ScanSymbol[]>{
 const turn=Math.floor(slot/SCAN_EVERY_MINUTES)
 const universe=await readLiveUniverse(db,now)
 if(universe)return pickUniverse(universe,turn,SCAN_SYMBOLS).map(({code,name})=>({code,name}))
 // No verified list yet: use the flow ranking, minus stocks one share of which exceeds the budget.
 const reply=await post('/api/market/discover',{})
 if(!reply.success||!Array.isArray(reply.candidates))throw Error('시장 후보 발견 실패')
 const pool=reply.candidates.filter((x:any,index:number,all:any[])=>/^\d{6}$/.test(String(x.code))&&
  !/ETF|ETN|레버리지|인버스/.test(String(x.name))&&liveBuyRequiredCash(Number(x.close))<=LIVE_BUY_LIMIT_WON&&
  all.findIndex(y=>y.code===x.code)===index)
  .slice(0,CANDIDATE_POOL)
 const offset=(turn*SCAN_SYMBOLS)%Math.max(pool.length,1)
 return [...pool.slice(offset),...pool.slice(0,offset)].slice(0,SCAN_SYMBOLS)
}

export async function runMarketScan(db:Db|undefined,post:Post,date=new Date()):Promise<ScanOutcome>{
 if(!db)return {result:'error',message:'D1 데이터베이스 연결 없음',scanned:0}
 if(!marketOpen(date))return {result:'market_closed',message:'정규장 외 · 매수 후보 검사 없음',scanned:0}
 const slot=Math.floor(date.getTime()/60_000)
 await db.prepare("INSERT OR IGNORE INTO live_market_scan(id,cycle_slot,busy_until,updated_at,state_json) VALUES(1,-1,0,?,'{}')")
  .bind(date.toISOString()).run()
 const row=await db.prepare('SELECT cycle_slot,busy_until,state_json FROM live_market_scan WHERE id=1').first() as ScanRow|null
 if(!row)return {result:'error',message:'매수 후보 검사 상태 조회 실패',scanned:0}
 if(row.cycle_slot>=slot)return {result:'duplicate',message:'이미 처리된 1분 구간',scanned:0}
 if(row.busy_until>date.getTime())return {result:'busy',message:'이전 매수 후보 검사 진행 중',scanned:0}
 const state=parseState(row.state_json)
 if(state.retryAfterSlot!==undefined&&slot<state.retryAfterSlot)
  return {result:'kb_cooldown',message:'KB 재조회 대기',scanned:0}
 if(state.retryAfterSlot===undefined&&slot%SCAN_EVERY_MINUTES!==0)
  return {result:'idle',message:'다음 매수 후보 검사 대기',scanned:0}
 // Candidates expire after three minutes, so finding some while no buy can go out only costs KB reads.
 // An unreadable journal changes nothing here: every buy checks it again.
 const block=await readLiveBuyJournalSummary(db,kstTradingDay(date)).then(automaticBuyBlock).catch(()=>null)
 if(block?.lasting)return {result:'stopped',message:block.reason+SCAN_RESTING,scanned:0}
 // One conditional write reserves the scan across all Worker instances.
 const reserved=await db.prepare('UPDATE live_market_scan SET cycle_slot=?,busy_until=? WHERE id=1 AND cycle_slot=? AND busy_until<=?')
  .bind(slot,date.getTime()+LEASE_MS,row.cycle_slot,date.getTime()).run()
 if((reserved.meta?.changes??0)!==1)return {result:'busy',message:'다른 서버 실행이 처리 중',scanned:0}
 const save=async(next:ScanState)=>{
  const saved=await db.prepare('UPDATE live_market_scan SET state_json=?,updated_at=?,busy_until=0 WHERE id=1 AND cycle_slot=?')
   .bind(JSON.stringify({report:state.report,...next}),new Date().toISOString(),slot).run()
  return (saved.meta?.changes??0)===1
 }
 const conflict:ScanOutcome={result:'busy',message:'검사 상태 변경 경합 · 후보 반영 안 함',scanned:0}
 let progress:ScanProgress|undefined,resuming=false
 try{
  const saved=state.progress
  const resumed=state.retryAfterSlot!==undefined&&saved&&date.getTime()>=saved.startedAt&&
   date.getTime()-saved.startedAt<PROGRESS_MS?saved:undefined
  resuming=!!resumed
  const symbols=resumed?.symbols??await discoverSymbols(db,post,slot,date)
  if(!symbols.length)return await save({})?{result:'idle',message:'검사할 시장 후보 없음',scanned:0}:conflict
  const known=new Map<string,any>((resumed?.quotes??[]).map(quote=>[quote.code,quote]))
  progress={startedAt:resumed?.startedAt??date.getTime(),symbols,quotes:[...known.values()]}
  const remaining=symbols.filter(symbol=>!complete(known.get(symbol.code)))
  const reply=remaining.length?await post('/api/market/investor-flow',{stopOnUpstream:true,quoteOnly:true,
   stocks:remaining.map(symbol=>known.has(symbol.code)?{...symbol,prior:known.get(symbol.code)}:symbol)})
   :{success:true,results:[]}
  if(!reply.success||!Array.isArray(reply.results))throw Error('KB 정밀 시세 조회 실패')
  for(const quote of reply.results)
   if(quote.quoteReceivedAt!==undefined||quote.investorReceivedAt!==undefined||complete(quote))known.set(quote.code,quote)
  const quotes=symbols.map(symbol=>known.get(symbol.code)).filter(Boolean)
  progress={...progress,quotes}
  if(!quotes.some(quote=>Number.isFinite(quote.price)&&quote.price>0))throw new KbWatchUnavailable('정밀 시세에 유효한 가격 없음')

  const missing=symbols.filter(symbol=>!complete(known.get(symbol.code)))
  const incomplete=reply.partial===true||missing.length>0
  const failures=missing.map(symbol=>{
   const item=reply.results.find((result:any)=>result.code===symbol.code)??known.get(symbol.code)
   if(!item)return symbol.code+' 미조회'
   return symbol.code+' '+[!quoteReady(item)&&'시세 '+failureLabel(item,'quoteError'),
    !flowReady(item)&&'수급 '+failureLabel(item,'investorError')].filter(Boolean).join('/')
  })
  if(failures.length)console.log(JSON.stringify({event:'kb_scan_incomplete',slot,failures}))
  // KB is responding: resume the missing reads before the successful ones expire.
  const next:ScanState=incomplete?{progress,retryAfterSlot:slot+1}:{}
  const waiting=failures.length?' · '+failures.join(', '):''
  if(incomplete&&missing.length===symbols.length)return await save(next)?{result:'scanned',partial:true,scanned:symbols.length,
   message:'정밀검사 0/'+symbols.length+'종목 완료 · 신규 매수 보류'+readSpeed(reply.reads)+waiting}:conflict
  // Every buy condition concerns one stock only, so a missing quote holds back that stock and no other.
  const unread=new Set(missing.map(symbol=>symbol.code))
  const judged=symbols.map(symbol=>unread.has(symbol.code)
   ?{...symbol,price:null,changeRate:null,volume:null,investor:null,quoteError:'시세 미확인'}:known.get(symbol.code))
  const summary=(found:string)=>(incomplete?'정밀검사 '+(symbols.length-missing.length)+'/'+symbols.length+'종목 완료':'시장 정밀검사 '+symbols.length+'종목')+
   ' · '+found+readSpeed(reply.reads)+waiting
  const scanned={result:'scanned' as const,scanned:symbols.length,...(incomplete?{partial:true}:{})}

  // News and filings can only remove buy candidates, never add one. Without a candidate they
  // are skipped: reading them takes most of a scan's CPU, which the Free plan limits per run.
  const quotedAt=new Date(),quoted=generateTradeSignals(judged,LIVE_BUY_LIMIT_WON,quotedAt)
  if(!liveCandidates(quoted,quotedAt.toISOString()).length){
   const checkedAt=quotedAt.toISOString()
   if(!await save({...next,scan:{checkedAt,candidates:[]},report:buildScanReport(judged,quoted,[],checkedAt,null)}))return conflict
   return {...scanned,message:summary('매수 후보 0종목')}
  }

  const [disclosures,news]=await Promise.all([
   Promise.resolve().then(()=>post('/api/market/disclosures',{complete:true,codes:symbols.map(item=>item.code)})).catch(()=>null),
   Promise.resolve().then(()=>post('/api/market/research',{skip_ai:true})).catch(()=>null),
  ])
  const now=new Date(),checkedAt=now.toISOString()
  const dartReady=disclosures?.success===true&&disclosures.complete===true
  if(!dartReady||news?.success!==true){
   const detail=dartReady?'':dartFailure(disclosures)
   const reason=dartReady?'뉴스 검증 미완료':'공시 검증 미완료'+(detail?' ('+detail+')':'')
   if(!await save({...next,report:buildScanReport(judged,[],[],checkedAt,reason)}))return conflict
   return {result:'scanned',partial:true,scanned:symbols.length,message:reason+' · 신규 매수 보류'}
  }
  const newsSources=(Array.isArray(news.diagnostics)?news.diagnostics:[])
   .filter((x:any)=>x.status===200&&x.count>0).length
  const catalyst:CatalystSnapshot={
   checkedAt,newsOk:newsSources>0,dartOk:true,dartComplete:true,
   articles:Array.isArray(news.articles)?news.articles:[],
   disclosures:Array.isArray(disclosures.disclosures)?disclosures.disclosures:[],
   newsSources,dartReported:Number(disclosures.total_count)||0,message:'서버 뉴스·공시 확인',
  }
  const signals=applyCatalystGate(generateTradeSignals(judged,LIVE_BUY_LIMIT_WON,now),catalyst,now).signals
  const candidates=liveCandidates(signals,checkedAt)
  const report=buildScanReport(judged,signals,candidates,checkedAt,newsSources>0?null:'뉴스 확인 불가')
  if(!await save({...next,scan:{checkedAt,candidates},report}))return conflict
  return {...scanned,message:summary(newsSources>0?'매수 후보 '+candidates.length+'종목':'뉴스 확인 불가 · 신규 매수 보류')}
 }catch(error){
  const detail=(error instanceof Error?error.message:'매수 후보 검사 실패').slice(0,150)
  // Only a KB outage is retried early; other failures wait for the next scheduled scan.
  const retry=error instanceof KbWatchUnavailable
  // Failing to read the missing stocks says nothing against candidates already verified; they still expire on time.
  await save(retry?{...(resuming&&state.scan?{scan:state.scan}:{}),progress,retryAfterSlot:slot+2}:{}).catch(()=>false)
  return {result:'error',message:(retry?'KB 조회 실패 · ':'')+detail,scanned:0}
 }
}
