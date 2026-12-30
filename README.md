# kb-ai-trader
KB Securities AI Swing Trading

## Live trading

During KRX regular hours the one Cron trigger starts two tasks side by side
every minute (`worker/src/scheduledRuns.ts`), so a slow search cannot delay the
watch. They share that run's CPU limit: the Free plan has no trigger to spare.
Each one sends a notice when the other stops leaving records.

**Order watch** (`runOrderWatch`, log `live_order_watch_runs`): exits, then fill
confirmation, then cancels of orders open for five minutes. The same trigger also
runs the token, buyable-list and closing jobs.

**Candidate search** (`runCandidateSearch`, log `server_paper_cron_runs`): market
scan, then entries.

1. **Exits** (`runLiveExits`): checks every automatically bought holding for the
   +5% target, -3% stop and 15-day limit. It reads only the live order journal,
   so a slow or failed market scan cannot delay a sale.
2. **Market scan** (`runMarketScan`): every five minutes, screens 14 stocks
   from the buyable list and stores the ones that may be bought in `live_market_scan`.
3. **Entries** (`runLiveEntries`): buys a candidate when a later quote crosses
   its trigger, within the pilot limits and the 20-day price-range rule.

The buyable list (`buildLiveUniverse`, table `live_universe`) is rebuilt on
weekdays from 08:00 KST, with 15:36-15:59 as a second chance. It keeps stocks
that fit the buy limit, pass the 20-day range rule and usually trade 1bn KRW or
more a day. Without a recent list the scan falls back to affordable stocks from
the foreign and institutional flow ranking.

The buy limit is `LIVE_BUY_LIMIT_WON` in `src/livePilotLimits.ts`; its comment
lists what else a limit above 50,000 KRW needs.

Nothing is scanned or ordered while live trading is locked.

## Signing in

The password (`DASHBOARD_API_KEY`) only opens the sign-in; it is not accepted as
an API token. After it, a code from an authenticator app is required
(`worker/src/login.ts`). The first sign-in enrols the app and shows one recovery
code, which enrols a new app if the phone is lost.

- Every `/api/` route needs a session except those in `openRoutes` in
  `worker/src/index.ts`. The Cron calls the routes internally and needs none.
- Sessions last 12 hours. Changing the password ends all of them.
- Per 15 minutes: five wrong passwords or codes per address, ten wrong codes in total.
- Screens call the server only through `src/api.ts`.

Locked out without the recovery code: in the Cloudflare dashboard open the
`kb-ai-trader-paper` D1 database, run the lines below in its console, and sign in
again to enrol from the start. Do it right away, because until then the password
alone is enough to enrol.

```sql
DELETE FROM login_mfa;
DELETE FROM login_sessions;
DELETE FROM login_attempts;
```

## Retired paper trading

Paper trading was removed. Its records stay in D1 (`server_paper_state`,
`paper_backup_head`, `paper_backup_history`) and no code reads or writes them.
Tables named `paper_notifications`, `paper_push_subscriptions`,
`paper_notification_settings` and `server_paper_cron_runs` are still in use for
notifications and the Cron log; the D1 binding is still called `PAPER_DB`.

## Deploying

Merging to `main` deploys to production. See `CLOUDFLARE_BUILD.md` and
`DEPLOYMENT_SAFETY.md`. **Do not use raw `wrangler deploy`**: it may remove the
inherited Secret bindings.

## Validation

Run `npm run build` and the test command in
`.github/workflows/frontend-validation.yml`.
