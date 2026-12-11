CREATE TABLE IF NOT EXISTS apns_sandbox_runs (
  run_id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  result TEXT
);
