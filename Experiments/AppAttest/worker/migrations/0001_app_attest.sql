-- Isolated App Attest proof of concept. Not shared with the monitoring POC.

-- One-time challenges. Challenge bytes are not secret, but each may be consumed once.
CREATE TABLE attest_challenges (
  challenge_id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('attest', 'assert')),
  -- Assertion challenges are bound to the installation that requested them.
  installation_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE INDEX attest_challenges_expiry ON attest_challenges (expires_at);

-- Anonymous installation registrations. No user account, device name or APNs token.
CREATE TABLE installations (
  installation_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('development', 'production')),
  sign_count INTEGER NOT NULL DEFAULT 0,
  -- SHA-256 of the bearer credential. The credential itself is never stored.
  credential_hash TEXT NOT NULL UNIQUE,
  -- Apple's App Attest receipt, kept for a possible later fraud-metric check.
  receipt TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
