-- NextSeason V2 main database, Phase 2 (#25) follow-up review fixes. Additive only.
-- H1: Apple's billing grace end as signed with the accepted status 4. The
-- mutable sub_renewal value no longer decides verified Plus or grace.
ALTER TABLE sub_status ADD COLUMN status_grace_expires_date INTEGER;
-- Q2: Apple's account binding from signed renewal info.
ALTER TABLE sub_renewal ADD COLUMN app_transaction_id TEXT;
-- H3: per-operation outcome detail recorded in the operation's own batch
-- (for example which lookup statuses were accepted), copied to the journal
-- when the journal row is finalized.
ALTER TABLE security_ops ADD COLUMN detail_json TEXT;
