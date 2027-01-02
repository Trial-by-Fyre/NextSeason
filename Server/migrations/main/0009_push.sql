-- NextSeason V2 main database, Phase 4a (Issue #27): push deliveries.
-- BREAKING: delivery states are renamed, so breaking_schema_version rises and
-- builds before #27 stop until all three Workers are deployed.

-- Nothing ever wrote a delivery before this migration, so the tables are replaced.
DROP TABLE delivery_attempts;
DROP TABLE deliveries;
DROP TABLE delivery_summaries;

-- One alert for one installation. alert_key: 'g:' + groupKey, 'e:' + event seq,
-- or 'r:…' for a reminder, which has no event.
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL,
  event_seq INTEGER REFERENCES events(seq),
  show_id INTEGER NOT NULL,
  season INTEGER,
  kind TEXT NOT NULL,
  country TEXT,
  tracking_id TEXT NOT NULL,              -- the association it was created for
  premiere INTEGER NOT NULL DEFAULT 0,    -- 1: sent first, exempt from the daily limit
  premiere_date TEXT,                     -- a reminder's: the date it is for
  state TEXT NOT NULL CHECK (state IN
    ('pending','submitting','apns_accepted','apns_ambiguous','apns_rejected','expired','suppressed')),
  reason TEXT,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  attempt_id TEXT,                        -- the current try; any other one's answer is late
  attempts INTEGER NOT NULL DEFAULT 0,
  ambiguous INTEGER NOT NULL DEFAULT 0,   -- tries that may have reached Apple
  refusals INTEGER NOT NULL DEFAULT 0,    -- temporary refusals, for the retry schedule
  counted_at INTEGER,                     -- first accepted or ambiguous try (daily limit)
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (installation_id, alert_key)
) STRICT;
CREATE INDEX deliveries_due ON deliveries (premiere DESC, due_at) WHERE state = 'pending';
CREATE INDEX deliveries_expiry ON deliveries (expires_at) WHERE state = 'pending';
CREATE INDEX deliveries_submitting ON deliveries (claimed_at) WHERE state = 'submitting';
CREATE INDEX deliveries_counted ON deliveries (installation_id, counted_at) WHERE counted_at IS NOT NULL;
CREATE INDEX deliveries_event ON deliveries (event_seq);
CREATE INDEX deliveries_retention ON deliveries (updated_at)
  WHERE state IN ('apns_accepted','apns_ambiguous','apns_rejected','expired','suppressed');

-- One row per submission, written before the request. outcome: NULL = no answer
-- recorded yet. setup: key ID, host and topic it was sent with.
CREATE TABLE delivery_attempts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  apns_id TEXT NOT NULL,
  token_version TEXT NOT NULL,
  registration_id TEXT NOT NULL,
  setup TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT CHECK (outcome IN ('accepted','unknown','refused','rejected','not_sent_again','token_bad','token_unclear')),
  status_code INTEGER,
  reason TEXT
) STRICT;
CREATE INDEX delivery_attempts_registration ON delivery_attempts (registration_id);
CREATE INDEX delivery_attempts_delivery ON delivery_attempts (delivery_id);
CREATE INDEX delivery_attempts_retention ON delivery_attempts (started_at);
CREATE INDEX delivery_attempts_accepted ON delivery_attempts (setup, finished_at) WHERE outcome = 'accepted';

-- What remains after detailed deliveries are purged.
CREATE TABLE delivery_summaries (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, kind, state)
) STRICT, WITHOUT ROWID;

-- tracking_id: new whenever a show is saved, kept through a pause.
-- monitoring_id: new whenever monitoring turns on. Times can be equal; these can't.
ALTER TABLE watchlist_associations ADD COLUMN tracking_id TEXT;
ALTER TABLE watchlist_associations ADD COLUMN monitoring_id TEXT;
UPDATE watchlist_associations SET tracking_id = lower(hex(randomblob(16))),
       monitoring_id = CASE WHEN monitored_since IS NOT NULL THEN lower(hex(randomblob(16))) END;

