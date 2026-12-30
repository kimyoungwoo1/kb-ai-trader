import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {build} from 'esbuild'
const output=await build({entryPoints:['worker/src/liveUniverse.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {buildLiveUniverse,readLiveUniverse,readUniverseStatus,isUniverseBuildTime,pickUniverse}=
 await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const open8=new Date('2026-12-22T23:00:00Z') // Wednesday 08:00 KST
const at=(minutes,base=open8)=>new Date(base.getTime()+minutes*60_000)
function makeDb(){
 const sql=new DatabaseSync(':memory:')
 sql.exec(readFileSync('worker/schema-paper.sql','utf8'))
 const statement=(text,params=[])=>({
  bind:(...values)=>statement(text,values),
  first:async()=>sql.prepare(text).get(...params)??null,
  run:async()=>({meta:{changes:Number(sql.prepare(text).run(...params).changes)}}),
 })
 return {sql,prepare:text=>statement(text)}
}
const code=index=>String(index+1).padStart(6,'0')
const market=(count,overrides={})=>async(path,body)=>{
 assert.equal(path,'/api/market/discover');assert.deepEqual(body,{universe:true})
 return {success:true,candidates:Array.from({length:count},(_,i)=>({code:code(i),name:'종목'+i,close:10000,...overrides[i]}))}
}
const calm={averagePct:2,previousClose:10000,turnover:5_000_000_000}

test('builds only on trading days before the open and after the close',()=>{
 for(const [text,expected] of [['2026-12-22T22:59:00Z',false],['2026-12-22T23:00:00Z',true],['2026-12-22T23:59:00Z',true],
  ['2026-12-23T00:00:00Z',false],['2026-12-23T06:35:00Z',false],['2026-12-23T06:36:00Z',true],['2026-12-23T07:00:00Z',false],
  ['2026-12-25T23:10:00Z',false],['2026-12-27T23:10:00Z',true],
  // Closed on 12-31 and 01-01; the late open of 01-04 still needs its list.
  ['2026-12-30T23:10:00Z',false],['2026-12-31T06:40:00Z',false],['2026-12-31T23:10:00Z',false],['2027-01-03T23:10:00Z',true]])
  assert.equal(isUniverseBuildTime(new Date(text)),expected,text)
})
test('checks every affordable stock in batches and keeps only buyable ones',async()=>{
 const db=makeDb(),read=[]
 const post=market(90,{0:{close:60000},1:{close:49600}})
 const range=async item=>{read.push(item)
  return {[code(2)]:{...calm,averagePct:4},[code(3)]:{...calm,turnover:999_999_999},[code(4)]:{...calm,previousClose:49900},[code(5)]:null}[item]??
   (item===code(2)||item===code(5)?null:{...calm,turnover:item===code(6)?9e9:calm.turnover})}
 assert.equal(await buildLiveUniverse(db,post,open8,range),'building')
 assert.equal(read.length,40)
 assert.equal(await readLiveUniverse(db,open8),null)
 assert.equal(await buildLiveUniverse(db,post,at(1),range),'building')
 assert.equal(await buildLiveUniverse(db,post,at(2),range),'ready')
 assert.equal(new Set(read).size,88);assert.equal(read.length,88)
 const list=await readLiveUniverse(db,at(2))
 assert.equal(list.length,84);assert.equal(list[0].code,code(6))
 for(const index of [0,1,2,3,4,5])assert.ok(!list.some(item=>item.code===code(index)),String(index))
 assert.equal(await buildLiveUniverse(db,post,at(3),range),'current')
 assert.deepEqual(await readUniverseStatus(db,at(3)),{date:'2026-12-23',count:84,total:90,ready:true,building:false,error:null})
})
test('a source outage keeps the previous list and repeats the same batch',async()=>{
 const db=makeDb()
 assert.equal(await buildLiveUniverse(db,market(10),open8,async()=>calm),'ready')
 const nextDay=at(24*60)
 assert.equal(await buildLiveUniverse(db,market(10),nextDay,async()=>null),'failed')
 assert.equal((await readLiveUniverse(db,nextDay)).length,10)
 assert.match((await readUniverseStatus(db,nextDay)).error,/일별 시세/)
 assert.equal(await buildLiveUniverse(db,market(10),at(1,nextDay),async()=>calm),'ready')
 assert.equal((await readUniverseStatus(db,nextDay)).error,null)
})
test('a list with too many unverified stocks is not published, and old lists expire',async()=>{
 const db=makeDb()
 let index=0
 assert.equal(await buildLiveUniverse(db,market(20),open8,async()=>index++%4===0?null:calm),'failed')
 assert.equal(await readLiveUniverse(db,open8),null)
 assert.equal(await buildLiveUniverse(db,market(20),at(1),async()=>calm),'ready')
 assert.equal((await readLiveUniverse(db,at(5*24*60))).length,20)
 assert.equal(await readLiveUniverse(db,at(6*24*60+60)),null)
})
test('a cluster of halted stocks is skipped instead of being mistaken for an outage',async()=>{
 const db=makeDb()
 const range=async item=>Number(item)<=30?'no_history':calm
 assert.equal(await buildLiveUniverse(db,market(40),open8,range),'ready')
 assert.equal((await readLiveUniverse(db,open8)).length,10)
})
test('two runs never build at the same time',async()=>{
 const db=makeDb()
 const both=await Promise.all([buildLiveUniverse(db,market(90),open8,async()=>calm),buildLiveUniverse(db,market(90),open8,async()=>calm)])
 assert.deepEqual(both.sort(),['building','busy'])
})
test('active stocks are scanned every time while quieter ones rotate',()=>{
 const stocks=[...Array.from({length:5},(_,i)=>({code:'A'+i,name:'',turnover:5e9})),...Array.from({length:7},(_,i)=>({code:'Q'+i,name:'',turnover:2e9}))]
 const seen=new Set()
 for(let turn=0;turn<4;turn++){
  const picked=pickUniverse(stocks,turn,7).map(item=>item.code)
  assert.equal(new Set(picked).size,7)
  assert.equal(picked.filter(item=>item[0]==='A').length,5)
  picked.forEach(item=>seen.add(item))
 }
 assert.equal(seen.size,12)
 assert.equal(pickUniverse(stocks.slice(0,3),9,7).length,3)
 const many=Array.from({length:20},(_,i)=>({code:'A'+i,name:'',turnover:5e9}))
 assert.equal(new Set([0,1,2].flatMap(turn=>pickUniverse(many,turn,7).map(item=>item.code))).size,20)
})
