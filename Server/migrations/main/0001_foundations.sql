-- NextSeason V2 main database, Phase 1 foundations (Issue #24).
-- Design: phase1-design Draft 2. Logical schema: Phase 0 spec §9.1.
-- Rules: every mutation goes through guardedBatch (src/db/guarded.ts).
-- Identifiers that queue messages or other databases refer to are random
-- UUIDs, never AUTOINCREMENT, so a restore can't make an old reference
-- address a different row. events.seq is the exception (cursor order) and is
-- always paired with the journal epoch.

CREATE TABLE config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- One row per in-progress guarded batch. Inserted and deleted inside the same
-- batch, so the table is empty in steady state.
CREATE TABLE write_guards (
  guard_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- identity
CREATE TABLE installations (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN
    ('active','provisional','reset','suspended','deleted','quarantined')),
  class TEXT CHECK (class IN
    ('development','testflight','sandbox_store_build','store','provisional')),
  attestation_state TEXT,
  environment TEXT NOT NULL,
  challenge_id TEXT UNIQUE,
  key_id TEXT UNIQUE,
  public_key BLOB,
  receipt BLOB,
  validation_category INTEGER,
  bundle_version TEXT,
  credential_verifier TEXT,
  pending_verifier TEXT,
  pending_verifier_expires_at INTEGER,
  credential_generation INTEGER NOT NULL DEFAULT 1,
  write_attempt TEXT,
  provisional_expires_at INTEGER,
  provisional_renewed_at INTEGER,
  country TEXT,
  country_baseline_seq INTEGER,
  current_revision INTEGER NOT NULL DEFAULT 0,
  snapshot_hash TEXT,
  pending_snapshot TEXT,
  created_at INTEGER NOT NULL,
  last_contact_at INTEGER NOT NULL,
  token_lost_at INTEGER
) STRICT;
CREATE INDEX installations_provisional ON installations (provisional_expires_at)
  WHERE status = 'provisional';
CREATE INDEX installations_contact ON installations (last_contact_at);
CREATE INDEX installations_status ON installations (status, last_contact_at);

CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register','upgrade')),
  environment TEXT NOT NULL,
  installation_id TEXT REFERENCES installations(id) ON DELETE CASCADE,
  challenge BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by TEXT
) STRICT;
CREATE INDEX challenges_expiry ON challenges (expires_at);

-- token_version: random 128-bit hex, compared only for equality (design §2.4).
CREATE TABLE apns_tokens (
  installation_id TEXT PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_version TEXT NOT NULL UNIQUE,
  authorization_status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  disabled_version TEXT
) STRICT;

-- ---------------------------------------------------------- entitlements
CREATE TABLE sub_transactions (
  transaction_id TEXT PRIMARY KEY,
  original_transaction_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  product_id TEXT NOT NULL,
  purchase_date INTEGER NOT NULL,
  expires_date INTEGER,
  expires_signed_at INTEGER,
  revocation_date INTEGER,
  revocation_signed_at INTEGER,
  reversal_signed_at INTEGER,
  is_upgraded INTEGER NOT NULL DEFAULT 0,
  first_seen_signed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sub_transactions_original ON sub_transactions (original_transaction_id);

CREATE TABLE sub_renewal (
  original_transaction_id TEXT PRIMARY KEY,
  auto_renew_status INTEGER,
  expiration_intent INTEGER,
  is_in_billing_retry INTEGER,
  grace_period_expires_date INTEGER,
  signed_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('notification','api'))
) STRICT;

CREATE TABLE sub_status (
  original_transaction_id TEXT PRIMARY KEY,
  status INTEGER NOT NULL CHECK (status BETWEEN 1 AND 5),
  status_signed_at INTEGER NOT NULL,
  last_transaction_id TEXT NOT NULL,
  confirmed_inactive_at INTEGER
) STRICT;

CREATE TABLE entitlement_links (
  entitlement_kind TEXT NOT NULL CHECK (entitlement_kind IN ('subscription','complimentary')),
  entitlement_id TEXT NOT NULL,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  app_transaction_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('effective','displaced')),
  linked_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  flagged INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entitlement_kind, entitlement_id, installation_id)
) STRICT;
CREATE INDEX entitlement_links_installation ON entitlement_links (installation_id);
CREATE INDEX entitlement_links_effective ON entitlement_links
  (entitlement_kind, entitlement_id, last_seen_at) WHERE state = 'effective';

