-- NextSeason V2 main database, Phase 2 (Issue #25) implementation-review fixes.
-- Additive only.

-- H1: the expiry confirmed by the accepted Apple status (notification or
-- lookup). A transaction fact alone never moves it, so it alone decides
-- `plus / verified` and the base of the derived 72-hour grace.
ALTER TABLE sub_status ADD COLUMN status_expires_date INTEGER;

-- Q2: the Apple Account (AppTransaction ID) Apple's signed transaction
-- information binds this transaction to, when Apple provides one.
ALTER TABLE sub_transactions ADD COLUMN app_transaction_id TEXT;
CREATE INDEX sub_transactions_account ON sub_transactions (original_transaction_id, app_transaction_id)
  WHERE app_transaction_id IS NOT NULL;
