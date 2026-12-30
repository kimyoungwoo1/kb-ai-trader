import {isKrxRegularSession as marketOpen} from '../../src/marketSession'
import type {ExitCheck} from './liveStrategy'
import {runMarketScan,type Post,type ScanOutcome} from './marketScan'

/** Cron observability. A failure to record a run never blocks trading checks. */
type Db=any
export function cronPhase(scheduledAt:Date,now:Date):'market'|'close'|'off'{
 if(marketOpen(scheduledAt)&&marketOpen(now))return 'market'
 const kst=new Date(scheduledAt.getTime()+9*3600_000)
 const currentKst=new Date(now.getTime()+9*3600_000)
 const day=kst.getUTCDay()
 if(day<1||day>5||kst.getUTCHours()!==15||kst.getUTCMinutes()!==35)return 'off'
 return now>=scheduledAt&&currentKst.toISOString().slice(0,10)===kst.toISOString().slice(0,10)?'close':'off'
}

/** With live trading locked no candidate can be bought, so nothing is scanned. */
export async function runMonitoredScan(db:Db|undefined,post:Post,liveEnabled:boolean,exits:ExitCheck,date=new Date()):Promise<ScanOutcome>{
 let outcome:ScanOutcome
 try{
  outcome=liveEnabled?await runMarketScan(db,post,date)
   :{result:'stopped',message:'실계좌 자동매매 잠금 상태 · 매수 후보 검사 없음',scanned:0}
 }catch(error){
  outcome={result:'error',message:error instanceof Error?error.message.slice(0,180):'서버 Cron 처리 오류',scanned:0}
 }
 if(!db)return outcome
 let result:string=outcome.partial?'scan_partial':outcome.result,message=outcome.message
 if(exits.failed>0){
  result='error'
  message='보유 종목 매도 감시 실패 '+exits.failed+'건'+(exits.reason?' ('+exits.reason.replace(/[()]/g,'')+')':'')+' · '+message
 }else if(exits.held>0){
  if(result==='idle'||result==='stopped')result='watched'
  message='보유 '+exits.held+'종목 매도 감시 정상 · '+message
 }
 try{
  await db.prepare(
   'INSERT INTO server_paper_cron_runs(slot,started_at,finished_at,result,message,scanned,filled) '+
   'VALUES(?,?,?,?,?,?,0) ON CONFLICT(slot) DO UPDATE SET '+
   'finished_at=excluded.finished_at, result=excluded.result, message=excluded.message, scanned=excluded.scanned '+
   "WHERE server_paper_cron_runs.result IN ('duplicate','busy','error') AND excluded.result NOT IN ('duplicate','busy')"
  ).bind(Math.floor(date.getTime()/60_000),date.toISOString(),new Date().toISOString(),
   result,message.slice(0,180),outcome.scanned).run()
 }catch(error){console.error('Cron monitor D1 write failed',error instanceof Error?error.name:'unknown')}
 return outcome
}
