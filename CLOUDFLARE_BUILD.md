# Main-only Cloudflare Workers Builds

The production branch is main; preview branch builds are disabled.
Build root: worker
Build command: cd .. && npm install --no-audit --no-fund
Deploy command: cd .. && node scripts/deploy-verified-production.mjs --live-pilot-50000 --market-egress --api-token-auth

Build-only environment: NODE_VERSION (22.16.0 or compatible newer 22.x), CLOUDFLARE_ACCOUNT_ID, KB_LIVE_PILOT_CONFIRM (실계좌 5만원 시험배포 승인), and a valid CLOUDFLARE_API_TOKEN supplied by the build environment. If the selected build token is not exposed to the custom deploy script, add the token as an encrypted build secret, never a runtime binding or repository file. Do not log token values.

The verified deployment checks active bindings and D1, runs regression tests and builds, uploads an isolated version, checks real KB read-only holdings/valuation, then switches traffic and confirms version identity and schedules. Existing live approvals are preserved only for the same pilot and D1; deployment does not grant new order approval. No generic Wrangler deploy fallback. If the first build fails, inspect the build log; do not bypass verification.

The previous feature branch is retained as historical reference. The daily buy limit, unknown order handling, scan cadence, and Market Egress configuration are unchanged by branch consolidation.
