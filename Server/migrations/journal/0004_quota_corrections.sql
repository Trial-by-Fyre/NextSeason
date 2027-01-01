-- NextSeason V2 journal, Phase 3b (#26 §4.6, §4.7).
-- correction_epoch: a checkpoint only ever rises within one epoch. The owner's
-- quota-correct starts a new one, which may be lower.
-- provider_used_seen: the provider's own count, written here before the main
-- database, so a failed second write is noticed by the next reservation.
ALTER TABLE quota_checkpoints ADD COLUMN correction_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quota_checkpoints ADD COLUMN provider_used_seen INTEGER NOT NULL DEFAULT 0;
