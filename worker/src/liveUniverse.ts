import {isKrxHoliday,kstTradingDay} from '../../src/marketSession'
import {LIVE_BUY_LIMIT_WON,LIVE_MAX_DAILY_RANGE_PCT,liveBuyRequiredCash} from '../../src/livePilotLimits'
import {checkDailyRange,type DailyRange} from './dailyRange'

/**
 * Lists the stocks the live rules could buy at all: affordable within the pilot
 * budget, calm enough for the daily-range rule and usually traded. Built outside
 * market hours in small batches; every buy still repeats the price and range checks.
 */
type Db=any
type Post=(path:string,data:unknown)=>Promise<any>
export type UniverseStock={code:string;name:string;turnover:number}
export type LiveUniverse={date:string;basis:string;total:number;unverified:number;stocks:UniverseStock[]}
type Build={date:string;basis:string;total:number;unverified:number;pending:Array<{code:string;name:string}>;stocks:UniverseStock[]}
type UniverseState={list?:LiveUniverse;build?:Build;error?:string}
export type UniverseStatus={date:string|null;count:number;total:number;ready:boolean;building:boolean;error:string|null}

// Cloudflare Free allows 50 external requests per run; one more reads the stock list.
const BATCH=40
const CONCURRENCY=6 // Workers keeps at most six connections waiting for headers.
const LEASE_MS=120_000
/** Covers a weekend plus a long holiday. The buy itself always re-reads the range. */
const LIST_MAX_AGE_MS=6*24*3600_000
const MAX_UNVERIFIED_SHARE=0.1
/** The scan requires 3bn KRW traded so far today, out of reach below this usual level. */
const MIN_TURNOVER_WON=1_000_000_000
export const ACTIVE_TURNOVER_WON=3_000_000_000

/** A list built under other limits must not be reused after a limit changes. */
const currentBasis=()=>LIVE_BUY_LIMIT_WON+':'+LIVE_MAX_DAILY_RANGE_PCT
const affordable=(price:number)=>price>0&&liveBuyRequiredCash(price)<=LIVE_BUY_LIMIT_WON
const parseState=(raw:unknown):UniverseState=>{
 try{const value=JSON.parse(String(raw));return value&&typeof value==='object'?value:{}}catch{return {}}
}

/** Trading days 08:00-08:59 and 15:36-15:59 KST, so building never competes with live orders. */
export function isUniverseBuildTime(date:Date):boolean{
 const kst=new Date(date.getTime()+9*3600_000)
 const day=kst.getUTCDay(),minutes=kst.getUTCHours()*60+kst.getUTCMinutes()
 return day>=1&&day<=5&&!isKrxHoliday(kstTradingDay(date))&&((minutes>=480&&minutes<540)||(minutes>=936&&minutes<960))
}

const readState=async(db:Db):Promise<UniverseState>=>{
 const row=await db.prepare('SELECT state_json FROM live_universe WHERE id=1').first()
 return row?parseState(row.state_json):{}
}
const usable=(list:LiveUniverse|undefined,now:Date):list is LiveUniverse=>{
 if(!list||list.basis!==currentBasis()||!Array.isArray(list.stocks))return false
 const age=now.getTime()-Date.parse(list.date+'T00:00:00+09:00')
 return Number.isFinite(age)&&age>=0&&age<LIST_MAX_AGE_MS
}
/** Null when no recent list exists; the scan then falls back to the flow ranking. */
export async function readLiveUniverse(db:Db,now=new Date()):Promise<UniverseStock[]|null>{
 try{
  const {list}=await readState(db)
  return usable(list,now)&&list.stocks.length?list.stocks:null
 }catch{return null}
}
export async function readUniverseStatus(db:Db,now=new Date()):Promise<UniverseStatus>{
 const {list,build,error}=await readState(db)
 return {date:list?.date??null,count:list?.stocks.length??0,total:list?.total??0,
  ready:usable(list,now)&&list.stocks.length>0,building:!!build,error:error??null}
}