-- What each installation was last told about a season. Outlives deliveries and
-- goes with the association.
CREATE TABLE season_push_history (
  installation_id TEXT NOT NULL,
  show_id INTEGER NOT NULL,
  season INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  last_date TEXT,                         -- NULL: told that there is no date
  last_certain INTEGER NOT NULL,          -- 1: Apple accepted that message
  date_alert_at INTEGER,                  -- last alert that gave a date
  reminder_at INTEGER,                    -- when the next reminder is due
  reminder_round INTEGER NOT NULL DEFAULT 0,
  reminding TEXT,                         -- this round's delivery, until it ends
  reminded_at INTEGER,
  reminded_by TEXT,                       -- the delivery that did it
  PRIMARY KEY (installation_id, show_id, season),
  FOREIGN KEY (installation_id, show_id)
    REFERENCES watchlist_associations(installation_id, show_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX season_push_history_date ON season_push_history (last_date) WHERE last_date IS NOT NULL;
CREATE INDEX season_push_history_season ON season_push_history (show_id, season);
CREATE INDEX season_push_history_due ON season_push_history (reminder_at, show_id, season) WHERE reminder_at IS NOT NULL;
CREATE INDEX season_push_history_reminding ON season_push_history (reminding) WHERE reminding IS NOT NULL;

-- registration_id: new on every successful registration, also of the same token.
-- token_version keeps its meaning, because replayed removals match it.
-- failing_registration_id: Apple refused this registration, but it isn't
--   disabled. failing_setup: with which key, host and topic. retry_at: nothing
--   is sent to it before.
ALTER TABLE apns_tokens ADD COLUMN registration_id TEXT;
ALTER TABLE apns_tokens ADD COLUMN failing_registration_id TEXT;
ALTER TABLE apns_tokens ADD COLUMN failing_setup TEXT;
ALTER TABLE apns_tokens ADD COLUMN retry_at INTEGER;
UPDATE apns_tokens SET registration_id = lower(hex(randomblob(16)));

-- One row. provider_token is encrypted; the key isn't in the database.
CREATE TABLE push_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider_token TEXT,
  provider_token_at INTEGER,
  paused_until INTEGER,                   -- Apple: too many provider token updates
  pauses INTEGER NOT NULL DEFAULT 0,
  recent TEXT NOT NULL DEFAULT '',        -- last 200 answers, 1 = bad token, oldest first
  disabling_stopped_at INTEGER,
  fault_code TEXT,                        -- our configuration is wrong; sending stopped
  fault_setup TEXT,
  fault_at INTEGER,
  fault_check_at INTEGER
) STRICT;
INSERT INTO push_state (id) VALUES (1);
INSERT INTO provider_state (provider) VALUES ('apns');

-- Telling the app to check its readiness again (§6). readiness_push_due_at is the
-- mark. tries: how often the mark in `tried` was tried. retry_at: not before.
ALTER TABLE installations ADD COLUMN readiness_pushed_at INTEGER;
ALTER TABLE installations ADD COLUMN readiness_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE installations ADD COLUMN readiness_tried INTEGER;
ALTER TABLE installations ADD COLUMN readiness_retry_at INTEGER;
CREATE INDEX installations_readiness ON installations (readiness_push_due_at) WHERE readiness_push_due_at IS NOT NULL;
ALTER TABLE motn_services ADD COLUMN name TEXT;

-- Catching up (§8) reads one page of one stream: a show's seasons (country NULL)
-- or its offers in one country. Replaces the index without the country.
DROP INDEX events_show;
CREATE INDEX events_stream ON events (show_id, country, seq);

INSERT INTO config (key, value) VALUES
  ('push_enabled_since', '0'),            -- set by the switch only
  ('push_restored_at', '0'),              -- set by the restore runbook only
  ('token_disabling_enabled', '1'), ('push_daily_limit', '20'),
  ('reminder_enabled', '1'), ('reminder_lead_days', '7'), ('reminder_gap_days', '21');
UPDATE config SET value = '5' WHERE key = 'schema_version';
UPDATE config SET value = '2' WHERE key = 'breaking_schema_version';
