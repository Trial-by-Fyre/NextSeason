-- NextSeason V2 security journal (Issue #24, design §2.6–2.7, spec §2.8).
-- Never restored together with the main database. Worker writes are single
-- statements gated on maintenance_mode = 0 and the journal fence; runbook
-- scripts are exempt.

CREATE TABLE flags (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  maintenance_mode INTEGER NOT NULL DEFAULT 0,
  event_epoch INTEGER NOT NULL DEFAULT 1,
  journal_fence TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  runbook_step INTEGER NOT NULL DEFAULT 0,      -- 0 = idle; else last completed step
  runbook_restore_id TEXT,
  runbook_bookmark TEXT,
  drain_started_at INTEGER,                     -- set after step 1's main fence write (H1)
  restore_detected_at INTEGER,                  -- canary saw an outside restore; cleared at step 7
  runbook_updated_at INTEGER
) STRICT;
INSERT INTO flags (id, journal_fence, schema_version) VALUES (1, 'initial', 1);

CREATE TABLE journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,      -- matches security_ops.op_id in the main DB (F2)
  at INTEGER NOT NULL,
  subject TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  credential_generation INTEGER,
  deadline INTEGER NOT NULL,       -- writer's main-batch deadline (DB clock, ms)
  -- uncertain: pending when a restore outside the runbook was detected (§2.7)
  outcome TEXT NOT NULL CHECK (outcome IN ('pending','committed','failed','uncertain')),
  resolved_at INTEGER,
  -- uncertain rows only: the owner's review (ChatGPT follow-up 1). Retention
  -- starts here, never at detection.
  reviewed_at INTEGER,
  review_resolution TEXT CHECK (review_resolution IN ('applied','not_applied')),
  CHECK (outcome = 'uncertain' OR reviewed_at IS NULL)
) STRICT;
CREATE INDEX journal_pending ON journal (deadline) WHERE outcome = 'pending';
CREATE INDEX journal_subject_pending ON journal (subject) WHERE outcome = 'pending';
CREATE INDEX journal_resolved ON journal (resolved_at) WHERE outcome IN ('committed','failed');
CREATE INDEX journal_reviewed ON journal (reviewed_at) WHERE outcome = 'uncertain';
CREATE INDEX journal_at ON journal (at) WHERE outcome IN ('committed','uncertain');

CREATE TABLE quota_checkpoints (
  provider TEXT NOT NULL,
  period_key TEXT NOT NULL,
  used_high_water INTEGER NOT NULL,
  provisional_high_water INTEGER NOT NULL,
  -- Limits at checkpoint time, so step 6 can recreate a bucket missing at the
  -- restore point (M3).
  hard_limit INTEGER NOT NULL,
  planning_limit INTEGER NOT NULL,
  provisional_limit INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (provider, period_key)
) STRICT;

-- High-water marks used to detect a main-database restore done outside the
-- runbook (design §2.4).
CREATE TABLE canary (
  name TEXT PRIMARY KEY,
  high_water INTEGER NOT NULL,
  at INTEGER NOT NULL
) STRICT;
