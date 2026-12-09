import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'

const code=readFileSync('scripts/deploy-verified-production.mjs','utf8')

test('isolated Worker version must pass real KB holdings and valuation before traffic switch',()=>{
 const before=code.indexOf("await probeVersion(previewOrigin,probeKey,'신규 버전 사전 검사')")
 const switching=code.indexOf("switched=true")
 assert.ok(before>=0,'Missing KB pre-deploy validation')
 assert.ok(switching>before,'Production traffic switched before KB validation')
 assert.match(code,/body\?\.checks\?\.holdings\?\.success===true\s*&&\s*body\?\.checks\?\.valuation\?\.success===true/)
})
test('production verification is structural; no second KB OAuth probe after traffic switch',()=>{
 assert.ok(code.includes("await probeVersion(domain,probeKey,'운영 전환 후 구조 재검사',{checkAccount:false})"))
 assert.ok(code.includes("if(!checkAccount){"))
 const first=code.indexOf("if(!checkAccount){")
 const kbCall=code.indexOf("origin+'/api/deploy/verify'",first)
 assert.ok(kbCall>first)
 assert.ok(code.indexOf('return',first)<kbCall,'Structural verification must return before the KB account call')
})
test('post-deploy version identity and automatic rollback verification remain enabled',()=>{
 assert.match(code,/ensure\(activeAfter===createdId/)
 assert.match(code,/ensure\(restored===rollbackVersion/)
})

test('transient KB gateway failures allow longer verification on the same version',()=>{
 assert.match(code,/gatewayBackoff=\[10_000,20_000,40_000,60_000,90_000\]/)
 assert.match(code,/maxAttempts=checkAccount\?gatewayBackoff\.length\+1:5/)
 assert.match(code,/error\?\.gatewayIssue\?maxAttempts:5/)
 assert.doesNotMatch(code,/gatewayIssue&&attempt>=3/)
})

test('deployment inherits secrets from verified active version, never a retired historical UUID',()=>{
 assert.doesNotMatch(code,/\bknownGood\b|dafe0360-d736-4bf2-8a82-eb4ed03e48a4/)
 assert.match(code,/rollbackVersion=active\.version_id/)
 assert.match(code,/const live=await api\(root\+'\/workers\/workers\/'\+workerId\+'\/versions\/'\+rollbackVersion\)/)
 assert.match(code,/verifyVersion\(live,'현재 운영 버전'\)/)
 assert.match(code,/required\)\.map\(name=>\(\{name,type:'inherit',version_id:rollbackVersion\}\)\)/)
 assert.match(code,/ensure\(currentVersion===rollbackVersion/)
 assert.match(code,/ensure\(activeAfter===createdId/)
})

test('explicit API-token mode fails before any network or Wrangler lookup for empty credentials',()=>{
 const result=spawnSync(process.execPath,['scripts/deploy-verified-production.mjs','--api-token-auth'],{
  env:{...process.env,CLOUDFLARE_API_TOKEN:' ',CLOUDFLARE_ACCOUNT_ID:'0123456789abcdef0123456789abcdef'},encoding:'utf8',timeout:5000
 })
 assert.equal(result.status,1)
 assert.match(result.stderr,/Cloudflare API 토큰이 비어 있습니다/)
 assert.doesNotMatch(result.stdout+result.stderr,/Wrangler 인증 토큰 조회|1\/7 운영 버전/)
})

test('post-switch verification and rollback reuse the management API without Wrangler',()=>{
 assert.match(code,/const activeApiVersion=async\(\)=>parseActiveDeployment\(await api\(deploymentUrl\(\)\)\)\.version_id/)
 assert.match(code,/const activeAfter=await confirmApiVersion\(candidateVersion,rollbackVersion\)/)
 assert.match(code,/else if\(now!==candidateVersion\)/)
 assert.match(code,/try\{await deployVersion\(rollbackVersion\)\}/)
 assert.match(code,/const restored=await confirmApiVersion\(rollbackVersion,candidateVersion\)/)
 assert.doesNotMatch(code,/\['wrangler','(?:deployments','status|rollback)'/)
 const confirm=code.slice(code.indexOf('async function confirmApiVersion'),code.indexOf('async function readProductionHealth'))
 assert.doesNotMatch(confirm,/deployVersion\(|method:'POST'/)
})