CREATE TABLE entitlement_counters (
  entitlement_kind TEXT NOT NULL,
  entitlement_id TEXT NOT NULL,
  displacements_7d_json TEXT NOT NULL DEFAULT '[]',
  uncertain_since INTEGER,
  PRIMARY KEY (entitlement_kind, entitlement_id)
) STRICT;

CREATE TABLE complimentary_claims (
  id TEXT PRIMARY KEY,
  backend TEXT NOT NULL,
  app_transaction_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')),
  claim_code TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE (backend, app_transaction_id)
) STRICT;

CREATE TABLE appstore_notifications (
  notification_uuid TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;
CREATE INDEX appstore_notifications_received ON appstore_notifications (received_at);

-- ------------------------------------------------------------- watchlists
CREATE TABLE shows (
  id INTEGER PRIMARY KEY,                -- TVMaze ID
  validation TEXT NOT NULL CHECK (validation IN ('pending','valid','invalid')),
  definitive_404s INTEGER NOT NULL DEFAULT 0,
  first_404_at INTEGER,
  created_at INTEGER NOT NULL,
  validated_at INTEGER
) STRICT;
CREATE INDEX shows_pending ON shows (created_at) WHERE validation = 'pending';

CREATE TABLE show_mappings (
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_id)
) STRICT;
CREATE INDEX show_mappings_show ON show_mappings (show_id, provider);

CREATE TABLE watchlist_associations (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  show_id INTEGER NOT NULL REFERENCES shows(id),
  state TEXT NOT NULL CHECK (state IN ('active','paused')),
  added_at INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  baseline_seq INTEGER NOT NULL,
  effective_monitoring INTEGER NOT NULL DEFAULT 0,
  needs_fresh_state INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (installation_id, show_id)
) STRICT;
CREATE INDEX watchlist_by_show ON watchlist_associations (show_id)
  WHERE effective_monitoring = 1;

-- --------------------------------------------- provider state and events
-- Last-known-good normalized state. Replaced only by a complete observation
-- with observed_version >= the stored one.
CREATE TABLE provider_snapshots (
  show_id INTEGER NOT NULL REFERENCES shows(id),
  provider TEXT NOT NULL,
  scope TEXT NOT NULL,                    -- '' for global, or a country code
  observed_version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  last_good_at INTEGER NOT NULL,
  last_checked_at INTEGER NOT NULL,
  last_error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 1,    -- bumped on every applied snapshot (F5)
  snapshot_hash TEXT NOT NULL,            -- SHA-256 of snapshot_json
  write_guard TEXT,
  PRIMARY KEY (show_id, provider, scope)
) STRICT;

-- Shared semantic events, retained indefinitely by default (#18).
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  show_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  country TEXT,
  payload_json TEXT NOT NULL,
  detected_at INTEGER NOT NULL,
  created_guard TEXT NOT NULL
) STRICT;
CREATE INDEX events_show ON events (show_id, seq);

-- Delivery storage for #27. Completed deliveries 90 days, attempts 30 days.
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  token_version TEXT,
  state TEXT NOT NULL CHECK (state IN
    ('pending','sending','accepted','failed','suppressed','expired')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (event_seq, installation_id)
) STRICT;
CREATE INDEX deliveries_installation ON deliveries (installation_id);
CREATE INDEX deliveries_retention ON deliveries (updated_at)
  WHERE state IN ('accepted','failed','suppressed','expired');

CREATE TABLE delivery_attempts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT,
  status_code INTEGER,
  reason TEXT,
  apns_id TEXT
) STRICT;
CREATE INDEX delivery_attempts_delivery ON delivery_attempts (delivery_id);
CREATE INDEX delivery_attempts_retention ON delivery_attempts (started_at);

-- Compact record kept after detailed deliveries are purged.
CREATE TABLE delivery_summaries (
  event_seq INTEGER PRIMARY KEY,
  accepted INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  other INTEGER NOT NULL DEFAULT 0
) STRICT;

-- ----------------------------------------------------- durable dispatch
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('pending','leased','enqueued','done','dead','parked')),
  dispatch_id TEXT,                       -- current dispatch attempt (F4)
  run_owner TEXT,                         -- execution claim (F6)
  run_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  sweeps INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  enqueued_at INTEGER,
  expected_by INTEGER,
  last_activity_at INTEGER,
  done_at INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, ref_key)
) STRICT;
CREATE INDEX outbox_due ON outbox (created_at)
  WHERE state IN ('pending','leased');
