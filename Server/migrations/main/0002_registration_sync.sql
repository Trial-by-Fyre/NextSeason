-- NextSeason V2 main database, Phase 2 (Issue #25): registration,
-- entitlements and Watchlist sync. Additive only (expand/contract): Phase 1
-- builds keep working against it. Design: phase2-design Draft 3.1 §11.

-- ---------------------------------------------------------- installations
ALTER TABLE installations ADD COLUMN deleted_at INTEGER;
ALTER TABLE installations ADD COLUMN rotation_required_at INTEGER;
ALTER TABLE installations ADD COLUMN provisional_idempotency_key TEXT;
ALTER TABLE installations ADD COLUMN provisional_idem_expires_at INTEGER;
ALTER TABLE installations ADD COLUMN provisional_reasons_json TEXT;
ALTER TABLE installations ADD COLUMN effective_plan TEXT;
ALTER TABLE installations ADD COLUMN plan_reason TEXT;
ALTER TABLE installations ADD COLUMN projection_token TEXT;
ALTER TABLE installations ADD COLUMN projection_due_at INTEGER;
ALTER TABLE installations ADD COLUMN readiness_push_due_at INTEGER;
ALTER TABLE installations ADD COLUMN token_unusable_since INTEGER;
ALTER TABLE installations ADD COLUMN app_transaction_id TEXT;
ALTER TABLE installations ADD COLUMN evidence_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE installations ADD COLUMN evidence_request_hash TEXT;
-- Self-record of the last security operation applied to this row (§4.1, §13).
ALTER TABLE installations ADD COLUMN last_security_op TEXT;
ALTER TABLE installations ADD COLUMN security_changed_at INTEGER;

CREATE INDEX installations_projection_due ON installations (projection_due_at)
  WHERE status <> 'deleted';
CREATE INDEX installations_provisional_idem ON installations (provisional_idempotency_key)
  WHERE provisional_idempotency_key IS NOT NULL;
CREATE INDEX installations_app_transaction ON installations (app_transaction_id)
  WHERE app_transaction_id IS NOT NULL;
CREATE INDEX installations_deleted ON installations (deleted_at) WHERE status = 'deleted';
CREATE INDEX installations_orphan ON installations (status, last_contact_at, token_unusable_since)
  WHERE status IN ('active','provisional','reset');

-- ------------------------------------------------------------------ shows
ALTER TABLE shows ADD COLUMN admitted_at INTEGER;
CREATE INDEX shows_unadmitted ON shows (created_at) WHERE admitted_at IS NULL;

-- ----------------------------------------------------------- entitlements
ALTER TABLE sub_status ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sub_status ADD COLUMN status_order_key INTEGER;
ALTER TABLE sub_status ADD COLUMN status_source TEXT;

ALTER TABLE appstore_notifications ADD COLUMN received_guard TEXT;

ALTER TABLE complimentary_claims ADD COLUMN installation_id TEXT
  REFERENCES installations(id) ON DELETE SET NULL;
ALTER TABLE complimentary_claims ADD COLUMN decided_by_op TEXT;
-- Terminal revocation (status stays 'rejected'; the CHECK can't gain a value
-- without a table rebuild).
ALTER TABLE complimentary_claims ADD COLUMN revoked_at INTEGER;
ALTER TABLE complimentary_claims ADD COLUMN last_security_op TEXT;
ALTER TABLE complimentary_claims ADD COLUMN security_changed_at INTEGER;
CREATE INDEX complimentary_claims_installation ON complimentary_claims (installation_id);
CREATE INDEX complimentary_claims_pending ON complimentary_claims (claimed_at) WHERE status = 'pending';

-- Coalesced, leased App Store Server API status lookups (§5.2).
CREATE TABLE apple_lookups (
  original_transaction_id TEXT PRIMARY KEY,
  fetched_at INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER,
  refresh_required INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  last_success_at INTEGER
) STRICT;
CREATE INDEX apple_lookups_refresh ON apple_lookups (refresh_required, fetched_at);

-- Displacement history, counted by range query (§5.5). 30-day retention.
CREATE TABLE link_displacements (
  id TEXT PRIMARY KEY,
  entitlement_kind TEXT NOT NULL,
  entitlement_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  displaced_installation_id TEXT,
  admitted_installation_id TEXT
) STRICT;
CREATE INDEX link_displacements_entitlement ON link_displacements (entitlement_kind, entitlement_id, at);
CREATE INDEX link_displacements_at ON link_displacements (at);
CREATE INDEX link_displacements_displaced ON link_displacements (displaced_installation_id);
CREATE INDEX link_displacements_admitted ON link_displacements (admitted_installation_id);

-- Links waiting for a verified subscription; count toward nothing (§5.5, F7).
CREATE TABLE pending_links (
  entitlement_kind TEXT NOT NULL CHECK (entitlement_kind IN ('subscription','complimentary')),
  entitlement_id TEXT NOT NULL,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  app_transaction_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (entitlement_kind, entitlement_id, installation_id)
) STRICT;
CREATE INDEX pending_links_installation ON pending_links (installation_id);
CREATE INDEX pending_links_created ON pending_links (created_at);

CREATE INDEX entitlement_links_entitlement ON entitlement_links (entitlement_kind, entitlement_id);

-- Self-record for config_set (§4.1, §13).
CREATE TABLE config_ops (
  op_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX config_ops_key ON config_ops (key, at);

-- Self-record for every subject (installation, claim, subscription,
-- entitlement, config key): the last security operation applied and when.
-- A second application of any operation changes this row (§4.1, §13).
CREATE TABLE security_effects (
  subject TEXT PRIMARY KEY,
  op_id TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

INSERT INTO config (key, value) VALUES
  ('restore_refresh_until', '0'),
  ('apple_status_hourly', '3000'),
  ('apple_history_hourly', '300'),
  ('provisional_cap', '100'),
  ('verifications_hourly', '3000'),
  ('new_show_daily', '5000'),
  ('authenticated_hourly', '20000');

UPDATE config SET value = '2' WHERE key = 'schema_version';