export async function buildLiveUniverse(db:Db,post:Post,now=new Date(),
 readRange:(code:string)=>Promise<DailyRange|'no_history'|null>=code=>checkDailyRange(code)):Promise<'closed'|'current'|'busy'|'building'|'ready'|'failed'>{
 if(!isUniverseBuildTime(now))return 'closed'
 const today=kstTradingDay(now),basis=currentBasis()
 await db.prepare("INSERT OR IGNORE INTO live_universe(id,busy_until,updated_at,state_json) VALUES(1,0,?,'{}')")
  .bind(now.toISOString()).run()
 const state=await readState(db)
 if(state.list?.date===today&&state.list.basis===basis)return 'current'
 const lease=now.getTime()+LEASE_MS
 const reserved=await db.prepare('UPDATE live_universe SET busy_until=? WHERE id=1 AND busy_until<=?').bind(lease,now.getTime()).run()
 if((reserved.meta?.changes??0)!==1)return 'busy'
 const save=async(next:UniverseState)=>{
  await db.prepare('UPDATE live_universe SET state_json=?,updated_at=?,busy_until=0 WHERE id=1 AND busy_until=?')
   .bind(JSON.stringify(next),new Date().toISOString(),lease).run()
 }
 const {list}=state
 let build=state.build?.date===today&&state.build.basis===basis?state.build:undefined
 try{
  if(!build){
   const reply=await post('/api/market/discover',{universe:true})
   if(!Array.isArray(reply.candidates))throw Error('전체 종목 목록 조회 실패')
   const pending=reply.candidates.filter((x:any)=>/^\d{6}$/.test(String(x.code))&&affordable(Number(x.close)))
    .map((x:any)=>({code:String(x.code),name:String(x.name)}))
   if(!pending.length)throw Error('한도 안에서 살 수 있는 종목이 없습니다')
   build={date:today,basis,total:reply.candidates.length,unverified:0,pending,stocks:[]}
  }
  const batch=build.pending.slice(0,BATCH),ranges:Array<DailyRange|'no_history'|null>=Array(batch.length).fill(null)
  let next=0
  await Promise.all(Array.from({length:CONCURRENCY},async()=>{
   while(next<batch.length){const index=next++;ranges[index]=await readRange(batch[index].code)}
  }))
  const missing=ranges.filter(range=>!range).length
  // Halted stocks answer 'no_history' and often sit together, so only real read failures count.
  if(batch.length>=5&&missing>batch.length/2)throw Error('일별 시세 조회 실패')
  batch.forEach((stock,index)=>{
   const range=ranges[index]
   if(range&&range!=='no_history'&&range.averagePct<LIVE_MAX_DAILY_RANGE_PCT&&affordable(range.previousClose)&&range.turnover>=MIN_TURNOVER_WON)
    build!.stocks.push({...stock,turnover:range.turnover})
  })
  build={...build,unverified:build.unverified+missing,pending:build.pending.slice(batch.length)}
  if(build.pending.length){await save({list,build});return 'building'}
  if(build.unverified>build.total*MAX_UNVERIFIED_SHARE){
   await save({list,error:'일별 시세를 확인하지 못한 종목이 많아 새 목록을 사용하지 않습니다'})
   return 'failed'
  }
  const {pending:_done,...complete}=build
  await save({list:{...complete,stocks:complete.stocks.sort((a,b)=>b.turnover-a.turnover)}})
  return 'ready'
 }catch(error){
  await save({list,build,error:(error instanceof Error?error.message:'종목 목록 작성 실패').slice(0,120)}).catch(()=>{})
  return 'failed'
 }
}

/** Usually active stocks take most slots every scan; the quieter ones rotate through the rest. */
export function pickUniverse(stocks:UniverseStock[],turn:number,size:number):UniverseStock[]{
 const rotate=(list:UniverseStock[],count:number)=>{
  const offset=(turn*count)%Math.max(list.length,1)
  return [...list.slice(offset),...list.slice(0,offset)].slice(0,count)
 }
 const active=stocks.filter(stock=>stock.turnover>=ACTIVE_TURNOVER_WON)
 const quiet=stocks.filter(stock=>stock.turnover<ACTIVE_TURNOVER_WON)
 const quietSlots=Math.min(quiet.length,Math.max(size-active.length,Math.ceil(size/4)))
 return [...rotate(active,size-quietSlots),...rotate(quiet,quietSlots)]
}