CREATE INDEX outbox_pending ON outbox (next_attempt_at) WHERE state = 'pending';
CREATE INDEX outbox_leased ON outbox (lease_until) WHERE state = 'leased';
CREATE INDEX outbox_inflight ON outbox (expected_by) WHERE state = 'enqueued';
CREATE INDEX outbox_problem ON outbox (state, created_at)
  WHERE state IN ('dead','parked');
CREATE INDEX outbox_done ON outbox (done_at) WHERE state = 'done';

-- One row per show per kind, however many installations want it.
CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  show_id INTEGER NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  due_at INTEGER NOT NULL,
  requested_due_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('idle','leased','parked')),
  lease_owner TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  backoff_until INTEGER,                  -- requests never move due_at before this (F7)
  last_error_code TEXT,
  last_success_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, show_id, scope)
) STRICT;
CREATE INDEX work_items_due ON work_items (kind, priority DESC, due_at)
  WHERE state = 'idle';
CREATE INDEX work_items_leased ON work_items (kind, lease_until)
  WHERE state = 'leased';
CREATE INDEX work_items_parked ON work_items (kind, due_at) WHERE state = 'parked';

CREATE TABLE checkpoints (
  name TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- --------------------------------------------------------------- quotas
CREATE TABLE quota_buckets (
  provider TEXT NOT NULL,
  period_key TEXT NOT NULL,
  hard_limit INTEGER NOT NULL,
  planning_limit INTEGER NOT NULL CHECK (planning_limit <= hard_limit),
  provisional_limit INTEGER NOT NULL CHECK (provisional_limit <= planning_limit),
  used INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  provisional_used INTEGER NOT NULL DEFAULT 0,
  provisional_reserved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, period_key)
) STRICT;

CREATE TABLE quota_reservations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  period_key TEXT NOT NULL,
  units INTEGER NOT NULL CHECK (units > 0),
  class TEXT NOT NULL CHECK (class IN ('normal','provisional')),
  state TEXT NOT NULL CHECK (state IN
    ('reserved','dispatched','committed','released','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  settled_at INTEGER
) STRICT;
CREATE INDEX quota_reservations_open ON quota_reservations (expires_at)
  WHERE state IN ('reserved','dispatched');
CREATE INDEX quota_reservations_settled ON quota_reservations (settled_at)
  WHERE state NOT IN ('reserved','dispatched');

CREATE TABLE counters (
  name TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (name, window_start)
) STRICT;
CREATE INDEX counters_window ON counters (window_start);

-- Journaled security operations that committed (design §2.7, F2). Written in
-- the same guarded batch as the mutation, so the resolver and replay can ask
-- whether one specific operation took effect. Kept 40 days (> Time Travel).
CREATE TABLE security_ops (
  op_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  guard_id TEXT NOT NULL
) STRICT;
CREATE INDEX security_ops_committed ON security_ops (committed_at);

-- ----------------------------------------------------------- operations
CREATE TABLE heartbeats (
  name TEXT PRIMARY KEY,
  interval_ms INTEGER NOT NULL,
  last_started_at INTEGER,
  last_success_at INTEGER,
  last_error_at INTEGER,
  last_error_code TEXT,
  runs INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE alerts (
  key TEXT PRIMARY KEY,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('open','resolved')),
  resolved_at INTEGER
) STRICT;
CREATE INDEX alerts_resolved ON alerts (resolved_at) WHERE state = 'resolved';

CREATE TABLE usage_daily (
  day TEXT NOT NULL,
  component TEXT NOT NULL,
  invocations INTEGER NOT NULL DEFAULT 0,
  d1_rows_read INTEGER NOT NULL DEFAULT 0,
  d1_rows_written INTEGER NOT NULL DEFAULT 0,
  queue_messages INTEGER NOT NULL DEFAULT 0,
  provider_calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, component)
) STRICT;

-- Initial configuration. fence and epoch_mirror are replaced by the first
-- deployment script with fresh random values.
INSERT INTO config (key, value) VALUES
  ('schema_version', '1'),
  ('breaking_schema_version', '1'),
  ('fence', 'initial'),
  ('epoch_mirror', '1'),
  ('restore_canary', '0'),
  ('registration_enabled', '0'),
  ('provisional_enabled', '0'),
  ('push_enabled', '0'),
  ('push_rollout_percent', '0'),
  ('motn_enabled', '0'),
  ('tvmaze_enabled', '0'),
  ('dispatch_enabled', '1'),
  ('min_bundle_version', '0'),
  ('motn_cycle_anchor_day', '1');
