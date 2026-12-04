CREATE TABLE IF NOT EXISTS wechat_login_links (
  app_id TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app_id, subject_hash),
  UNIQUE (app_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_wechat_login_links_user ON wechat_login_links(user_id);

CREATE TABLE IF NOT EXISTS wechat_login_requests (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  app_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wechat_login_requests_expiry ON wechat_login_requests(expires_at);

CREATE TABLE IF NOT EXISTS wechat_login_pending (
  token_hash TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wechat_login_pending_expiry ON wechat_login_pending(expires_at);

CREATE TABLE IF NOT EXISTS wechat_login_rate_windows (
  bucket_hash TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wechat_login_rate_expiry ON wechat_login_rate_windows(expires_at);
