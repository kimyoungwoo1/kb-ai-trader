import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
const output=await build({entryPoints:['worker/src/dailyRange.ts'],bundle:true,platform:'node',format:'esm',write:false})
const {parseDailyRange,entryRangeDecision,isPriceSuspect,checkDailyRange,readDailyRange}=await import('data:text/javascript;base64,'+Buffer.from(output.outputFiles[0].contents).toString('base64'))
const now=new Date('2026-12-23T02:00:00Z')
const day=offset=>new Date(Date.parse('2026-12-22T00:00:00Z')-offset*86400_000).toISOString().slice(0,10).replaceAll('-','')
const series=(count,high,low,close=10000)=>Array.from({length:count},(_,i)=>[day(count-1-i),close,high,low,close])
const xml=rows=>rows.map(row=>`<item data="${row.join('|')}|500" />`).join('\n')

test('averages the last 20 completed sessions and ignores the current one',()=>{
 const range=parseDailyRange(xml([...series(30,10100,9900),['20261223',10000,13000,7000,10000]]),now)
 assert.ok(Math.abs(range.averagePct-(10100/9900-1)*100)<1e-9)
 assert.equal(range.previousClose,10000)
 assert.equal(range.turnover,5_000_000)
 assert.equal(entryRangeDecision(10000,range),'pass')
})
test('an overnight gap counts toward the range',()=>{
 const rows=series(21,10000,10000)
 rows[20]=[rows[20][0],11000,11000,11000,11000]
 assert.ok(Math.abs(parseDailyRange(xml(rows),now).averagePct-0.5)<1e-9)
})
test('short, halted, unordered or old histories are not verified',()=>{
 assert.equal(parseDailyRange(xml(series(20,10100,9900)),now),null)
 const halted=series(21,10100,9900);halted[10]=[halted[10][0],0,0,0,10000]
 assert.equal(parseDailyRange(xml(halted),now),null)
 const unordered=series(21,10100,9900);[unordered[3],unordered[4]]=[unordered[4],unordered[3]]
 assert.equal(parseDailyRange(xml(unordered),now),null)
 assert.equal(parseDailyRange(xml(series(21,10100,9900)),new Date('2027-02-01T02:00:00Z')),null)
 assert.equal(parseDailyRange('',now),null)
 assert.equal(entryRangeDecision(10000,null),'range_unverified')
})
test('4% is excluded and prices beyond the daily limit are suspect',()=>{
 assert.equal(entryRangeDecision(10000,{averagePct:4,previousClose:10000}),'range_too_wide')
 assert.equal(entryRangeDecision(10000,{averagePct:3.99,previousClose:10000}),'pass')
 assert.equal(isPriceSuspect(13000,{averagePct:2,previousClose:10000}),false)
 assert.equal(isPriceSuspect(7000,{averagePct:2,previousClose:10000}),false)
 // The recorded paper fill that prompted this check.
 assert.equal(isPriceSuspect(50550,{averagePct:2,previousClose:13380}),true)
})
test('a halted stock is told apart from an unreachable source',async ctx=>{
 let reply
 ctx.mock.method(globalThis,'fetch',async()=>reply())
 const halted=xml(series(30,0,0).map(row=>[row[0],0,0,0,4080]))
 reply=()=>new Response(halted)
 assert.equal(await checkDailyRange('377460',now),'no_history')
 assert.equal(await readDailyRange('377460',now),null)
 for(const down of [()=>new Response('blocked',{status:403}),()=>new Response('<html></html>'),()=>{throw new TypeError('down')}]){
  reply=down
  assert.equal(await checkDailyRange('377460',now),null)
 }
})
