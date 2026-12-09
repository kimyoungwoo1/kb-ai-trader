// Wrangler CLI prints text, not JSON. Parse only an explicitly 100%-active
// deployment. Never guess a version from a stale history entry.
export function parseActiveVersion(output){
  const text=String(output||'').replace(/\u001b\[[0-9;]*m/g,'')
  const versions=[...text.matchAll(/Version\(s\):\s*\(100%\)\s*([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/gi)]
    .map(match=>match[1].toLowerCase())
  if(versions.length!==1)throw Error('Wrangler 현재 운영 버전 확인 실패 · 정확히 한 개의 100% 버전 필요')
  return versions[0]
}

// The management API returns deployments with explicit timestamps and weights.
// Reject missing, ambiguous or split traffic instead of selecting a history row.
export function parseActiveDeployment(result){
 const rows=result?.deployments
 if(!Array.isArray(rows)||!rows.length||rows.some(row=>!Number.isFinite(Date.parse(row?.created_on))))
  throw Error('Cloudflare 운영 배포 목록 검증 실패')
 const sorted=[...rows].sort((a,b)=>Date.parse(b.created_on)-Date.parse(a.created_on))
 if(sorted.length>1&&Date.parse(sorted[0].created_on)===Date.parse(sorted[1].created_on))
  throw Error('Cloudflare 최신 배포 시각 중복 · 운영 버전 확인 불가')
 const versions=sorted[0].versions
 if(!Array.isArray(versions)||versions.length!==1||versions[0]?.percentage!==100||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(versions[0]?.version_id??''))
  throw Error('Cloudflare 운영 버전 확인 실패 · 정확히 한 개의 100% 버전 필요')
 return {...versions[0],version_id:versions[0].version_id.toLowerCase()}
}
