-- Independent, explicit-only PAPER trading backups. No real securities data/orders.
CREATE TABLE IF NOT EXISTS paper_backup_head (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS paper_backup_history (
  revision INTEGER PRIMARY KEY,
  updated_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paper_backup_updated ON paper_backup_history(updated_at);

-- One active browser/device executes the automatic paper trading loop at a time.
CREATE TABLE IF NOT EXISTS paper_trade_lease (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 owner TEXT NOT NULL,
 lease_until INTEGER NOT NULL
);

-- Server-owned paper account. The browser backup is not modified during migration.
CREATE TABLE IF NOT EXISTS server_paper_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('running','stopped')),
  cycle_slot INTEGER NOT NULL DEFAULT -1,
  busy_until INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  last_error TEXT
);

-- Cron invocation audit only; it never changes the trading ledger.
CREATE TABLE IF NOT EXISTS server_paper_cron_runs (
 slot INTEGER PRIMARY KEY,
 started_at TEXT NOT NULL,
 finished_at TEXT NOT NULL,
 result TEXT NOT NULL,
 message TEXT NOT NULL,
 scanned INTEGER NOT NULL DEFAULT 0,
 filled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_server_paper_cron_result_slot ON server_paper_cron_runs(result,slot DESC);

-- User-owned notification inbox; independent of trading account writes.
CREATE TABLE IF NOT EXISTS paper_notifications (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 event_key TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL,
 title TEXT NOT NULL,
 body TEXT NOT NULL,
 created_at TEXT NOT NULL,
 read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_paper_notifications_created ON paper_notifications(id DESC);
CREATE TABLE IF NOT EXISTS paper_push_subscriptions (
 endpoint TEXT PRIMARY KEY,
 subscription_json TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);

-- Global push preferences for this single-user private dashboard.
CREATE TABLE IF NOT EXISTS paper_notification_settings (
 id INTEGER PRIMARY KEY CHECK(id=1),
 settings_json TEXT NOT NULL,
 updated_at TEXT NOT NULL
);

-- Separate real-money trial readiness log; does NOT place brokerage orders.
CREATE TABLE IF NOT EXISTS live_trial_settings (
 id INTEGER PRIMARY KEY CHECK(id=1),
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled=0),
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS live_trial_candidates (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 trading_day TEXT NOT NULL UNIQUE,
 event_id TEXT NOT NULL UNIQUE,
 code TEXT NOT NULL,
 name TEXT NOT NULL,
 side TEXT NOT NULL CHECK(side='BUY'),
 quantity INTEGER NOT NULL CHECK(quantity>0),
 limit_price INTEGER NOT NULL CHECK(limit_price>0),
 notional INTEGER NOT NULL CHECK(notional<=50000),
 reason TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status='DRY_RUN_ONLY'),
 created_at TEXT NOT NULL
);

-- Future live-order journal is intentionally inert; no live order route exists.
-- One BUY reservation per day, no duplicated logical order ID, no implicit retry.
CREATE TABLE IF NOT EXISTS live_trial_activity (event_id TEXT PRIMARY KEY, code TEXT NOT NULL, side TEXT NOT NULL, decision TEXT NOT NULL, checked_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_live_trial_activity_checked ON live_trial_activity(checked_at DESC, event_id DESC);

CREATE TABLE IF NOT EXISTS live_order_journal (
 id TEXT PRIMARY KEY,
 trading_day TEXT NOT NULL,
 code TEXT NOT NULL,
 side TEXT NOT NULL CHECK(side IN ('BUY','SELL')),
 quantity INTEGER NOT NULL CHECK(quantity>0),
 limit_price INTEGER NOT NULL CHECK(limit_price>0),
 reserved_won INTEGER NOT NULL CHECK(reserved_won>=0 AND reserved_won<=50000),
 state TEXT NOT NULL CHECK(state IN ('RESERVED','SENDING','UNKNOWN','ACCEPTED','PARTIAL','FILLED','REJECTED','CANCEL_REQUESTED','CANCELED')),
 broker_order_id TEXT UNIQUE,
 filled_quantity INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 write_diagnostic TEXT,
 retry_exempt INTEGER NOT NULL DEFAULT 0 CHECK(retry_exempt IN (0,1) AND (retry_exempt=0 OR (side='BUY' AND state='REJECTED' AND broker_order_id IS NULL AND filled_quantity=0)))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_live_order_one_blocking_buy_per_code_day_v3 ON live_order_journal(trading_day,code) WHERE side='BUY' AND retry_exempt=0 AND (state<>'CANCELED' OR filled_quantity>0);

-- Independent hard-off switch for future real-money pilot; existing
-- live_trial_settings remains hard-locked to preserve previous behavior.
CREATE TABLE IF NOT EXISTS live_execution_gate (
 id INTEGER PRIMARY KEY CHECK(id=1),
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 trading_day TEXT,
 updated_at TEXT NOT NULL
);

-- Irrevocable one-time broker cancellation claim. Never delete to "retry".
CREATE TABLE IF NOT EXISTS live_cancel_journal (
 order_id TEXT PRIMARY KEY,
 broker_order_id TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('CLAIMED','ACKNOWLEDGED','UNKNOWN','REJECTED')),
 cancel_order_no TEXT UNIQUE,
 claimed_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_account_display_snapshot (scope TEXT NOT NULL,item TEXT NOT NULL,checked_at TEXT NOT NULL,nonce TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,item));
CREATE TABLE IF NOT EXISTS dart_scan_progress (slot TEXT PRIMARY KEY, window_range TEXT NOT NULL, scan_started_at INTEGER NOT NULL, payload TEXT);

CREATE TABLE IF NOT EXISTS kb_oauth_issue_lease (scope TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kb_oauth_issue_log (id INTEGER PRIMARY KEY CHECK(id=1),day TEXT NOT NULL,issued_at TEXT,failures INTEGER NOT NULL DEFAULT 0,failed_at TEXT,reason TEXT);

-- Latest market scan that supplies live buy candidates. Holds no trades.
CREATE TABLE IF NOT EXISTS live_market_scan (id INTEGER PRIMARY KEY CHECK(id=1), cycle_slot INTEGER NOT NULL DEFAULT -1, busy_until INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, state_json TEXT NOT NULL);
-- Stocks the live rules could buy at all, rebuilt outside market hours.
CREATE TABLE IF NOT EXISTS live_universe (id INTEGER PRIMARY KEY CHECK(id=1), busy_until INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, state_json TEXT NOT NULL);

-- One row per minute of the order watch (stop loss, fills, cancels). The candidate search logs to server_paper_cron_runs.
CREATE TABLE IF NOT EXISTS live_order_watch_runs (slot INTEGER PRIMARY KEY, finished_at TEXT NOT NULL, held INTEGER NOT NULL, failed INTEGER NOT NULL, reason TEXT);

-- Dashboard sign-in. The authenticator secret is encrypted; the recovery code and sessions are hashes.
CREATE TABLE IF NOT EXISTS login_mfa (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT, pending TEXT, pending_at INTEGER NOT NULL DEFAULT 0, recovery_hash TEXT, last_step INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS login_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, started_at INTEGER NOT NULL, tries INTEGER NOT NULL);
