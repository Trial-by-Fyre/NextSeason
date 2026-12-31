# NextSeason V2 monitoring: Phase 1 durable foundations design (Draft 3)

> **Repository note (December 31, 2026).** This is the full Phase 1 design for [#24](https://github.com/Trial-by-Fyre/NextSeason/issues/24), added at the owner's request so the project's history doesn't depend on an assistant's private notes. Below this note, the text is unchanged from the working document: it was written before and during implementation, so its status line, "next" steps and open items describe that time. #24 is closed, and hosted validation passed. "The spec" is the Phase 0 protocol, posted in [#23](https://github.com/Trial-by-Fyre/NextSeason/issues/23). Phase 2 built on this design; see [`phase2-design.md`](phase2-design.md).
>
> **Where the final code differs.** The code in `Server/` and the records in #24 and #25 are authoritative. Most differences come from Phase 2 (#25).
>
> | Design text | Final code |
> |---|---|
> | §2.1–2.2: runbook step 4 writes the second fence | Step 5 does, as §2.6 says. |
> | §3: the guard's deadline check uses `unixepoch('subsec')` | It uses `julianday`, as §2.2 and §14 say. |
> | §2.6 step 2: takes a bookmark | It also accepts `--timestamp` and looks the bookmark up. The bookmark can land earlier than requested, so check the printed result. |
> | §2.6 step 4: the owner replays the listed rows, then confirms | A Worker job replays them once step 3 is done. `--replayed` is refused until that job has finished. |
> | §2.6 step 4, §14: replay candidates are selected by their original time, within 31 days | Selected by when each operation was last applied, within 31 days, plus every unreviewed `uncertain` row of any age. |
> | §2.6 step 5: new epoch and fences | After a restore it also marks subscriptions for refresh, protects against wrong downgrades, recomputes monitoring and checks `config` against the journal. |
> | §2.7: an `uncertain` operation is replayed only if it is safe, and the subject stays suspended until reviewed | Each action has its own rule. Uncertain operations that would loosen access aren't applied: the subject keeps its stricter state and the row is listed. Reviewing one as `applied` submits it again as a new owner request. |
> | §2.7, §8: committed journal rows are purged 90 days after they were resolved | 90 days after they were resolved or last applied, whichever is later. |
> | §7.1: Apple Server API gets a quota bucket at up to 50% of Apple's limit | Hourly counters with much lower limits (Phase 2 design §5.2). |
> | §7.1: a TVMaze pacing bucket | Not built yet. Provider polling is #26. |
> | §7.3: owner changes to `config` | They go through the journaled `config-set` action, so a restore can't silently undo them. Phase 2 also added more keys. |
> | §0, §12 item 8: no public routes, no runtime dependencies | Phase 2 added the HTTP API and two runtime dependencies. |
>
> Details: [Phase 1 summary](https://github.com/Trial-by-Fyre/NextSeason/issues/24#issuecomment-7872271029), [hosted results](https://github.com/Trial-by-Fyre/NextSeason/issues/24#issuecomment-7879525379), [cost measurements](https://github.com/Trial-by-Fyre/NextSeason/issues/24#issuecomment-7880093755), [closing summary](https://github.com/Trial-by-Fyre/NextSeason/issues/24#issuecomment-7880114039), and [decisions and review findings](https://github.com/Trial-by-Fyre/NextSeason/issues/24#issuecomment-8236315881).

Issue #24 · Draft 3 (after review 1 and ChatGPT review 2, see §13; implementation acceptance review, §14) · December 19, 2026 · Author: Claude Code (Opus 5.5)
Status: **Draft 3.1. ChatGPT approved Draft 3 with four targeted follow-ups, resolved here (§13, review 3).** No further comprehensive design review. Next: hosted validation, with separate owner approval. #24 stays open until the hosted acceptance criteria pass. Builds on the final Phase 0 protocol (Draft 3.2, #23, "the spec"). Where this draft refines the spec, the refinement is called out with **[refines §x]**.

Evidence tags as in the spec: **[A]** documented platform rule (cited), **[P]** product decision, **[U]** unverified assumption with the test that settles it, **[R]** recommendation for reviewers to challenge.

---

## 0. Scope, risk, non-goals

**Risk: High** (persistence, concurrency, failure recovery, provider spend).

**Phase 1 builds** (in a new top-level `Server/` directory, one Worker per backend):
1. D1 migrations for the main and security-journal databases, covering every table in spec §9.1, plus the Phase 1 operational tables below. Schema-version compatibility checks.
2. A single **write path** (`guardedBatch`) that every mutation uses: restore fence, writer deadline, optional installation guard (spec §3.2), change-count checks.
3. **Durable event recording:** last-known-good snapshot and semantic events written atomically, with an outbox row in the same batch.
4. **Outbox → Queue dispatch** with leases, a sweeper for lost or unconfirmed messages, bounded retries, a DLQ consumer that records terminal failure without deleting anything, and operator replay.
5. **Shared work items** (one per show and kind, regardless of how many installations want it), leases, checkpoints, bounded retry with backoff and parking.
6. **Quota accounting:** atomic provider reservations, a provisional reserve, kill switches, reconciliation from provider headers, restore-safe high-water marks in the journal.
7. **Global counters** for rate and workload limits, and a wrapper for the Workers Rate Limiting binding.
8. **Heartbeats, alerts and usage metering** (D1 rows read and written, queue messages, per component) to measure real cost.
9. **Retention purge** jobs with bounded batches.
10. **Security journal helpers:** pending → batch → committed/failed write order, the pending resolver framework, maintenance mode, epoch, and the restore runbook scripts with a local drill.
11. **Token versions that can never repeat, even after a restore** (ChatGPT criterion b), including restores outside the runbook.
12. **Redacting logger** and its test.

**Phase 1 does not build:** HTTP endpoints for registration, entitlements, Watchlist, tokens or reconcile (#25); provider polling and change classification (#26); fan-out recipient selection and APNs sending (#27). Phase 1 supplies their storage and plumbing and proves it with test handlers. The router exists with no public routes, so the deployed Worker answers only `404`.

**No deployment, remote migration or hosted resource change** without the owner's explicit approval. Hosted validation (§10) is a separate approval step, after the owner switches the account to Workers Paid.

---

## 1. Platform facts this design depends on

| Fact | Source |
|---|---|
| A `db.batch()` is one transaction; a statement error rolls the whole batch back; a zero-row `UPDATE` does not. | [A] [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) (spec §9.2) |
| A batch counts as one query against the 1,000 queries per invocation limit (Paid); statements ≤ 100 KB; ≤ 100 bound parameters per statement. | [A] [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| A D1 timeout does not imply rollback; retry only idempotent writes. | [A] [D1 debug](https://developers.cloudflare.com/d1/observability/debug-d1/) |
| Each D1 database is single-threaded. | [A] D1 limits FAQ |
| Queues are at-least-once; a message may be delivered more than once. | [A] [Delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) |
| Without explicit `ack()`, a failing message retries the whole batch; after `max_retries` it goes to the DLQ (or is deleted without one). A DLQ with no consumer keeps messages 4 days. | [A] [Batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/), [DLQ](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/) |
| Retention: 4 days default, up to 14 days on Paid. `delaySeconds` ≤ 24 h. `sendBatch` ≤ 100 messages or 256 KB. Max retries 100. | [A] [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) |
| Wall time: cron and queue consumers 15 min; HTTP requests unlimited while the client is connected; runtime updates give in-flight requests up to 20 min. `waitUntil` ≤ 30 s after response. | [A] [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Paid includes 10 M requests, 30 M CPU-ms, D1 25 B rows read and 50 M rows written, 5 GB storage, Queues 1 M operations (≈ 3 per message) per month. | [A] [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| D1 Time Travel restore rewinds the whole database, including `sqlite_sequence` (AUTOINCREMENT). | [A] spec §2.8; [U] the AUTOINCREMENT rewind is inferred from "whole database"; the hosted drill (§10) confirms it. The design does not depend on it either way. |

---

## 2. Restore safety (ChatGPT criteria a and b) **[refines §2.8]**

### 2.1 The gap in a fence-only design
The spec bumps `config.fence` at runbook step 4, after the restore. A restore rewinds `fence` to the value it had at the restore point. A writer that read that same value before maintenance began, and is still in flight (an HTTP request waiting on Apple, a queue consumer, a cron job), would **pass** the fence check against the restored database between steps 2 and 4. Fence-only fencing therefore does not fully meet criterion (a).

### 2.2 Design
Three mechanisms together:

1. **Fence bumped twice.** Runbook step 1 sets `maintenance_mode` (journal DB), then writes a fresh random `fence` into the *current* main DB. Every writer that started before step 1 now fails every later batch. Step 4 writes another fresh `fence` into the *restored* DB.
2. **Writer deadline.** Every writer gets `deadline = start + MAX_WRITER_AGE` (default **10 min**). `start` comes from **the database clock**, returned by the same read that fetches the fence, and the guard compares against the database clock too (`CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)`, which works on every SQLite version, so `unixepoch('subsec')` support doesn't matter). No Worker clock is involved. A writer past its deadline commits nothing.
3. **Drain wait.** The runbook waits `MAX_WRITER_AGE + maintenance cache (10 s) + margin` (default **11 min**) between step 1 and the restore. After that, no writer that could hold a pre-restore fence value is still able to commit. Writers that start after step 1 see maintenance (within 10 s) or hold the step-1 fence, which can never match the restored DB or the step-4 fence (fresh random 128-bit values).

**Every** main-database mutation goes through `guardedBatch`, whose first statement is the guard and whose later statements are gated on it (§3). A CI test fails if any module outside `db/` calls `prepare(...).run()`, `.batch()` or `exec()` on either database. Journal writes **do not** use `guardedBatch` (the fence lives in the other database); they follow §2.7.

**Fence reads are never cached.** The fence and the database clock are read once per context, uncached, from the primary (never a read replica or Sessions-API bookmark, if those are ever enabled).

**Supported restore method (F1).** The runbook (§2.6) is the **only** supported way to restore the main database. Criterion (a) is claimed only for runbook restores. A restore started any other way (dashboard, API, "undo restore") is an operational incident: the canary (§2.4) detects it, suspends the system, and the owner must reconcile through the runbook before anything resumes.

### 2.3 Queue messages and IDs across a restore
- A queue message carries the **dispatcher's** `ctx.fence` and the row's **dispatch attempt ID** (§5, F4) (the fence current when it was sent, not anything stored on the outbox row). A consumer compares it with an **uncached** read of the current fence. On a mismatch it **acks and drops** the message: it belongs to a timeline that no longer exists, and the restored outbox re-dispatches anything that should still happen, under the new fence. A `fenced` result is not a handler failure. The **DLQ consumer applies the same fence and maintenance checks**, so a pre-restore DLQ message can't mark a restored row `dead`.
- **Delivery is paused during maintenance.** Runbook step 1 runs `wrangler queues pause-delivery` on the main queue and the DLQ; step 6 resumes them. Paused messages still age toward the 14-day retention, which far exceeds a restore window [A pause-purge doc]. Consumers that still receive a message during maintenance (before the pause takes effect) ack and drop it, and the sweeper re-dispatches the row after maintenance, so maintenance never burns `max_retries`.
- Outbox, work item, reservation and delivery IDs are **random UUIDs**, never AUTOINCREMENT, so a pre-restore message can't address a different post-restore row that reused its number.
- `events.seq` stays AUTOINCREMENT (cursor ordering) and is always paired with `epoch` (spec §7.1).

### 2.4 Token versions (criterion b) **[refines §6.1]**
`token_version` is a **random 128-bit value** (`crypto.getRandomValues`, hex), generated for every token registration, move or re-registration, never derived from a counter.
- Spec §6.2 needs only equality ("disables only the `token_version` that was sent"). Nothing compares versions with `<` or `>`; #27 must keep it that way, and a test pins it.
- No sequence, epoch or runbook step is involved, so a repeat after **any** restore (through the runbook, from the dashboard or API outside it, an "undo restore", a crash midway through step 4, or a migration that recreates a table) has negligible probability: about 2⁻¹²⁸ per pair, and under 10⁻²⁰ even across billions of versions (F12).
- A delayed APNs failure that names a pre-restore version can never match a post-restore token (matrix P1-R4).
- **A restore can bring back an earlier version** (Time Travel restores rows as they were). A delayed APNs failure from before the restore can't disable that restored version: the worker that received it holds a pre-maintenance context, which the drain has expired and the step-5 fence has fenced, and a queued retry of it carries the old fence and attempt ID and is dropped. A failure for a version issued after the restore point matches nothing in the restored DB (matrix P1-R4c, ChatGPT follow-up 3).
- Rejected alternatives: `epoch × 2³² + seq` (review 1 H2: unique only if every restore goes through the runbook), and versions issued from the journal DB (a second database in every token write, not atomic with the main batch).

**Restores outside the runbook: detection only (F1).** The journal keeps a high-water mark of `events.seq` and of a main-DB `restore_canary` counter that every 5-minute cron run increments. The cron reads the journal marks **before** incrementing (so two overlapping runs can't make each other look rewound, acceptance M2). If either main value is below its mark, the run sets `maintenance_mode` (suspending writes, consumers and cron work) and raises a critical alert. Recovery is the runbook from step 1, with step 2 run as `--already-restored` (§2.6). Pending journal rows at that point can't be decided reliably and are marked `uncertain` for conservative handling at step 4 (§2.7).

Stated limits of detection: nothing protects writes between an unsupported restore and its detection (up to 5 minutes, or longer if the restore point is newer than the last canary run). Event cursors issued in that window may point at sequence numbers that are reused before the epoch is bumped, so clients may miss or repeat events until the runbook completes and the epoch changes; the spec's catch-up path (`needs_fresh_state`) is the recovery. Token versions remain safe (random).

### 2.5 Quota across a restore (F3)
A restore would rewind quota counters and allow overspend. The journal DB keeps `quota_checkpoints(provider, period_key, used_high_water, provisional_high_water, hard_limit, planning_limit, provisional_limit, at)`.
- **Checkpoint before the call.** `reserve` writes the high-water marks of `used + reserved` and of `provisional_used + provisional_reserved` (after admitting the reservation) to the journal. Updates are monotonic (`MAX`). If the checkpoint write fails or is refused, the reservation is released and the call is not made. A reservation can only be marked `dispatched` (the step immediately before the provider call, §7.1) after its checkpoint succeeded, because `reserve` returns it only then.
- **Restore (runbook step 6).** In the restored database, every reservation still `reserved` or `dispatched` belonged to a writer that is now fenced. Step 6 settles all of them as **used** (the call may have happened), then **upserts** each checkpointed bucket: `used = MAX(used, used_high_water)` and `provisional_used = MAX(provisional_used, provisional_high_water)`, creating the bucket with the checkpointed limits if the restore point predates it (acceptance M3). The result never under-counts; it can over-count by at most the reservations open at the restore point.
- **Billing-cycle boundary.** A reservation belongs to the `period_key` it was admitted in, and its units are always charged to that bucket. `markDispatched` refuses a reservation whose period is no longer current, so a call is never made against last cycle's allowance; the caller reserves again in the new period. Checkpoints are per period.
- The provider's own usage header, when present, only ever raises `used`.
- **Over-count bound (follow-up 2).** The checkpoint is a high-water mark of `used + reserved`, so after a restore `used` can exceed the real usage by at most: the units of reservations later **released** (no call made) or **committed below their reservation** in that period, plus the reservations open at the restore point whose call never happened. It never under-counts. Releases are rare (only when the call isn't made), and MotN charges a fixed cost per call, so the bound is small in practice. A test pins it.

### 2.6 Runbook (replaces spec §2.8 steps 1 and 4)
1. Set `maintenance_mode` and bump the journal fence (§2.7). Pause delivery on the main queue and the DLQ. Write a fresh `fence` to the main DB, **then** record `drain_started_at` in the journal (acceptance H1).
2. The script refuses unless `drain_started_at + 11 min` has passed on the journal clock **and** no journal row is pending (the 5-minute cron's runbook-window resolver has decided them against the current, pre-restore main DB). It records the bookmark and step 2, then restores the main DB. **`--already-restored`** (for a restore detected by the canary, §2.4) skips the Time Travel call and the pending check, and marks every still-pending row `uncertain`, because the main DB they would be checked against has already been rewound. It also re-marks as `uncertain` any row the resolver marked `failed` since the last good canary run. The step-1 resolver window is disabled while a detected restore is open (`restore_detected_at`). If the Time Travel call fails, step `2r` retries only that call for the recorded bookmark.
3. If the restored schema is older than the deployed code's `minSchema`, re-apply migrations now.
4. List **every** `committed` and `uncertain` journal row of the last 31 days (the whole Time Travel window), in `seq` order, and replay them with `replayOperation` (§2.7). Replay skips any operation whose `op_id` is already in the restored `security_ops`, so nothing is applied twice. **The procedure assumes no bound on how far the restored state can be from the requested time** (the Dec 19 hosted drill restored to a state earlier than the requested timestamp; ChatGPT: characterize, don't bound). After the restore, step 2 prints the latest write actually present; if it isn't where the owner intended, step `2r` restores to another bookmark while still at step 2. Data that isn't journaled is lost back to the actual restore point, as with any restore. Handlers are registered by #25. Step 4 is recorded only when the owner confirms with `--replayed`.
5. Increment the journal `epoch`. Write a fresh `fence` and `epoch_mirror` to the restored main DB. Once per restore ID.
6. Reconcile: quota from checkpoints (§2.5), reset the canary high-water marks, then the spec's step 5 items owned by later phases.
7. Requeue in-flight outbox rows (new dispatch IDs), resume queue delivery, clear `maintenance_mode`.

Every step first checks, read-only, that the journal is at the previous step for this restore ID, and only then touches either database (acceptance M4). The journal-side SQL of each step is also gated on the step, so a script bug can't skip the check.

**Other runbook states:**
- **Aborted after step 1 (no restore):** run steps 5–7 without steps 2–4. Dropped messages come back through the sweeper; outbox rows were never lost.
- **"Undo restore"** (D1's restore to the previous bookmark): treated as another restore. Run the runbook again from step 1.
- **Restore detected outside the runbook:** steps 1, 2 `--already-restored`, then 3–7.
- **Out of order or repeated:** each script records its step and the restore ID in the journal `flags` row and refuses to run out of order; repeating a completed step is a no-op.

Scripts: `Server/scripts/restore/*.sh` wrap `wrangler d1 execute --remote`, `wrangler d1 time-travel restore` and `wrangler queues pause-delivery/resume-delivery`.

### 2.7 Journal writes, operation IDs and the pending resolver (review 1 H1, F2)
- **Operation IDs.** Every journaled security mutation gets a random `op_id`. The journal row stores it, and the main guarded batch inserts `security_ops(op_id, subject, action, committed_at, guard_id)` **in the same transaction** as the mutation. `runJournaled` builds that batch itself, so a caller can't forget it. Whether a specific operation took effect is then one primary-key lookup, independent of what later operations did to the subject.
- **Per-subject order.** `journalBegin` refuses (`subject_busy`) while the same subject has a `pending` row. Operations on one subject are therefore strictly sequential, and journal `seq` order equals main-DB commit order per subject. A writer that crashes holds the subject until the resolver decides its row (at most deadline + 2 min, about 12 minutes); #25 returns a retryable error in the meantime.
- Every pending journal row stores the writer's `deadline` (database-clock milliseconds, §2.2).
- Every journal write by a Worker is a single statement gated in the journal DB itself: `… WHERE (SELECT maintenance_mode FROM flags)=0 AND (SELECT journal_fence FROM flags)=:journalFence`. Runbook step 1 bumps `journal_fence`; runbook scripts are exempt.
- The writer's final update is `SET outcome=… WHERE seq=:seq AND outcome='pending'`. If the main batch committed but this update fails, the row stays pending and the resolver finds the `op_id`.
- **Resolver.** It touches only `pending` rows whose `deadline + 2 min` has passed on the journal DB's clock. By then the main batch can no longer commit (its own deadline has passed), so `EXISTS security_ops WHERE op_id = ?` is decisive: `committed` if present, `failed` if not. No per-action predicates are needed, so no action can block step 2 for lack of one (acceptance L9). **[refines §2.8 "older than 2 min"]**
- A resolver run that started before maintenance and reads a restored main DB can't write: its journal update fails the maintenance and journal-fence gate.
- **Replay** (step 4) applies rows in `seq` order with `replayOperation(op_id, build)`: one guarded batch that inserts the `security_ops` row (`ON CONFLICT DO NOTHING`) and gates every handler statement on that insert having happened in this batch. An operation already in the restored DB is skipped; a newer operation is never undone by replaying an older one, because the older one is either already present (skipped) or replayed before it.
- **Unresolved operations** (`uncertain`, only from `--already-restored`): replayed like committed rows only when the #25 handler declares the action safe to apply twice and safe to apply if it never happened (for example, revoking a credential or disabling a token). Otherwise the row is listed for the owner and the subject stays suspended until reviewed. #25 must classify each action.
- **Retention (F11, follow-up 1).** `committed` and `failed` rows are purged 90 days after they were resolved. An `uncertain` row is **never** purged until the owner records a review (`runbook.sh … review <op-id> applied|not_applied`, which sets `reviewed_at` and `review_resolution`); its 90 days start then. Bounded batches, gated like other journal writes. `pending` rows are never purged. `security_ops` rows are kept 40 days, longer than the 30-day Time Travel window, so any replayable row can still be matched.

---

## 3. The write path: `guardedBatch`

```ts
guardedBatch(ctx, {
  installation?: { id, generation, allowedStatuses },   // spec §3.2, used from #25 on
  statements: (guard) => D1PreparedStatement[],          // each must include guard.where
})
```
- Statement 1 is a guard row write: `INSERT INTO write_guards(attempt_id, created_at) SELECT :attempt, :now WHERE (SELECT value FROM config WHERE key='fence') = :fence AND unixepoch('subsec')*1000 < :deadline [AND installation clause]`.
- Every later statement includes `AND EXISTS (SELECT 1 FROM write_guards WHERE attempt_id = :attempt)`. If the guard inserted nothing, nothing else in the batch writes.
- The final statement deletes the guard row, so `write_guards` stays empty in steady state. (A crash can't leave it half-done: the batch is one transaction.)
- Afterwards the helper reads the guard statement's change count. Zero means `fenced`, `expired` or `installation_changed`; the helper re-reads once to classify and returns a typed result. Callers never treat a zero-change batch as success.
- When an installation guard is given, the spec's `UPDATE installations SET write_attempt` form is used in place of the `write_guards` insert.
- `ctx` carries `fence`, `start` and `deadline`, read once per request, cron run or queue message. **Every batch gets a fresh guard ID**; the context ID is used only for lease ownership (`lease_owner`), so several batches in one context, including a concurrent `waitUntil(dispatch())`, never collide (review 1 M9).
- **Unknown outcome.** D1 can commit a write and still report a timeout, and never retries writes [A]. Every batch is therefore written to be safely repeatable, and callers re-read state after a timeout instead of assuming rollback.

[R] Using a dedicated `write_guards` row for non-installation writes keeps one pattern for every batch.

---

## 4. Durable event recording

`recordObservation(ctx, { showId, provider, scope, observedVersion, expectedRevision, lease?, snapshot, complete, changes[] })`, called by #26 after it classifies a provider response against the snapshot it read. Phase 1 tests call it directly with fixtures.

**Stale-snapshot guard (F5).** `provider_snapshots` carries a `revision` (bumped on every applied snapshot) and a `snapshot_hash` (SHA-256 of the normalized JSON). The caller passes the `revision` it classified against (`null` when there was no snapshot) and, when it runs under a work item, the lease (`{ workItemId }`). Every statement in the batch is gated on both. On a mismatch nothing is written and the result is `conflict` or `lease_lost`; the caller reloads the snapshot and classifies again (or abandons the lease). Two workers can therefore never both emit events from the same old snapshot.

**Version rules:**
- `observedVersion` lower than stored: ignored (counts as a successful check).
- Equal version and equal hash: no change (successful check, no revision bump, no events).
- Equal version and different hash: applied as a correction. The revision check guarantees the classifier compared against the stored snapshot, so the changes it reports are real. The caller (#26), which read the stored version, logs `snapshot_equal_version_changed` so a misbehaving provider is visible.
- Higher version: applied.
- Incomplete or failed responses never create events (rejected before any write if they carry changes) and never replace last-known-good.
- Duplicate `eventKey`s within one observation are a classifier bug and are rejected before any write (acceptance M1).

One guarded batch:
1. **Snapshot upsert:** `provider_snapshots(show_id, provider, scope, observed_version, revision, snapshot_hash, snapshot_json, observed_at, last_good_at, write_guard)`, applied under the version rules and the revision/lease gate. An incomplete or failed response **never** replaces last-known-good; it updates `last_checked_at` and `last_error_code` only (spec #18 data-quality rule).
2. **Events:** for each change, `INSERT INTO events(event_key UNIQUE, show_id, kind, country, payload_json, detected_at, created_attempt) … ON CONFLICT(event_key) DO NOTHING`, gated on step 1 having written (`write_attempt = :attempt`). `event_key` is a deterministic semantic key supplied by #26 (for example `season:123:S5:announced`).
3. **Outbox:** one `fanout` row per **newly inserted** event: `INSERT INTO outbox … SELECT … FROM events WHERE event_key IN (SELECT value FROM json_each(:keys)) AND created_attempt = :guardId` (indexed by `event_key`, so the indefinitely retained table is never scanned). A replayed observation inserts no event and therefore no second outbox row, even after the original outbox row has been purged.
4. Opportunistic dispatch after commit through `ctx.waitUntil(dispatch())`. The sweeper covers a crash at this point.

**Invariant:** an event exists if and only if its first recording committed; it is never deleted by a downstream failure (shared events are retained indefinitely by default [P #18]).

---

## 5. Outbox, Queue and DLQ

**Tables.** `outbox(id UUID PK, kind, ref_key, state ∈ {pending, leased, enqueued, done, dead, parked}, dispatch_id, run_owner, run_until, attempts, sweeps, next_attempt_at, lease_owner, lease_until, enqueued_at, expected_by, last_activity_at, done_at, last_error_code, created_at)` with `UNIQUE(kind, ref_key)` and partial indexes on the states that jobs scan.

**Dispatch attempts (F4).** Every claim gives each row a fresh random `dispatch_id` (the per-call lease owner, acceptance L4), and the message carries it. Every consumer and DLQ update is scoped to `dispatch_id = message.dispatchId`. When the sweeper or a replay resets a row, it clears `dispatch_id`, so any older message still in the queue or DLQ is **stale** and is acked and dropped without touching the row. `expected_by` is only a recovery heuristic, not a guarantee: if it fires while an old message is still live, the old attempt becomes stale and the worst case is one extra execution attempt, which the execution claim below serializes.

**Dispatch** (after commit, and every minute from cron):
1. Claim up to 50 due rows in one guarded batch (`UNION ALL` of the indexed `pending` and expired-`leased` scans, each limited), setting `state='leased'`, `lease_owner = dispatch_id = :attempt`, `lease_until = now+60s`.
2. `sendBatch` with bodies `{outboxId, kind, fence, dispatchId}` only (no personal data).
3. Mark `enqueued`, setting `expected_by = now + 3 h`, `WHERE lease_owner = :attempt AND state = 'leased'` (a fast consumer that already marked the row `done` is never regressed). If `sendBatch` throws, set the rows back to `pending` with backoff. If marking fails after a successful send, the lease expires and the rows are sent again under a new attempt; the first message becomes stale.

**Consumer** (`max_batch_size 10`, `max_retries 5`, `retry_delay 60`, DLQ `*-dlq`, retention 14 days). Each message is handled inside its own `try`; an unexpected error (for example a D1 blip during the checks) retries that message only (acceptance M5).
- Maintenance on (cached), confirmed by an uncached read (acceptance L3) → `ack()` and drop; the row is re-dispatched after maintenance (§2.3). Retries are never spent waiting out maintenance.
- Fence mismatch (uncached) → `ack()` and drop (§2.3).
- Row missing, `done`, `dead` or `parked`, or `dispatch_id` different from the message's → `ack()` and drop (stale attempt).
- **Execution claim (F6).** A guarded update sets `run_owner = :ctxOwner, run_until = now + 10 min` only if the row is not already claimed by a live run. If another run holds it (a concurrent duplicate delivery), the message is retried after the claim's remaining time; it will then find the row `done`.
- The handler performs external effects and returns the database effects it wants recorded. Those statements and `state='done'` commit **in one guarded batch gated on still holding the run claim**, so a duplicate delivery can never apply the database effects twice. External effects (APNs sends) stay at-least-once [P #18 duplicates over misses]; #27's delivery rows make a repeated send detectable.
- Errors are classified: **transient** → `retry()` with exponential delay (1, 5, 15, 60, 60 min), first releasing the claim and stamping `last_activity_at` and `expected_by = now + delay + 30 min` (scoped to the attempt); **permanent** (bad payload, unknown kind) → `parked` + alert, `ack()`; a `fenced` guard failure inside the handler → `ack()` and drop (acceptance L5); `expired` → retry.

**DLQ consumer:** same per-message `try`, maintenance, fence and attempt checks, then marks the row `dead` (`WHERE dispatch_id = :attempt AND state NOT IN ('done','dead')`), raises a critical alert, `ack()`. It never deletes the event or the outbox row. A DLQ message from a superseded attempt changes nothing.

**Sweeper** (every 5 min):
- `pending` older than 2 min → dispatch (crash between commit and enqueue).
- `enqueued` and not `done` with `expected_by` passed → back to `pending` with `dispatch_id` cleared, `attempts+1` (lost message, expired retention, consumer crash after a send). After 6 sweeps → `parked` + alert.
- After maintenance ends, rows still `enqueued` or `leased` are reset to `pending` immediately (runbook step 7), which also invalidates their old messages.
- Alerts: oldest pending age > 15 min (suppressed while `dispatch_enabled=false` or maintenance is on), any `dead` or `parked` rows, DLQ arrivals.

**Operator replay:** `scripts/ops/replay-outbox.sh <backend> <id|--dead|--parked>` resets rows to `pending` with `attempts = 0`. It is owner-run and isn't journaled: a restore that undoes a replay just leaves the rows dead again, which the alerts show.

**Bounded work:** every scan has a `LIMIT`; every run has a time budget (5 min for cron, 10 min for consumers, under the 15-min wall limit and the writer deadline).

---

## 6. Shared work items, leases and checkpoints

- `work_items(id UUID PK, kind, show_id, scope, due_at, priority, state ∈ {idle, leased, parked}, lease_owner, lease_until, attempts, backoff_until, last_error_code, last_success_at)` with `UNIQUE(kind, show_id, scope)`. **One row per show per kind**, however many installations want it, so provider work is shared and independent of client request volume [P #18].
- `requestWork(kind, showId, scope, dueAt, priority)` is an upsert that only moves `due_at` earlier and `priority` higher. Repeated requests coalesce. **A request never moves `due_at` before `backoff_until` (F7)**, so priority requests can't bypass outage backoff or a parked item's daily retry.
- `claimWork(kind, limit)`: guarded lease of due, unleased rows ordered by priority then `due_at` (in each indexed scan and in the result). A lease is 5 min, renewed by the holder. An expired lease can be claimed by the next run (crash recovery).
- `requestWork` on a leased item records `requested_due_at`. Completion sets `due_at = min(next due from #26, requested_due_at)`, clears `requested_due_at` and the lease and resets `attempts`, all `WHERE lease_owner = :owner`. A priority request made mid-lease (for example a `needs_fresh_state` refresh, spec §7.1) is never lost. A stale holder whose lease was taken over commits nothing.
- Failure: backoff `min(2^attempts × 5 min, 24 h)` with jitter, recorded in both `due_at` and `backoff_until`. After 8 consecutive failures → `parked` + alert, retried daily. Success clears `backoff_until`. Outages therefore cost a bounded number of calls however many clients ask.
- `checkpoints(name PK, value_json, updated_at)` for the TVMaze index position and the notification-history checkpoint (spec §4.6). Updated only in the same guarded batch as the work they summarize.

---

## 7. Quota, limits and kill switches

### 7.1 Provider quota reservations
- `quota_buckets(provider, period_key, hard_limit, planning_limit, provisional_limit, used, reserved, provisional_used, provisional_reserved)`.
- The bucket for a new period is created by an upsert inside the reserve batch (`INSERT … ON CONFLICT DO NOTHING` with the configured limits), so a period rollover needs no separate job.
- `reserve(provider, units, class ∈ {normal, provisional})`: one guarded batch inserts `quota_reservations(id, provider, period_key, units, class, state='reserved', expires_at)` **only if** `used + reserved + units ≤ planning_limit` (provisional units count in **both** totals: the overall planning limit and, separately, `provisional_limit`), then increments `reserved`, gated on the reservation row. `hard_limit` is an invariant checked by the same statement (planning ≤ hard) and by the operator report; it is the provider's own cap. Concurrent reservations serialize on the database, so the limit can't be exceeded [A single-threaded D1].
- **Reservation lifecycle (F8):** `reserved → dispatched → committed`, or `reserved → released`, or `reserved|dispatched → expired`. Each transition is a guarded update `WHERE state = <from>`, so a reservation is used for at most one provider call and can't be reused once released, dispatched or settled.
  - `markDispatched(reservationId, currentPeriodKey)` is required immediately before the provider call. It succeeds only if the reservation is `reserved`, unexpired and in the current period.
  - `commit(reservationId, actualUnits)` only from `dispatched`; charges the actual units (the header reconcile catches anything else).
  - `release(reservationId)` only from `reserved` (no call was made). A dispatched reservation can never be released.
  - **Billing boundary (follow-up 2).** `markDispatched` also refuses within **60 minutes** of the period's end on the database clock (longer than the 10-minute reservation lifetime), so a call that starts in one period can't complete, or be counted by the provider, in the next. Work waits for the new period. Anchor days are limited to 1–28 so every month has the boundary.
  - **Overrun (follow-up 2).** If the provider charges more than was reserved, `commit` charges the actual units, re-checkpoints the journal, and raises `quota_overrun:<provider>`: a warning, or critical at the hard limit or if the checkpoint failed. Admission refuses further work once the planning limit is reached.
  - A reservation can't exceed `maxUnitsPerReservation` (MotN: 5), so a bug can't reserve the month in one call.
- Reservations past `expires_at` (10 min) in `reserved` or `dispatched` are settled by the sweeper as **used**, because the request may have reached the provider. That over-counts on a crash rather than under-counts.
- `reserve` refuses with `provider_disabled` while the provider's kill switch (`motn_enabled`, `tvmaze_enabled`) is off (acceptance L6).
- `reconcileFromHeaders(provider, usedFromProvider)` sets `used = max(used, header)` and updates the journal checkpoint (§2.5).
- **MotN [P #18]:** planning limit 800 per cycle, provisional ≤ 80, hard limit 1,000. Nothing in code can raise a limit or change plan; limits change only through an owner script. When a reservation is refused, the work item is deferred to the next cycle, never failed.
- **MotN cycle boundary [U]:** MotN's monthly cycle date is account-specific. `period_key` uses a configured anchor day (default: 1st, UTC). The owner should confirm the date from the MotN dashboard before #26.
- **TVMaze** has no monthly quota; it gets a pacing bucket (default 10 calls per 10 s, half the documented 20) enforced by the runner, plus the 429 backoff.
- **Apple Server API** gets an hourly bucket at ≤ 50% of the published per-endpoint limit (spec §8); the number is read in #25.

### 7.2 Global counters and rate limits
- `counters(name, window_start, count)`: `increment(name, window, limit)` is a guarded upsert that refuses (zero changes) at the limit. Used for the spec §8 global limits from #25 on.
- Per-IP limits use the Workers Rate Limiting binding through one wrapper, keyed on the IPv6 /64 (spec §8). It is approximate and never the only control.

### 7.3 Kill switches and config
Main `config` flags (cached 60 s): `registration_enabled`, `provisional_enabled`, `push_enabled`, `push_rollout_percent`, `motn_enabled`, `tvmaze_enabled`, `dispatch_enabled`, `min_bundle_version`, plus `fence`, `epoch_mirror`, `schema_version`. Journal flags (cached 10 s): `maintenance_mode`, `event_epoch`. A disabled provider means no reservation is attempted and work stays due; `dispatch_enabled=false` leaves outbox rows `pending`.

---

## 8. Heartbeats, alerts, usage and retention

- `heartbeats(name PK, last_started_at, last_success_at, last_error_at, last_error_code, runs)`, written by every cron job and by each consumer batch (consumers also flush usage, acceptance L7). A watchdog step in the 5-minute cron raises an alert when a heartbeat is older than 3× its interval, except (F10): never while maintenance is on; the `dispatch` heartbeat not while `dispatch_enabled=false`; consumer heartbeats only when work is waiting for them (an `enqueued` outbox row older than 15 minutes). An idle consumer is not an alert. (An independent external watchdog is #29.)
- `alerts(key PK, severity, first_at, last_at, count, state)`, deduplicated by key. Phase 1 records and logs; operator delivery is #29.
- `usage_daily(day, component, invocations, d1_rows_read, d1_rows_written, queue_messages, provider_calls)`. Each invocation sums the D1 `meta` values in memory and writes one upsert at the end. This gives the measured cost evidence #24 asks for.
- **Retention** (daily, bounded to 500 rows per table per run, repeating while there is backlog and time):

| Data | Retention | Source |
|---|---|---|
| Shared events | Indefinite by default | [P #18] |
| Completed deliveries | 90 days (then a compact per-event count) | [P #18] |
| Delivery attempts (detail) | 30 days | [P #18] |
| Outbox `done` rows | 30 days | [R] |
| Expired quota reservations, settled | 90 days | [R] |
| `usage_daily`, `heartbeats` history, resolved `alerts` | 400 days, n/a, 90 days | [R] |
| Challenges | 48 h after expiry | spec §2.3 |
| App Store notification UUIDs | 90 days | spec §9.1 |
| Deleted installation tombstones | 30 days | spec §2.7 |
| Orphaned installations: 90 days with **no usable APNs token and no authenticated contact** (both conditions, F9) | 90 days (`beta`: 30) | [P #18], spec §6.3 |
| Journal rows: committed and failed | 90 days after resolution | F11 |
| Journal rows: uncertain | Kept until the owner's review, then 90 days; never `pending` | F11, follow-up 1 |
| `security_ops` | 40 days (> 30-day Time Travel window) | F2 |
| Global counters | 8 days (longest window is 1 day; covers a week of debugging) | acceptance L8 |

Orphan and tombstone purges need #25's lifecycle semantics; Phase 1 ships the purge framework and tests it on fixture rows.

---

## 9. Schema and migrations

- Two migration directories: `migrations/main/` and `migrations/journal/`, applied with `wrangler d1 migrations apply`. Each migration ends by writing `config.schema_version` (journal: `flags.schema_version`).
- **Expand/contract:** a release only adds tables, columns and indexes; anything removed or renamed is dropped in a later release once no deployed code reads it. Each Worker build declares only `minSchema`. Additive migrations raise `schema_version`; a separate `breaking_schema_version` is raised only by a contract migration. At startup (cached 60 s), `schema_version < minSchema` or `breaking_schema_version > the build's known breaking version` puts the Worker in read-only mode (writes return `503 temporarily_unavailable`, jobs skip) and raises an alert. Applying an additive migration ahead of a deploy therefore never makes the running Worker read-only (review 1 M8).
- Foreign keys `ON DELETE CASCADE` to `installations` as in the spec. Table rebuilds use `PRAGMA defer_foreign_keys = on` [A, D1 foreign keys doc].
- Every index exists to serve a named query. Tests run `EXPLAIN QUERY PLAN` on each job's scans to assert index use (no full scans on growing tables).
- A test applies all migrations to an empty database and to a database at the previous version with fixture data, then runs `PRAGMA foreign_key_check` and `PRAGMA integrity_check`.

---

## 10. Cost estimate and hosted validation

**Modelled month at ~1,000 users, 2,000 distinct shows** (from the TVMaze and POC reports): about 600 k Worker requests, a few M CPU-ms, under 1 M D1 rows written, a few hundred M rows read, under 100 k queue messages (≈ 300 k operations). All inside Workers Paid's included usage, so the estimate is **$5/month** plus nothing measurable, within the approved $5–10 (MotN excluded). [U] `usage_daily` and the hosted test replace this estimate with measurements.

ChatGPT judged the estimate reasonable. Metering (`usage_daily`) must include guard and journal operations, retention jobs, queue redeliveries, all three environments, and event-table growth before the estimate is called measured.

**Hosted validation is required before Phase 1 is accepted** and needs separate owner approval, after the Paid plan switch: a throwaway `dev` deployment with its own D1 pair and queues, then:
1. Queue redelivery, DLQ and sweeper recovery on real Queues; pause/resume delivery.
2. A real Time Travel restore drill through the runbook scripts: in-flight writer fenced, drain enforced, token versions not reused, AUTOINCREMENT rewind observed.
3. D1 behaviors the code relies on (acceptance L10): `meta.changes` is 0 for a zero-row `INSERT … SELECT` and for an upsert whose `DO UPDATE … WHERE` is false; `RETURNING` on guarded updates; the `wrangler d1 execute --json` output shape the runbook parses.
4. Row and CPU metering compared with the estimate.
5. Deletion of all test resources afterwards.

---

## 11. Behavior matrix

Verify: **U** unit test in the Workers runtime with local D1 and Queues · **C** concurrency or fault injection (local) · **H** hosted (needs approval) · **R** review or drill.

| # | Scenario | Expected | Source | Verify |
|---|---|---|---|---|
| P1-1 | Observation with a new event | Snapshot, event and outbox row commit together | #24, #18 | U |
| P1-2 | Same observation replayed (any time later, outbox purged) | No new event or outbox row | #24 | U |
| P1-3 | D1 error inside the recording batch | Nothing written; caller retries | A | C |
| P1-3a | Timeout after the batch committed (record, reserve, claim, token issue) | Retry is harmless: no duplicate event or outbox row; a double reservation over-counts (safe); a re-claim is the same lease | A (D1 never retries writes) | C |
| P1-3b | Two observations recorded in one context | Separate guard IDs; both commit | review 1 M9 | U |
| P1-4 | Crash after commit, before enqueue | Sweeper dispatches within 5 min | #24 | C |
| P1-5 | `sendBatch` throws (queue outage) | Rows back to pending with backoff; nothing lost | #24 | C |
| P1-6 | Send succeeds, marking `enqueued` fails | Re-sent after the lease; consumer processes once | A | C |
| P1-6a | Consumer marks `done` before the dispatcher marks `enqueued` | Row stays `done` | review 1 H5 | C |
| P1-7 | Same message delivered twice, including concurrently | Execution claim: the duplicate retries; handler DB effects and `done` commit once | A, F6 | C |
| P1-8 | Message lost (never delivered, or retention expired) | Sweeper re-enqueues once `expected_by` passes | #24 | C |
| P1-8a | Message still in its retry schedule | Not resent, not parked | review 1 H5 | C |
| P1-8b | Old message arrives after the sweeper reset the row, or its DLQ copy arrives after a newer attempt | Stale attempt: acked and dropped, row untouched; the new attempt completes | review 1 H5, F4 | C |
| P1-9 | Transient handler failure | Retried with backoff; succeeds; one effect | #24 | U |
| P1-10 | Handler fails past `max_retries` | DLQ consumer marks `dead` + alert; event kept | #24 | U, H |
| P1-11 | Operator replays dead rows | Processed once | #24 | U |
| P1-12 | Poison message (bad body, unknown kind) | `parked` + alert, acked, no retry storm | #24 | U |
| P1-13 | Two dispatchers racing on the same rows | Each row leased by one; worst case a duplicate send, handled by P1-7 | #24 | C |
| P1-14 | Incomplete or failed provider response | Last-known-good kept; error recorded | #18 | U |
| P1-15 | Older provider version arrives after a newer one | Ignored | #18 | U |
| P1-16 | 50 installations request work for one show | One work item | #24 | U |
| P1-17 | Two runners claim the same work | One lease; the stale holder commits nothing | #24 | C |
| P1-18 | Runner crashes holding a lease | Reclaimed after 5 min | #24 | C |
| P1-18a | Priority request while the item is leased | Honored at completion | review 1 M11 | U |
| P1-19 | Provider outage | Backoff, parked after 8 failures, bounded calls; alert | #24 | U |
| P1-20 | Concurrent reservations for the last units | Never exceeds the planning limit | #24 | C |
| P1-21 | Provisional work exhausts its 80-unit reserve | Deferred; normal work unaffected | P #18 | U |
| P1-22 | Reservation holder crashes | Settled as used after 10 min; a late `commit` does nothing | R | U |
| P1-22a | Reservation at a period boundary | New bucket created in the same batch; limits applied | review 1 M10 | U |
| P1-23 | Provider header reports higher usage | `used` raised, never lowered | R | U |
| P1-24 | `motn_enabled=false` or `dispatch_enabled=false` | No reservation (`provider_disabled`) or dispatch; work waits; no stale-dispatch alert | #24, L6, F10 | U |
| P1-25 | Global counter at its limit, concurrent increments | Exactly the limit admitted | spec §8 | C |
| P1-26 | Maintenance mode on, longer than the retry budget | Consumers ack and drop, cron skips, writes refused; after maintenance every row is processed; nothing reaches the DLQ | spec §2.8, review 1 H4 | U |
| P1-27 | Schema older than the code needs | Read-only mode + alert | #24 | U |
| P1-27a | Additive migration N+1 applied before code N+1 deploys | Code N keeps writing | review 1 M8 | U |
| P1-28 | Migrations on empty and previous-version DBs | Apply cleanly; FK and integrity checks pass | #24 | U |
| P1-29 | Each job's scans | Use indexes (query plan) | R | U |
| P1-30 | Heartbeat stale | Alert raised once (deduplicated) | #24 | U |
| P1-31 | Retention backlog | Purged in bounded batches over runs; shared events kept | #18 | U |
| P1-32 | Logger given secrets, tokens, JWS, Watchlists | Redacted or dropped | spec §3.4 | U |
| P1-33 | Code path writes outside `guardedBatch` | CI test fails | R | U |
| **P1-R1** | **In-flight writer holding the pre-maintenance fence, restore to a point with the same fence** | **Commits nothing (step-1 fence bump, then deadline)** | **ChatGPT (a), matrix 23g** | **C, H** |
| **P1-R2** | **Writer started after step 1 (cached maintenance) commits after the restore** | **Fence mismatch, nothing committed** | **ChatGPT (a)** | **C** |
| **P1-R3** | **Pre-restore queue message (main or DLQ) delivered after the restore** | **Acked and dropped; the restored row is re-dispatched and processed** | **ChatGPT (a)** | **C, H** |
| P1-R3a | Consumer isolate with a stale cached fence receives a current message | Uncached re-read; processed, not dropped | review 1 H3 | U |
| **P1-R4** | **Token registered after any restore (runbook, dashboard outside it, undo restore)** | **New random version never equals a pre-restore one; delayed APNs failure for an old version disables nothing; nothing compares versions by order** | **ChatGPT (b), matrix 40b** | **U, H** |
| P1-R4a | Restore outside the runbook | Cron detects rewound canary or seq, sets maintenance, critical alert; recovery via `--already-restored` marks pending rows `uncertain` | review 1 H2, F1 | U |
| P1-R4b | Two maintenance crons overlap | No false restore detection | acceptance M2 | C |
| P1-R4c | Delayed pre-restore APNs failure after a restore brings back the earlier token version | Commits nothing (expired, then fenced); a failure for a post-restore-point version matches nothing | ChatGPT follow-up 3 | U, H |
| P1-R5 | Quota after restore, including a crash after the provider call, a bucket missing at the restore point, and provisional usage | Runbook step 6 SQL: open reservations settled as used; `used` and `provisional_used` ≥ checkpoints; missing bucket recreated with checkpointed limits; never under-counts | R, review 1 M10, F3, M3 | U |
| P1-R6 | Runbook out of order, repeated, aborted after step 1, undo restore, restore across a migration | Refused before touching either DB, no-op, or the documented path (§2.6); step 2 refused before the 11-min drain | review 1 M7, H1, M4 | U |
| P1-R7 | Journal pending row: crash before commit, or main commit then journal-finish failure | Resolver waits for deadline + 2 min, then `committed` iff the `op_id` is in `security_ops` | spec §2.8, review 1 H1, F2 | C |
| **P1-R7a** | **Slow writer commits its main batch after the old 2-min resolver threshold** | **Resolver hasn't touched the row; writer marks it `committed`; it is replayed after a restore** | **ChatGPT (a), review 1 H1** | **C** |
| **P1-R7b** | **Resolver started before maintenance reads a restored main DB** | **Its journal write fails the maintenance and journal-fence gate** | **ChatGPT (a), review 1 H1** | **C** |
| P1-R8 | `unixepoch('subsec')` available in D1 | Not needed: `julianday` everywhere | review 1 M6 | U |
| P1-R9 | A second operation on a subject while the first is pending (e.g. a reversing op) | Refused `subject_busy` until the first resolves; then proceeds | F2 | C |
| P1-R10 | Replay after restore, including an op already present and a later reversing op | Applied in `seq` order; present ops skipped; final state equals the pre-restore timeline | F2 | U |
| P1-34 | Two workers classify against the same snapshot revision | The second gets `conflict`, writes nothing | F5 | C |
| P1-35 | Worker lost its work lease before recording | `lease_lost`, writes nothing | F5 | C |
| P1-36 | Same version, same payload / different payload | No change / applied as a correction with events | F5 | U |
| P1-37 | Duplicate event keys in one observation | Rejected before any write | M1 | U |
| P1-38 | Priority request during outage backoff | `due_at` never before `backoff_until` | F7 | U |
| P1-39 | Reservation reused after release, dispatch or settlement; over-sized reservation; dispatch in a later period | Refused | F8 | U |
| P1-40 | Journal retention | Old resolved rows purged in batches; pending and unreviewed uncertain rows never purged; reviewed uncertain rows 90 days after review | F11, follow-up 1 | U |
| P1-42 | Call within 60 min of the period end; anchor day 29–31 | Refused | follow-up 2 | U |
| P1-43 | Provider charges more than reserved | Charged in full, re-checkpointed, alert (critical at hard limit); admission stops | follow-up 2 | U |
| P1-44 | Quota after restore with released reservations | Over-count ≤ released + unused units; never under | follow-up 2 | U |
| P1-41 | Consumer check fails transiently (D1 blip) | That message retried, nothing marked dead | M5 | C |
| P1-C1 | Cost at modelled load | Within $5–10 (MotN excluded) | #24 | H (usage_daily) |

**Local test limits (review 1 L16).** "C" rows are deterministic interleaving simulations in one process (hooks between statements and around `sendBatch`), not true parallelism; D1's single-threaded execution makes these interleavings the relevant ones. The database clock can't be mocked, so deadline tests inject a past deadline. Time Travel's cancellation of in-flight queries, `sqlite_sequence` access on hosted D1, and pause/resume delivery are checked only in the hosted drill.

**Restore simulation locally:** a test snapshots all main-DB tables, including `sqlite_sequence`, then later replaces the database contents with the snapshot. That reproduces the rewind (including AUTOINCREMENT) that a Time Travel restore causes, so P1-R1 to R5 run deterministically. The hosted drill checks the same rows against a real restore.

---

## 12. Open items for review

1. [R] `MAX_WRITER_AGE` 10 min and the 11-min drain (plus queue pause). Shorter drains need shorter deadlines, which would abort legitimate slow Apple calls. Is the longer maintenance window acceptable? (Restores should be rare and are owner-run.)
2. [R] Dropping pre-restore queue messages rather than processing them against restored data.
3. [R] Over-counting crashed reservations as used.
4. [U] MotN cycle anchor date (owner to confirm from the MotN dashboard before #26).
5. [R] Retention values marked [R] in §8.
6. [U] Hosted behaviors in §10 (needs approval).
7. Hosted D1's SQLite version (`subsec`) and `sqlite_sequence` access [U]: startup check and hosted drill.
8. Tooling: **decided Dec 19** by the owner: TypeScript with Cloudflare's Vitest integration (dev-only dependencies; no runtime dependencies in Phase 1).

---

## 13. Review log

**Review 1: fresh-context Claude reviewer, Draft 1 (Dec 19).** Approvable with changes: 5 High, 7 Medium, 5 Low. It confirmed the main-database write path meets criterion (a) within the runbook. Draft 2 dispositions:

| ID | Disposition |
|---|---|
| H1 resolver and journal unfenced | Fixed: deadline on journal rows, resolver waits deadline + 2 min, journal writes gated on maintenance and a journal fence, final update `WHERE outcome='pending'` (§2.7). |
| H2 token versions depend on the runbook | Fixed: random 128-bit versions, equality only (§2.4). Added restore-outside-runbook detection. |
| H3 consumer fence handling | Fixed: message fence is the dispatcher's, fence never cached, DLQ consumer checks too, `fenced` isn't a failure (§2.2–2.3). |
| H4 maintenance burns retries | Fixed: queue delivery paused during the runbook; consumers ack and drop in maintenance; sweeper recovers (§2.3, §5). |
| H5 outbox holes | Fixed: `AND state='leased'`, done from any state, `expected_by` from the retry schedule, bounded claim (§5). |
| M6 clocks, `subsec` | Fixed: start from the DB clock; startup check with fallback (§2.2). |
| M7 runbook states | Fixed: aborted, undo, migration, replay margin (§2.6). |
| M8 schema check | Fixed: `minSchema` plus a breaking version (§9). |
| M9 attempt ID reuse | Fixed: fresh guard ID per batch; context ID for leases only (§3). |
| M10 quota | Fixed: checkpoint before the call, provisional in both totals, bucket upsert, `commit WHERE state='reserved'` (§2.5, §7.1). |
| M11 request during lease | Fixed: `requested_due_at` (§6). |
| M12 timeout after commit, scan | Fixed: unknown-outcome rule and rows P1-3a; outbox select by `event_key` (§3, §4). |
| L13, L17 alert noise | Fixed: suppressed during maintenance or when dispatch is disabled. |
| L14 replicas | Fixed: fence and clock read from the primary (§2.2). |
| L15, L16 local limits | Stated (§11, §12). |

**Review 2: ChatGPT (independent design review of Draft 2, relayed by the owner, Dec 19).** Targeted revision required. Approved: random token versions, the 10-min writer deadline and 11-min drain, dropping pre-restore messages, over-counting uncertain reservations. Criterion (a): conditional pass (runbook restores); criterion (b): pass. MotN anchor date not a blocker. Cost estimate reasonable. Hosted validation required before acceptance. No further comprehensive review; a focused check of these corrections is enough. Draft 3 dispositions:

| ID | Disposition |
|---|---|
| F1 runbook-only restores | Fixed: runbook is the only supported method; canary is detection only, suspends, recovery via `--already-restored`; limits of the undetected window stated (§2.2, §2.4, §2.6). |
| F2 operation IDs, ordering, replay | Fixed: `op_id` in `security_ops` in the same batch; resolver checks the specific op; per-subject serialization; `seq`-ordered idempotent replay; `uncertain` handling (§2.7). |
| F3 provisional high-water, cycle boundary | Fixed: provisional high-water and limits checkpointed monotonically before the call; step 6 settles open reservations and upserts buckets; reservations charged to their own period (§2.5). |
| F4 dispatch attempt IDs | Fixed: `dispatch_id` per claim, in messages, scoping consumer, retry and DLQ updates (§5). |
| F5 stale snapshots | Fixed: `expectedRevision` + lease gate, `conflict`/`lease_lost`, equal-version rules (§4). |
| F6 execution claim | Fixed: `run_owner`/`run_until`; DB effects commit with `done` under the claim (§5). |
| F7 backoff bypass | Fixed: `backoff_until` floor on requests (§6). |
| F8 reservation reuse, max cost | Fixed: `dispatched` state, one-way transitions, per-reservation cap (§7.1). |
| F9 orphan rule | Fixed in the retention table (§8); implemented in #25. |
| F10 idle consumer alerts | Fixed: consumer heartbeat alerts only when work waits; dispatch heartbeat ignored while disabled (§8). |
| F11 journal retention | Fixed: 90 days after resolution, never pending (§2.7, §8). |
| F12 wording | Fixed (§2.4). |

---

**Review 3: ChatGPT focused review of Draft 3 (Dec 19).** Approved with targeted follow-ups; all twelve earlier findings substantively addressed. No further comprehensive review. Proceed to hosted validation after separate deployment approval; don't close #24 until the hosted acceptance criteria pass.

| Follow-up | Phase 1 correction (done) | Deferred, with the issue that owns it |
|---|---|---|
| 1 Journal retention (Medium) | Uncertain rows are never purged before the owner's review; retention starts at `reviewed_at`; `review` runbook command; test. | #25: classify each journaled action for uncertain handling and attach the review to the replay decision. |
| 2 Quota accounting (Medium) | Over-count bound defined and tested; 60-min boundary blackout before period end on the DB clock; anchor days 1–28; overrun charged, re-checkpointed, alerted; tests. | #26, before live MotN: owner confirms the anchor date and whether MotN's cycle is UTC; verify per-call unit cost and the usage header against the dashboard; an owner-run, approved script to lower `used` after manual reconciliation (Phase 1 can only raise it). |
| 3 Restored token versions (Low) | Test P1-R4c: a delayed pre-restore APNs failure can't disable a restored version. | #27: the APNs failure path must use the delivery's own context, consumer attempt checks and `disableTokenVersionStatement` (equality on the version the delivery used); hosted drill repeats P1-R4c. |
| 4 Summary accuracy (Low) | #24 summary now says detection can take longer than 5 minutes and that a restore that rewinds neither indicator may go undetected. | None. |

## 14. Implementation notes and acceptance review

**Implementation acceptance review (fresh-context Claude, of the Draft 2.1 code, Dec 19):** accept with follow-ups; 1 High, 6 Medium, 10 Low, plus coverage gaps. All are fixed in the Draft 3 code:

| ID | Disposition |
|---|---|
| H1 drain not enforced | `drain_started_at` set after the step-1 main fence; step 2 SQL refuses until 11 min have passed. Tested. |
| M1 duplicate event keys | Rejected before any write. Tested (P1-37). |
| M2 overlapping canary runs | Marks read before the increment. Tested (P1-R4b). |
| M3 quota restore missed buckets | Step 6 upserts with checkpointed limits; TS path removed so the runbook SQL is the only path. Tested (P1-R5). |
| M4 runbook acted before checking the step | Read-only `check-step.sql` first; step 6 journal SQL gated. Tested. |
| M5 consumer blips made rows dead | Per-message `try`; retry only that message. Tested (P1-41). |
| M6 no recovery path for an outside restore | `--already-restored`. Tested. |
| L1–L8 | Bash 3.2 empty arrays; bookmark, epoch, canary validation; uncached maintenance confirmation; per-call attempt IDs; fenced handler errors dropped; kill switches in `reserve`; consumer heartbeats and usage; journal and counter retention, claim ordering. |
| L9 actions without a resolver predicate | Gone: the resolver checks `op_id`. |
| L10 hosted D1 behaviors | Added to hosted validation (§10). |

**Notes found while building (none changes a reviewed decision):**
- **Clock:** `julianday` everywhere instead of `unixepoch('subsec')`.
- **Resolver runbook window:** during maintenance the 5-minute cron runs only the resolver, and only while `runbook_step = 1`, with writes gated on step 1.
- **Already-restored path needs no drain:** step 1's fresh fence already stops every writer against the restored DB, and the journal gate freezes pending rows.
- **Quota restore:** open reservations in the restored DB are settled as used before the checkpoint upsert, so they count once.
- **Indexes:** the outbox and work claims are `UNION ALL`s of limited, ordered, indexed scans; the step-4 replay list uses `INDEXED BY journal_at`.
- **Write-discipline test (P1-33)** now also catches write statements executed with `.first()`, `.all()` or `.raw()` (for example with `RETURNING`).
- **Handler contract:** handlers return their database effects instead of writing them, so #27's `fanout` handler commits delivery rows with `done` under the execution claim.

**Focused re-review (fresh-context Claude, of the Draft 3 code):** accept with follow-ups; verified F1–F12, H1 and M1–M6 as fixed. Its findings, all fixed: (Medium) the step-1 resolver could mark pending rows `failed` against an already-rewound DB in the `--already-restored` flow; (Low) the checkpoint CLI printed nothing under paths with spaces; no retry for a failed Time Travel call; step 4 recorded before the replay; the sweeper could park a row during a live run; two test comments overstated what they prove.

**Test evidence (Draft 3.1):** 105 tests in 7 files, run in workerd with local D1; `tsc` clean; `wrangler deploy --dry-run` succeeds (36.6 KiB, 9.4 KiB gzip). Every P1 row is covered locally except the hosted-only (H) parts: real Queues redelivery and pause/resume, a real Time Travel restore, hosted D1 `meta.changes` and `--json` shapes, and measured cost.

### 14.x Hosted runs 2 and 3 (2026-12-19, commit bec5109)
- Bookmark probe (characterization only; sets no bound): bookmarks captured right after a write restored exactly (3/3). `time-travel info --timestamp` at the write time, and 5 s later, returned the bookmark from before that write (6/6). Writes were ~22 s apart; only two offsets tried.
- Drill run 3: all checks passed except the restored-data match; the timestamp-derived bookmark landed before v1 (runbook printed latest write 23:10:05Z vs requested 23:11:00Z). Writer A fenced, writer B expired, no token-version reuse, outbox recovered.
- False `heartbeat_stale:maintenance` on a job's first run (no success yet) found and fixed: watchdog judges a first run by its start time; a failed first run is stale.
- Observed, not guaranteed: in these runs a timestamp lookup returned the bookmark from before the latest write. Cloudflare doesn't document this as a rule, and the procedure must not rely on it either way (earlier, exact, or later landing).
- Why recovery is safe wherever a timestamp restore lands: (1) the fence and the 10-minute DB-clock deadline block every writer that predates the restore, independent of the restored state; (2) token versions are random 128-bit values, so no reuse depends on what was restored; (3) step 4 lists every committed/uncertain journal row from the last 31 days with no time window, and replay skips any op_id the restored DB already has, so landing earlier than asked loses no security operation; (4) the runbook prints where the restored data ends, and the owner uses step 2r with another bookmark if it's wrong.
- Drill changes for run 4, covering both scenarios: a journaled op (op1) is written with v1/e1. Step 2 restores from the timestamp lookup (the owner's normal path) and the drill records where it landed, then requires step 4 to list op1 for replay. Step 2r then restores to a bookmark captured right after op1 and requires an exact match (v1 and op1 present). New writer C opens after the step 1 fence bump and writes after both restores inside its deadline, so only the fence can stop it.

### 14.y Hosted run 4 (2026-12-20, commit 3831601): PASS
- Exit 0, no FAIL/TIMEOUT. Cleanup verified (no D1, no queues, Worker gone).
- Timestamp restore (requested 00:25:58Z) landed early again: runbook reported latest write 00:19:14Z (~7 min before), v1 and op1 absent, op1 listed by step 4 for replay. Step 2r to the captured bookmark: exact (v1 and op1 present). Observed gaps differ between runs (one write in the probe, ~7 min here): no rule, no bound. Captured bookmarks exact in 4/4 cases (also only an observation).
- Criterion (a): writer A fenced (mid-drain), B expired (deadline), C fenced by the fence alone, writing ~284 s after the restores inside its deadline. Criterion (b): v4 not reused.
- False heartbeat_stale:maintenance alert gone.
- Not yet shown: steps 3–7 running on timestamp-restored data with an actual replay (needs #25 replay handlers). Non-journaled writes in the gap are lost if an early timestamp restore is kept; the "Latest write" line covers some tables only, so it is a guide. Follow-ups: #25 drill on timestamp-restored data with real replay; runbook guidance to record a bookmark before risky changes (migrations).
