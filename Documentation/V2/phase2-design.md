# NextSeason V2 monitoring: Phase 2 registration, entitlements and Watchlist sync design (Draft 3.1)

> **Repository note (December 31, 2026).** This is the full Phase 2 design for [#25](https://github.com/Trial-by-Fyre/NextSeason/issues/25), added at the owner's request so the project's history doesn't depend on an assistant's private notes. Below this note, the text is unchanged from the working document: it was written before and during implementation, so its status line, "next" steps and open items describe that time. Its header says "No code" because none existed yet. "The spec" is the Phase 0 protocol, posted in [#23](https://github.com/Trial-by-Fyre/NextSeason/issues/23). The Phase 1 design is in [`phase1-design.md`](phase1-design.md), with its records in [#24](https://github.com/Trial-by-Fyre/NextSeason/issues/24).
>
> **Where the final code differs.** The code in `Server/` and the records in #25 are authoritative.
>
> | Design text | Final code |
> |---|---|
> | §5.3 rule 3, §17 item 17: a lookup's status is ordered by the `signedDate` of its renewal info | Ordered by the lookup's start time on the database clock, still under the version check (the R5 fallback in §18). Sandbox showed `signedDate` tracking the response time, but Apple doesn't document that. |
> | §5.3: an authoritative status signed after the revocation reinstates a refunded transaction | A lookup reinstates it only if Apple signed that transaction, without a revocation, after signing the revocation. Ties favor the refund. The lookup's own ordering key is never used for this. |
> | §5.2–5.3: a status that loses on ordering is dropped | A newly received notification that loses to a stored lookup but disagrees with it causes one more lookup. A lookup already in flight can't cancel that. |
> | §3.2: App Attest extensions are always required | Devices before iOS 27 don't send them, so they are accepted on a narrower check, controlled by `legacy_attestation_enabled`. iOS 27 and later keep the strict check. |
> | §18, "focused follow-up fixes", Q2: Apple's account bindings aren't journaled | They are journaled as `apple_fact` in the cases listed under "final review points" at the end. |
> | §2.1: `http/router.ts` | Routing is in `src/http/entry.ts`. |
> | §11: migration `0002` | Main migrations `0002` to `0006`, journal `0002` and `0003`. |
> | §13, §16: hosted drill and Sandbox checks are planned | Both were run. Sandbox couldn't produce refunds or reversals. |
>
> Details: [drill results](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-7923501339), [device and Sandbox results](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-8209375682), [decisions](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-8236316575), [review findings and coverage gaps](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-8236317248), [server follow-ups](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-8236539875), and the closing report in #25.

Issue #25 · Draft 3.1 (after reviews 1–3, see §18) · December 20, 2026 · Author: Claude Code (Opus 5.5)
Status: **Approved for implementation (ChatGPT review 3, Dec 20), with conditions R1–R5 incorporated in Draft 3.1 (§18).** Next: 2a server, then 2b iOS client core, each with independent behavioral acceptance review and hosted validation. Review 1 (fresh-context Claude, Draft 1) and review 2 (ChatGPT, Draft 2: targeted revision, F1–F15) are resolved; §18 has both disposition tables. No new product decisions were needed. No code. Builds on the final Phase 0 protocol (Draft 3.2, #23, "the spec") and the merged Phase 1 foundations (#24, PR 30, "Phase 1", design Draft 3.1). Where this draft changes or sharpens the spec or Phase 1, the change is marked **[refines §x]**.

Evidence tags as in the spec: **[A]** documented platform rule (cited), **[P]** product decision (#18, D23-n, or D25-n below), **[U]** unverified assumption with the test that settles it, **[R]** recommendation for reviewers to challenge.

---

## 0. Scope, risk, decisions

**Risk: High.** Authentication, subscription eligibility, privacy, data preservation and restore safety (#25).

**Phase 2 builds, on Phase 1's write path, journal and runbook:**
1. The HTTP layer: router, entry checks, authentication, the error model and logging for every endpoint in spec §3.1.
2. Identity: challenges, attested registration, provisional registration, renewal and upgrade, credential rotation, user deletion, and the owner's reset, suspend and unsuspend scripts.
3. **The security-operation catalog and its replay handlers** (Phase 1 left these to #25): every journaled action, whether it is safe to apply when its outcome is uncertain, the step 4 replay tool, and #25's part of runbook step 5.
4. Entitlements: StoreKit evidence verification, the App Store Server API client, signed-time fact merging, the effective-plan function, link admission and displacement, the 72-hour operational grace, App Store Server Notifications V2 ingest, notification-history recovery, the daily status job, and complimentary claims with owner approval.
5. Watchlist snapshot sync, unknown-show handling, new-show admission quotas, the per-installation monitoring projection, and the monitored country.
6. APNs token registration, moves and versions (the delivery side stays in #27).
7. `GET /v1/installations/current` readiness, with server push kept off until #27.
8. Lifecycle jobs: orphan purge, tombstone purge, provisional non-use expiry, claim expiry, retention of subscription facts.
9. **The hosted timestamp-restore drill** from #25's acceptance criteria (§13), on throwaway resources after separate owner approval.
10. An iOS client core behind an off switch (§12, D25-1).

**Phase 2 does not build:** provider polling, baselines or `refreshPending` fulfilment (#26); fan-out, APNs sending, the readiness background push and `POST /v1/reconcile` event delivery (#27; Phase 2 stores the inputs those need); iOS cutover, region UI, catch-up UI and copy (#28); rollout (#29).

**Decisions.**
- **D25-1 (owner, Dec 20):** #25 includes the iOS client core (App Attest enrollment, Keychain credential, evidence submission, Watchlist sync queue) behind an off switch, with no UI or cutover, staged after the server (2a server, 2b client). #28 keeps cutover, region UI and catch-up.
- Every other product question #25 depends on was settled in #18 and #23: device limit, displacement and its rate limit (D23-3/6/7), provisional lifetime (D23-2), 1,000-show ceiling (D23-1), server-data deletion (D23-4), 72-hour grace, complimentary migration, Watchlist snapshots, lifecycle and retention, and regional monitoring with `request.cf.country` as a hint (#18 comment 7855543466).
- **D25-2 (owner confirmed Dec 20):** D23-7 says every installation *receiving Plus-level monitoring* counts toward the limit of 10. Suspended, reset and quarantined installations receive no monitoring at all, so this draft excludes them from the count and from displacement candidates (§5.5). Otherwise a suspended copier would keep a slot, and a reset device that re-registers would hold two slots for up to 90 days.
- **Owner actions needed later, not decisions:** create an App Store Connect In-App Purchase key (for the Server API) and point the Sandbox notification URL at a test backend, only if the owner wants Sandbox StoreKit checks in hosted validation (§16). Both are remote changes needing approval.

**No commit, push, deployment, remote migration, Issue comment or App Store Connect change** without the owner's explicit approval.

---

## 1. Platform facts this design depends on

| Fact | Source |
|---|---|
| App Store Server API limits are per app, per endpoint, enforced hourly: 150 requests/s for Get All Subscription Statuses, Get Transaction Info and Get Notification History in Production; Sandbox gets 10%. A 429 carries `Retry-After` as a UNIX time in ms. Apple may change limits at any time. | [A] [Identifying rate limits](https://developer.apple.com/documentation/appstoreserverapi/identifying-rate-limits) (closes spec open item 5) |
| Notification history covers 180 days in Production and 30 days in Sandbox, 20 records per page with `paginationToken`. History reflects the state at send time; current state comes from Get All Subscription Statuses. | [A] [Get Notification History](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history) |
| Get All Subscription Statuses accepts any transaction ID. | [A] [Server API changelog 1.8](https://developer.apple.com/documentation/appstoreserverapi/app-store-server-api-changelog) |
| `appTransactionId` was added to `JWSTransactionDecodedPayload` and `JWSRenewalInfoDecodedPayload` in Server API 1.15 (Feb 2025). [U] Which device OS versions populate it in client-side `Transaction` JWS; the spec already treats it as optional. | [A] changelog 1.15 |
| Dec 16, 2026: subscription bundles added `revocationReason = 2` (revoked because the customer upgraded into a bundle) and `expirationIntent = 6`. NextSeason sells no bundles; both still map to "revoked" and "expired" in §5.3. | [A] changelog 1.26 |
| `@apple/app-store-server-library` is still 4.0.0 (npm, checked Dec 20). It must be imported lazily on Workers (spec §12). Its API client signs requests with `jsonwebtoken`, which Phase 0 didn't test on Workers. | [A] npm; [U] §5.2 avoids depending on it |
| `node-app-attest` is still 2.2.0. | npm, Dec 20 |
| D1: a batch is one transaction; zero-row writes don't roll back; ≤ 100 bound parameters per statement; statements ≤ 100 KB; strings and BLOBs ≤ 2 MB. Cloudflare recommends binding large values rather than writing them as literals to stay under the statement limit, so a 1,000-show snapshot (about 80 KB of JSON) bound as one parameter should be fine. The hosted P2-24 run confirms it. | [A] [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [Import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/); Phase 1 §1 |
| Transactions in D1 are documented for `batch()` (one batch = one transaction). The design relies only on that: owner actions and replay run as Worker batches (§3.7, §4.3). | [A] [D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/) |
| A D1 Time Travel restore rewinds the whole database, **including the main `config` table** (kill switches, `min_bundle_version`, caps). | [A] [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/); §4.1 `config_set` |
| `request.cf.country` gives an approximate, IP-derived country with no location permission. | [A] [Workers Request](https://developers.cloudflare.com/workers/runtime-apis/request/); #18 decision 7855543466 |
| Everything else (Queues, Time Travel, wall-time limits) as in Phase 1 §1. | |

---

## 2. Code layout and request pipeline

### 2.1 Modules (in `Server/src/`)
| Module | Contents |
|---|---|
| `http/router.ts` | Explicit `(method, path) → handler` table; no wildcards (spec §3.1). The notification path comes from a per-backend secret variable. |
| `http/entry.ts` | Entry checks, body limits, JSON parsing, error mapping, `waitUntil` contact updates. |
| `http/auth.ts` | Bearer parsing, verifier comparison, auth context, status gating. |
| `identity/*.ts` | Challenges, registration, provisional, upgrade, rotation, deletion. |
| `security/catalog.ts` | The security-operation catalog (§4): one definition per action used by both the live path and replay. |
| `entitlements/*.ts` | Verification, Apple client, facts merge, plan, links, notifications, history and status jobs, complimentary. |
| `watchlist.ts`, `projection.ts`, `apns-token.ts`, `current.ts`, `lifecycle.ts` | §6–§10. |
| `scripts/ops/security-op.sh` | Owner requests for journaled actions, executed atomically by the Worker (§3.7). |
| `security/owner-requests.ts`, `security/replay.ts` | The Worker side of owner requests and of runbook step 4 replay (§3.7, §4.3). |

### 2.2 Entry checks, in order
1. Route lookup; unknown → `404 not_found`.
2. `Content-Length` (and actual bytes read, capped) against the endpoint's limit (spec §8) → `400 payload_too_large`, before parsing.
3. **Open the request's contexts first** **[refines Phase 1 §3 order of use]**: `openContext` (uncached main fence and DB clock) and an uncached read of the journal flags (`maintenance_mode`, `journal_fence`). These are captured once and carried through the whole request, including `waitUntil` work and every journal write (`runJournaled` takes the captured journal fence instead of reading its own). Nothing later in the request opens a fresh context (F2).
4. Schema compatibility (Phase 1 §9) → `503 temporarily_unavailable`.
5. `maintenance_mode` from step 3 → `503 maintenance`, for every route except Apple notifications, which return `500` so Apple retries [A spec §4.6].
6. Per-endpoint flag (`registration_enabled`, `provisional_enabled`) → `503 registration_unavailable` / `provisional_unavailable`.
7. Per-IP limit (Rate Limiting binding, /64 for IPv6) for unauthenticated routes, then the global counter (Phase 1 `increment`) → `429 rate_limited` with `retryAfter`.
8. Authentication (§2.3) for authenticated routes, then the per-installation counter for the route.

**Why the order matters (F2).** Every security-relevant read (the authentication read, challenge reads, subscription facts read before an admission) returns the main fence in the same query, and the request continues only if it equals `ctx.fence`; otherwise `503 temporarily_unavailable`. Every write is a `guardedBatch` on `ctx` (fence and 10-minute DB-clock deadline) and every journal write is gated on the captured journal fence. A request that authenticated against the pre-restore database and stalled through a restore can't write: its main batches fail the fence (bumped at runbook step 1 and again at step 5) or the deadline, and its journal writes fail the journal fence (bumped at step 1). Test P2-45 pauses a request between context, authentication and write, runs the restore simulation, and resumes it.

Unknown JSON fields are ignored; wrong types or out-of-range values return `400 bad_request`. All IDs from clients are length- and charset-checked before use.

### 2.3 Authentication **[refines §2.1, §2.7]**
- Header `Authorization: Bearer nsc_<installationId>.<base64url(secret)>`. `installationId` must be a lowercase UUID; the secret must decode to exactly 32 bytes. Otherwise `401 unauthenticated`.
- Read the installation by ID (one indexed read). Compute `SHA-256("nsc-v1:" ‖ secret)` and compare with `credential_verifier` in constant time (`crypto.subtle.timingSafeEqual`).
- If that fails and `pending_verifier` is set and unexpired, compare with it; a match runs **promotion** (§3.5) before the handler.
- Only after a verifier match does the status decide the answer: `active` or `provisional` → proceed; `reset` → `401 credential_reset`; `suspended` → `403 installation_suspended`; `deleted` → `410 installation_deleted`; `quarantined` → `401 installation_quarantined`. A non-match always returns `401 unauthenticated`, so an installation ID alone reveals nothing.
- **Tombstones keep the verifier hash for their 30 days** so a client whose deletion response was lost still gets `410` [refines §2.7, which nulls credential fields]. The verifier is a hash that is never accepted as a credential (spec §2.1); every other secret-bearing field (pending verifier, key, public key, receipt) is nulled at deletion. [R]
- The authentication read selects the installation row and `(SELECT value FROM config WHERE key='fence')` together; a fence different from `ctx.fence` → `503` (§2.2).
- The auth context is `(installationId, credential_generation, status)`. Every mutation uses the installation guard (Phase 1 `guardedBatch` with `installation`), so a concurrent reset, rotation or deletion makes the write commit nothing (spec §3.2).

### 2.4 Contact tracking
`last_contact_at` drives orphan purge (§10) and least-recently-seen displacement (§5.5). Writing it on every request would cost a row write per call, so after the response, `waitUntil` runs one installation-guarded batch **only if the stored value is more than 1 hour old**. The same batch applies provisional renewal (§3.3) when `X-Attest-Attempt` is present. Failure is logged and ignored; the next request retries.

### 2.5 Errors and logging
Spec §3.3 codes, plus: `409 subject_busy` (retryable, `retryAfter` 60, while a journaled operation on the same installation is pending, Phase 1 §2.7), `503 apple_unavailable` (evidence could not be checked; the client retries later), `429 rate_limited` also covers the daily new-show creation budget (§6.4). Logging only through Phase 1's redacting `log()`; the redaction test gains fixtures for bearer tokens, verifiers, JWS, attestation objects, claim codes, APNs tokens and Watchlist bodies.

---

## 3. Identity

Spec §2 is the contract. This section adds only what implementation needs.

### 3.1 Challenges
`POST /v1/challenges`. `register` is unauthenticated; `upgrade` is authenticated and binds `installation_id`. One `INSERT` in a `write_guards` batch; the response is `{challengeId, challenge (b64url), expiresAt}`. TTL 24 h; purge 48 h after expiry (existing retention rule). The global and per-IP counters run before the insert.

### 3.2 Attested registration
As spec §2.4 steps 1–6. Implementation notes:
- `node-app-attest@2.2.0` is imported lazily inside the handler and wrapped in a module that pins the policy per backend: allowed AAGUID, `authenticatorExtensions: {required: true, allowedValidationCategories}`, RP ID `<TeamID>.<bundleID>`, and our leaf-validity check. A test asserts that `dev`'s development AAGUID and category 3 are rejected by `beta` and `prod` configurations.
- **Verification budget (F12) [refines spec §8 "30 concurrent"].** Workers has no shared semaphore, so a true concurrency limit isn't available; the design says so instead of calling a rate a concurrency limit. What it guarantees instead:
  - **Every cryptographic verification is counted**, not every request: an attestation, each JWS (including the nested transaction and renewal JWS inside a notification or a status response, and every history item). A request reserves its maximum count against the global hourly budget (`verifications`, 3,000/h starting value) **before** verifying, in one counter increment of N units, and is refused (`429`/`503`, or `500` to Apple) if the budget can't cover it.
  - **Per-request caps:** registration 1; evidence ≤ 6 JWS plus ≤ 2 per status response; a notification ≤ 3; a history page ≤ 20 notifications × 3. History recovery checks the budget per page.
  - **Per-invocation CPU ceiling:** `limits.cpu_ms` in `wrangler.jsonc` (starting value 300 ms) so one runaway request can't spend more [A [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)]; hosted validation measures real CPU and sets it.
  - Together these bound CPU per request and per hour. They don't bound how many verifications run at the same instant, which costs nothing extra on Workers.
- The commit batch (spec §2.4 step 6) uses a `write_guards` guard, then: consume the challenge `WHERE id=? AND consumed_at IS NULL AND expires_at > now`; insert the installation `SELECT … WHERE` the consume matched (`changes()` can't be read across statements, so the condition is `EXISTS (SELECT 1 FROM challenges WHERE id=? AND consumed_by=:guardId)`). A `UNIQUE` violation on `key_id` or `challenge_id` rolls the batch back; the handler re-reads and returns the replay `200` or `409 key_already_registered`.
- Registration is **not journaled** (§4.2).

### 3.3 Provisional registration and renewal
As spec §2.5, with these columns (migration §11): `provisional_idempotency_key`, `provisional_idem_expires_at` (24 h), `provisional_reasons_json` (counts of reported reasons, for the operator report only).
- **Admission** is one `write_guards` batch whose installation insert carries the cap subquery (`count(*) … status='provisional' AND provisional_expires_at > now < :cap`). A repeat with the same idempotency key and verifier within 24 h returns the existing installation if it is `provisional` or `active`; any other status returns its status error.
- **Renewal** runs in the contact batch (§2.4) when `X-Attest-Attempt: <reason>` is present: `provisional_expires_at = now + 30 d` only if `provisional_renewed_at < now − 24 h` and real use exists (`EXISTS` a usable token or `current_revision > 0` with at least one association). An **expired** provisional installation renews the same way, but its update also carries the cap subquery.
- **Non-use expiry** (lifecycle job, §10): provisional installations older than 7 days with no token and no accepted non-empty Watchlist get `provisional_expires_at = now`.
- Expired provisional installations keep authenticating; their projection (§6.6) turns monitoring off.

### 3.4 Upgrade
As spec §2.6. The guarded batch consumes the challenge and updates the installation `WHERE status='provisional' AND credential_generation=:gen AND EXISTS(consumed_by = :guardId)`. Its class becomes the attested class; `provisional_expires_at` is cleared; the projection is marked due (§6.6). Not journaled: a restore that loses it returns the installation to `provisional`, `GET /current` shows that, and the client upgrades again with a new key.

### 3.5 Rotation and promotion **[refines §2.2]**
- `POST /v1/credentials/rotate {newVerifier}` sets `pending_verifier` and `pending_verifier_expires_at = now + 7 d` in an installation-guarded batch (same verifier: idempotent; different while pending: `409 rotation_pending`). This step is not journaled: the old secret still works.
- **Promotion is journaled** (`credential_rotated`, with the new generation), because after it the old secret must never authenticate again, including after a restore. It runs through `runJournaled` with subject `inst:<id>` and the installation guard, then the original request proceeds with the new auth context. `subject_busy` → `409 subject_busy`.
- Rotation is requested only by the server: the owner script `rotation-required` (journaled, §4.1) sets `rotation_required_at`, and `GET /current` returns `attention: ["rotation_required"]`.

### 3.6 User deletion
`DELETE /v1/installations/current`, through `runJournaled` (`deleted`, payload carries the verifier hash so replay can recreate the tombstone, §4.1). **Allowed from `active`, `provisional`, `suspended`, `reset` and `quarantined`** (F11): for this route only, authentication accepts those statuses after a verifier match instead of returning their status error, so a user can always remove their data (spec §3.1 "any status except deleted"). The batch, after the installation guard: set `status='deleted'`, `deleted_at`; null `pending_verifier`, `key_id`, `public_key`, `receipt`, `app_transaction_id`, `country`; delete this installation's rows in **every private table**: `apns_tokens`, `watchlist_associations`, `entitlement_links`, `pending_links`, `deliveries` in every state (their `delivery_attempts` cascade), `challenges`; null `complimentary_claims.installation_id` and the installation IDs in `link_displacements`; clear `effective_plan`; bump the projection token of every other installation linked to the same entitlements (a slot was freed, §6.6). Approved complimentary claims and shared events stay [P #18]. **Completeness test (P2-46):** a test lists every table with an installation-ID column from `sqlite_master` and asserts that deletion and replayed deletion leave no row for the installation, so a table added later (for example #27's per-installation checkpoints) fails the test until it joins the deletion list. `204` only after the journal row is `committed` (spec §2.8). A repeat returns `410`. The client side (`deletion_pending`) is in §12.

### 3.7 Owner actions
`scripts/ops/security-op.sh <backend> <action> <subject> [args]`. Actions: `suspend`, `unsuspend`, `reset`, `rotation-required`, `complimentary-approve <claimId>`, `complimentary-reject <claimId>`, `complimentary-revoke <claimId>`, `slot-reassign <entitlement> <fromInstallation> <toInstallation>`, `displacement-reset <entitlement>`, `config-set <key> <value>`, `purge <installation>` (drills and support only).

**Every owner change to the main `config` table goes through `config-set`** [refines Phase 1 §7.3], except the runbook-managed keys (`fence`, `epoch_mirror`, `restore_canary`, `schema_version`, `breaking_schema_version`). A restore would otherwise silently undo a kill switch or a raised `min_bundle_version`.

**Atomic execution through the Worker (F4) [replaces Draft 2's rendered SQL].** D1 documents transactions only for `batch()`, so owner actions are executed by the Worker with the same `runJournaled` path as live operations: the effect statements and the `security_ops` receipt commit in one batch. There is still no admin HTTP endpoint (spec §1.6). Instead:
1. `security-op.sh` refuses while `maintenance_mode` is on or `runbook_step ≠ 0`, then inserts one row into the journal DB's `owner_requests(request_id PK, action, subject, args_json, requested_at, state, op_id, result_json)` with a fresh `request_id`. That is a single statement, so it is atomic, and re-running the script with the same `--request-id` is a no-op (lost CLI response).
2. A Worker job (every minute, and only while maintenance is off) claims up to 10 requested rows in order. For each it opens a fresh context, reads the subject state the payload needs together with the main fence (§2.2), builds the payload (verifier hash, claim fields, previous config value), and runs `runJournaled` with the captured contexts. The journal row and `security_ops` get the same `op_id`; the request row records `op_id` and the outcome. A stalled job is covered by the same fence, deadline and journal-fence rules as any request, and by the pending resolver.
3. The script polls the request row and prints the outcome. Competing changes to the same subject serialize through the journal's per-subject rule (`subject_busy` → the job retries next run), and conditions inside each effect (for example "only if both links exist") are evaluated inside the same transaction.

So multi-installation effects (slot reassignment, complimentary approval with linking, revocation) are all-or-nothing, and a retried request can't apply twice: the request row carries one `op_id`.

The action SQL is **the same file** replay uses (§4.3), so live and replayed effects can't drift. Scripts that read state (operator report, provisional report, claim list) are read-only SQL.

---

## 4. Security operations and restore **[completes Phase 1 §2.6–2.7]**

### 4.1 Catalog
Every journaled action is defined once in `security/catalog.ts`, used by the live path, owner requests (§3.7) and replay (§4.3): its subject, its payload, its effect statements, its **missing-row effect** (what replay does when the subject isn't in the restored DB), and its **uncertain effect** (Phase 1 §2.7: what replay does when the outcome is unknown). Rules for every action:
- **Idempotent.** Applying an operation twice leaves the same state as applying it once. A test runs every handler twice against fixtures and compares the database (P2-31).
- **Fail closed when uncertain.** An uncertain operation that tightens access is applied. One that loosens access is **not** applied: the subject is left as it is (already the stricter state) and the row is listed for the owner. Phase 2 doesn't use the spec's `quarantined` status for uncertain rows [refines spec §2.8 step 3]. A quarantined client re-registers on its next launch (spec §3.3), which would loosen access rather than tighten it.
- **Monitoring off in the same batch.** Every effect that removes an installation's access also sets `effective_monitoring = 0` on its associations, sets `needs_fresh_state` where that turned monitoring off, and bumps its `projection_token`. Every effect that changes another installation's links bumps that installation's token too (§6.6). Provider demand never waits for a later projection.
- **Every effect records itself** on its subject row: `last_security_op = op_id`, `security_changed_at = DB now` (a `config_ops` row for `config_set`). That makes a second application observable (§13).
- **The payload carries what replay needs** to act on a row the restore removed: the verifier hash, the claim's `app_transaction_id` and code, the previous and new config value, a token's hash and version (never the raw APNs token), the Apple fact being preserved.

| Action | Trigger | Effect (live and replay) | Missing-row effect | Uncertain |
|---|---|---|---|---|
| `deleted` | User `DELETE` | §3.6 | Insert a tombstone (`status='deleted'`, verifier hash from the payload) so the client still gets `410` | Apply. The journal row proves the user asked. |
| `purged` | Orphan purge job, `purge` script | Like `deleted`, but **the verifier hash is nulled**, so a returning device gets `401 unauthenticated` and re-registers automatically rather than entering `server_deleted` | Nothing (no tombstone is needed: `401` is the intended answer) | **Not applied**, listed. A purge whose outcome is unknown may have failed because the device had just made contact. |
| `credential_rotated` | Promotion (§3.5) | If restored `credential_generation` < payload generation: `status='reset'`, clear pending verifier, monitoring off, links `displaced`. Else nothing. | Nothing: the installation itself is gone, so the device gets `401` and re-registers, which is the same outcome as `reset` | Apply (worst case the device re-registers) |
| `reset` | Owner | `status='reset'`, `credential_generation = MAX(gen, payload gen)`, clear pending verifier, monitoring off, its links set to `displaced` | Stub row: `status='reset'`, verifier hash from the payload | Apply |
| `suspended` | Owner | `status='suspended'`, monitoring off, its links set to `displaced` (D25-2) | Stub row: `status='suspended'`, verifier hash, so the device gets `403` and doesn't re-register on its own | Apply |
| `unsuspended` | Owner | `status = payload.prior_status` (`active` or `provisional`) only if currently `suspended`; projection due | Nothing | **Not applied**, listed. The installation stays suspended. |
| `rotation_required` | Owner | Set `rotation_required_at` | Nothing | Apply |
| `config_set` | Owner `config-set` | Set the key to the new value | Insert the key | Apply only when the change **tightens** (turning off `registration_enabled`, `provisional_enabled`, `push_enabled` or a provider; raising `min_bundle_version`; lowering a cap or `push_rollout_percent`). Otherwise not applied, listed. |
| `complimentary_approved` | Owner | Claim `status='approved'`, `decided_at`; link every live installation that has submitted that `app_transaction_id` (§5.9), through admission | Recreate the claim row from the payload, then as live | **Not applied**, listed. The claim stays `pending`. |
| `complimentary_rejected` | Owner | Claim `status='rejected'` only if `pending` | Nothing | Apply |
| `complimentary_revoked` | Owner | Claim `status='rejected'`, `revoked_at = now` (terminal: resubmission is refused, unlike a plain rejection); delete its links; projection due for those installations | Recreate the claim row as revoked from the payload | Apply |
| `slot_reassigned` | Owner | Target link `effective`, source link `displaced`, if both exist; both installations' tokens bumped | Nothing | **Not applied**, listed |
| `displacement_reset` | Owner | Delete the entitlement's `link_displacements` rows | Nothing | **Not applied**, listed |
| `token_disabled` | #27 (APNs 410/400) | `disabled_version = token_version WHERE token_version = payload version`; `token_unusable_since` | Nothing | Apply (equality-guarded, Phase 1 §2.4) |
| `token_removed` (F1) | `DELETE /v1/apns-token`; a `PUT` whose `authorizationStatus` is `denied` or `notDetermined`; a `PUT` that replaces the installation's existing token with a different one; a token **moved away** to another installation (subject: the installation losing it) | Delete the subject's `apns_tokens` row **where `token_hash` and `token_version` equal the payload's** (so a newer token, or a later re-grant of the same token, is untouched), set `token_unusable_since`. One `PUT` may journal two of these, atomically (R1) | Nothing | Apply (tightens) |
| `apple_fact` (F9) | A verified fact that ends or restores access, merged from a notification, a status lookup or history: a revocation, a refund reversal, a confirmed-inactive status (2, 5, or 3 without grace) | Merge the fact again under the §5.3 rules (idempotent; signed-date ordering decides). Subject `sub:<originalTransactionId>` | Insert the fact rows (the subscription's facts are self-contained) | Apply: re-merging a verified Apple fact under the ordering rules is always correct |

**Order with later operations.** Replay applies rows in `seq` order, and each effect is conditional on the state it expects (for example `unsuspended` only from `suspended`). An unsafe uncertain row that was skipped therefore can't be "overridden" in a surprising way: later rows apply exactly as they would have to the stricter state. Example: an uncertain `unsuspended` followed by a committed `suspended` ends suspended either way.

**Owner review (F10).** `runbook.sh … review <op-id> applied|not_applied` (Phase 1) gains effects. `not_applied` records the decision only. `applied` submits the action as a new owner request (§3.7) with a fresh `op_id`, but the Worker first re-checks, inside the same transaction as the effect, that (a) no committed journal row on the same subject has a higher `seq` than the reviewed one, and (b) the subject is still in the state the reviewed action expects (for example still `suspended` for an unsuspend, claim not revoked for an approval). If either fails, nothing is applied and the script prints the intervening operation. An old approval or unsuspension can therefore never override a newer revocation or suspension. The review list prints the subject's current state and any later operations next to each row.

### 4.2 What is not journaled, and how a restore recovers it
| Lost by a restore | Recovery | Exposure |
|---|---|---|
| Registration or provisional admission after the restore point | Client's next request gets `401 unauthenticated`, clears its credential and registers fresh. | Old App Attest key is never re-registered; a new key is used. |
| Upgrade | Installation is `provisional` again; client sees that in `GET /current` and upgrades with a new key (§12). | Provisional limits for a short time. |
| Watchlist revision | Restored `current_revision` is lower than the client's acknowledged revision; the client resends with its next revision (§12 rule S3). | Monitoring of new shows waits for the resend. |
| A **new** token registration (not removals, moves or withdrawals, which are journaled as `token_removed`, §4.1) | Client re-sends its token when `GET /current` reports none or a different fingerprint (S4). | Until then that installation gets no pushes; local monitoring isn't affected by this. A withdrawn permission or a moved token never comes back (F1; the earlier accepted limitation is withdrawn). |
| Entitlement links, displacements, admissions | Re-run on the next evidence submission, which also re-links approved complimentary claims (§5.9). Restored links are internally consistent (≤ 10 effective). | Brief over- or under-admission. |
| Subscription facts that don't end or restore access (renewals, renewal info), notification UUIDs, history checkpoint | Facts that end or restore access are journaled (`apple_fact`) and replayed. The rest: the restored checkpoint is older, so the next history run re-reads from it and re-applies notifications idempotently (§5.7), and step 5 marks every subscription for a status refresh. | A renewal after the restore point is briefly unknown; §4.4 prevents that from downgrading anyone. |
| Account-change unlinking | Next complete evidence submission unlinks again. | A device can briefly keep a previous Apple account's Plus. |
| Provisional expiry, non-use expiry | Recomputed by the lifecycle job. | None. |

### 4.3 Replay (runbook step 4) **[refines Phase 1 §2.7 and runbook step 4]**
Replay uses Phase 1's `replayOperation`: one D1 batch per operation that inserts the `security_ops` receipt first (`ON CONFLICT DO NOTHING`) and gates every effect statement on that insert having happened in this batch. Effect and receipt are atomic (F4); an operation already present is skipped. Draft 2's rendered-SQL replay is withdrawn.

**Running Worker code during a restore without an admin endpoint.** `runbook.sh … 4` (after step 3) sets a new journal flag `replay_state = 'requested'` for this restore ID (`runbook_step` stays 3) and prints the candidate list. During maintenance the Worker's maintenance cron already runs only the runbook-window resolver (Phase 1 §14); it gains a second runbook-window job: while `runbook_step = 3` and `replay_state = 'requested'` for this restore ID, it replays candidates in `seq` order with the catalog handlers, up to its time budget per run, and records progress in the journal (`replay_progress_seq`). Each batch is guarded by a context opened during the run, against the restored database's fence. Journal writes made by this job are gated on `runbook_step = 3`, `replay_state = 'requested'` and the restore ID, so a job that overlaps a later step or another restore writes nothing. When every candidate is done, it sets `replay_state = 'done'` and stores the per-operation report. The owner reviews the report and confirms with `runbook.sh … 4 --replayed`, as before.

**Candidate selection (F3).** Phase 1 lists rows whose original time is within 31 days. That misses a repeated restore: an operation from day 1, lost by a restore on day 29 and replayed then, is lost again by a day-45 restore to a point between that restore and its replay, but its journal time is 44 days old. Draft 3 selects by **when the operation was last applied**, not when it first happened:
- the journal gains `last_applied_at`, set when the operation commits live and **every time replay applies it**;
- candidates are every `committed` row with `last_applied_at` within the last 31 days (the Time Travel window plus a day), and **every `uncertain` row not yet reviewed, regardless of age**;
- retention keeps a row for 90 days after `MAX(resolved_at, last_applied_at)` (Phase 1 kept it 90 days after resolution), and `security_ops` receipts for 40 days after their own `committed_at`, which replay refreshes. A row that could still be missing from any restorable state is therefore always selected, and `seq` order is preserved because candidates are still applied by `seq`.

**Report.** For every candidate: `applied`, `skipped (already present)`, `not applied (uncertain, unsafe; listed for review)`, or the missing-row effect used. Before and after the run, the job snapshots `security_ops` and each subject row's `last_security_op` and `security_changed_at` (§13).

**Uncertain rows** use their action's uncertain effect (§4.1). Rows from repeated `--already-restored` recoveries stay `uncertain` and listed until reviewed, whatever their age.

### 4.4 Runbook additions
- **Step 2 `--timestamp <iso>`:** looks up the bookmark with `wrangler d1 time-travel info --timestamp`, records it, prints it, then restores as before. This is the owner's normal path and the one the drill uses (§13).
- **Step 5,** `scripts/restore/sql/step5-identity.sql`:
  - Set `apple_lookups.refresh_required = 1, fetched_at = 0` for every subscription that has links, and `restore_refresh_until = now + 24 h` in `config`.
  - Set `projection_due_at = now` for every installation that isn't `deleted`.
  - **No-downgrade window (narrowed by F9):** while `restore_refresh_until` hasn't passed, `effectivePlan` (used by both `GET /current` and the projection, §5.4) doesn't lower an installation's plan because of a subscription still marked `refresh_required` — **unless that subscription has `confirmed_inactive_at` or a revocation of its granting transaction**. Revocations and confirmed-inactive statuses that the restore lost are already back by then, because step 4 replayed their `apple_fact` rows. The window therefore only protects genuinely unknown cases (typically a renewal after the restore point) and never reinstates known-inactive access. The status job (§5.8) refreshes those first, within the Apple budget. A restore can therefore cost a renewed subscriber nothing, and a subscription refunded after the restore point is inactive again as soon as replay finishes. [R]
  - Prints every `config` value that differs from the latest `config_set` journal row for that key, after replay, as a final check.
- Watchlists and tokens recover through the client rules in §4.2.

---

## 5. Entitlements

### 5.1 Evidence submission
`POST /v1/entitlements/evidence {evidenceRevision, appTransactionJWS, transactionJWS[], complete}` (spec §4.1 limits).

**Ordering (F5).** `evidenceRevision` is a client-side monotonic integer, shared by evidence and complimentary-claim submissions and kept with the credential. The installation stores `evidence_revision`. Apple facts are global, signed and order themselves, so they are merged whatever the revision (step 3). Everything that changes **this installation's** entitlement state (its recorded `app_transaction_id`, unlinking, admission, pending links) happens only in a batch whose guard carries `evidence_revision < :rev` and sets it. A delayed request for Apple Account A that completes after a newer request for Account B finds a higher stored revision, changes nothing installation-specific, and gets `409 stale_revision {currentEvidenceRevision}`; the client has already moved on. Equal revision is treated as a retry: the link step re-runs idempotently only if the recorded `app_transaction_id` matches.

**Partial submissions** may add links for the recorded Apple Account but never set or replace `app_transaction_id` and never unlink. A partial submission whose AppTransaction differs from the recorded one changes no links (its facts are still merged).
1. Verify the AppTransaction and each transaction with `SignedDataVerifier` (lazy import; online checks on; bundle ID; `appAppleId` in prod; this backend's environment). Non-Plus products (tips) are ignored, not errors. Any item that fails verification → `400 evidence_invalid` for the request, nothing written. Item `appTransactionId`, when present, must match.
2. For each distinct `originalTransactionId` (≤ 5), get the current status through the coalesced lookup (§5.2).
3. One `write_guards` batch merges facts (§5.3) for every verified item and status response.
4. One installation-guarded batch with `extraWhere: evidence_revision < :rev`: set `evidence_revision`; record `installations.app_transaction_id` (complete submissions only); account-change unlinking (complete submissions only, spec §4.1); link admission (§5.5) for each subscription **and for an approved complimentary claim with this verified `app_transaction_id`** (§5.9); `projection_due_at = now`; and a token bump for any other installation displaced by the admission.
5. Respond `200 {effectivePlan, planReason, links:[{kind, state}]}`, computed fresh (§5.4).

If Apple can't be reached in step 2, steps 3–4 still run with the JWS facts only, the lookup stays due, and the response is `202 {effectivePlan, planReason:"pending_verification"}`. Plus is never granted from JWS alone (spec §4.1, §4.3), and **an unverified subscription never takes a slot or displaces anyone** (§5.5, F7): the installation gets a pending link only.

### 5.2 App Store Server API client [R]
- Only two endpoints are needed: **Get All Subscription Statuses** and **Get Notification History**, at `api.storekit.apple.com` / `api.storekit-sandbox.apple.com` [A changelog, May 2026 domains].
- Requests are signed with a small ES256 JWT built with WebCrypto (`crypto.subtle.sign` with ECDSA P-256 over the imported .p8 key), not the library's `AppStoreServerAPIClient`, which pulls in `jsonwebtoken` and Node crypto. Responses are verified with the library's `SignedDataVerifier`, which Phase 0 validated on hosted Workers. A test-vector test checks the JWT against Apple's documented claims (`iss`, `iat`, `exp` ≤ 60 min, `aud: appstoreconnect-v1`, `bid`). Alternative for reviewers: use the library client and validate it under `nodejs_compat` locally and hosted.
- **In-flight ordering (F6):** before calling Apple, a lookup reads `sub_status.version` (a counter bumped by every status change) with the fence. When the response arrives, its explicit `status` is applied only if `version` is unchanged; if a notification or another lookup changed the status meanwhile, only the response's signed transaction and renewal facts are merged (under their own signed dates, §5.3) and the lookup is marked due again. A slow lookup can therefore never overwrite a status that arrived while it was in flight.
- **Coalescing:** `apple_lookups(original_transaction_id PK, fetched_at, lease_owner, lease_until, refresh_required, last_error_code)`. A lookup takes a 30-second lease with a guarded upsert; a request that finds a fresh result (`fetched_at` within 10 min, `refresh_required = 0`) uses the stored facts; a request that finds a live lease waits up to 2 s, re-reads, then answers from stored facts.
- **Budget:** global hourly counters per endpoint: statuses 3,000/h and history 300/h in Production, a tenth of that in Sandbox. These are far below Apple's 50% line (540,000/h per endpoint) and exist to bound our CPU and catch loops. A 429 sets a backoff until `Retry-After`; lookups during backoff answer from stored facts.

### 5.3 Facts merge
Spec §4.2 rules, as upserts whose `DO UPDATE … WHERE` compares signed dates, so a stale fact never overwrites a newer one:
- `sub_transactions`: immutable fields on insert; `expires_date` only when `excluded.expires_signed_at > expires_signed_at`; `revocation_signed_at = MAX(…)`; `reversal_signed_at` only from `REFUND_REVERSED` or an authoritative status for that same transaction signed after the revocation (spec rule 3); `is_upgraded` only rises.
- `sub_renewal`: newest `signed_at` wins; ties go to notifications (`source`).
- `sub_status` **[refines §4.2 rule 5; F6]**. Apple's status sources don't share one ordering timestamp: a notification has its own `signedDate`, but in a Get All Subscription Statuses response the `status` field has none; only the embedded `signedTransactionInfo` and `signedRenewalInfo` are signed ([StatusResponse](https://developer.apple.com/documentation/appstoreserverapi/statusresponse), [lastTransactionsItem](https://developer.apple.com/documentation/appstoreserverapi/lasttransactionsitem)). Precedence, per source:
  1. **Revocation facts** (a transaction's `revocationDate`, ordered by the `signedDate` of the JWS that carries it) beat any status for that same transaction, unless a later reversal fact exists (spec rule 3).
  2. **Notification status** (`data.status`) is ordered by the notification's `signedDate`.
  3. **Lookup status** has no signature time of its own. It is ordered by the `signedDate` of its embedded `signedRenewalInfo` (Apple signs those per response; [U] confirm in Sandbox that this is the response time) **and** applied only under the in-flight version check (§5.2). It never displaces a notification status with a later `signedDate`.
  4. Equal order keys: the inactive status wins (spec).
  `status_order_key` stores the key used, with its source.
- `confirmed_inactive_at` is set by a verified status 2, 5, or 3 without grace, or by a revocation of **the transaction that currently grants access** (`last_transaction_id`); cleared only by a newer verified status 1 or 4 whose `last_transaction_id` is unrevoked and unexpired **[refines §4.3]**. A notification about an **earlier** period's refund carries the subscription's current `data.status`, which is merged by rule 2 and therefore can't mark a newer active period inactive. A refund of an earlier, already-ended renewal is recorded on that transaction but doesn't end a current period. [U] Confirm in Sandbox what notifications and statuses a past-period refund produces (§16).
- Every merge statement also sets `projection_token = random, projection_due_at = now` for installations linked to that subscription (§6.6), in the same batch.
- A merge that records a revocation, a reversal or a confirmed-inactive status goes through `runJournaled` as an `apple_fact` operation (subject `sub:<originalTransactionId>`), so a restore can't lose it (§4.1, F9). For a notification, `subject_busy` → `500` so Apple retries.
- Facts for subscriptions with no links are stored too (cheap, and a later link needs them); §10 purges them.

### 5.4 Effective plan
`effectivePlan(installation, links, facts, claims, now, restoreWindow)` is a pure function (unit-tested against every spec §4.2–4.3 row). It returns `{plan, reason, validUntil, grantedBy}`:
- `plus / complimentary`: an **effective** link to an approved complimentary claim.
- `plus / verified`: an **effective** link to a subscription that is Plus under spec §4.2 (newest status Active or Grace, transaction not revoked or superseded, before expiry or grace end).
- `plus / verifying`: the same, except effective expiry has passed less than 72 hours ago without a newer verified fact and without `confirmed_inactive_at` (the operational grace, §5.6). This covers the ordinary renewal moment as well as Apple outages, so a renewal never shows a Free gap.
- `free / displaced`: the only Plus-granting links are displaced.
- `free / uncertain`: the 72-hour grace has passed without verification.
- `free / lapsed`: confirmed inactive.
- `free / none`: no links.
`validUntil` is the earliest moment the answer can change by time alone (expiry, grace end, uncertain deadline); the projection uses it to schedule re-evaluation.

**Effective plan is still derived, never authoritative when stored** (spec §4.2). §6.6 caches it to schedule provider demand; `GET /current` and #27's pre-send check compute it fresh.

### 5.5 Link admission **[refines §4.4]**
- **Pending links (F7).** A new link takes a slot (admission steps 1–2) or displaces anyone **only when its subscription is currently verified Plus**: the newest status is Active or Grace and its transaction is unrevoked and unexpired (`plus / verified` in §5.4, not the operational grace). Otherwise the installation gets a row in `pending_links(kind, entitlement_id, installation_id, app_transaction_id, created_at)` and Free-level monitoring. When a later fact makes the subscription verified Plus, the facts batch bumps the projection token of every installation with a pending link, and the projection runs admission for it (same ordered batch, so the limit still holds). Pending links count toward nothing and expire with the installation or after 90 days. An already-effective link keeps its slot through temporary uncertainty (below).
- **Who counts (D25-2).** Only links of **live** installations (`active`, or `provisional`) count toward the 10 and are displacement candidates. Suspended, reset, quarantined and deleted installations receive no monitoring, so under D23-7 they don't count. The `suspended` and `reset` effects also set that installation's links to `displaced` (kept, not deleted), so an unsuspended installation goes through admission again on its next evidence and can never push the count above 10. The live-status filter stays as defense in depth.
- **Link state is independent of subscription status.** A link stays `effective` while its subscription lapses or is uncertain, and keeps counting (D23-7). It stops being effective only by displacement, unlinking, account change, deletion or purge. So "regaining eligibility" after a lapse needs no re-admission; a displaced link is re-admitted only when that installation presents fresh evidence (spec §4.4, D23-6).
- **Least-recently-seen** uses `installations.last_contact_at` (§2.4), joined at admission, instead of a per-link `last_seen_at` that would need its own writes.
- **Displacement history** moves from `entitlement_counters.displacements_7d_json` to a table, `link_displacements(entitlement_kind, entitlement_id, at, displaced_installation_id, admitted_installation_id)`, counted with an indexed range query. The JSON column stays unused (expand/contract).
- The admission batch is the spec's ordered steps 0–3, each an `INSERT … SELECT … WHERE` or `UPDATE … WHERE` that includes `NOT EXISTS (an earlier step decided, keyed by :guardId)`. Step 2 also requires the requester to be attested (not provisional), and fewer than 3 `link_displacements` in 7 days.
- Flags for the operator report: > 5 displacements in 30 days, > 20 new links in 30 days, any step-3 outcome.
- `sandbox_store_build` installations in `beta`: a link is refused (`displaced`, flagged) when 20 such installations already hold effective links.

### 5.6 The 72-hour operational grace
**[refines §4.3 "when the check fails or can't run"]** The grace is **derived**, not triggered by a failed lookup: whenever (a) the newest verified status was Active or Grace, (b) `confirmed_inactive_at IS NULL`, and (c) effective expiry has passed, Plus continues until **effective expiry + 72 h** unless a newer verified fact says otherwise. That covers "not checked yet", "lookup failed" and "lookup succeeded but still shows the old expiry while Apple processes the renewal".
- `entitlement_counters.uncertain_since` is written **once** (guarded `WHERE uncertain_since IS NULL`) to the effective expiry the first time the grace is in use. It only pins the deadline: a later fact that moves `expires_date` without a new Active/Grace status can't extend it. Only an **affirmative** verified status (Active or Grace, from a notification or a lookup) whose `last_transaction_id` is unrevoked and expires in the future clears it (F6). A transaction fact alone (for example a client JWS or a history item with a later `expiresDate`) never clears the deadline or restores `plus / verified`, so repeated expiry updates without confirmed renewal can't extend the grace.
- The status job looks up every subscription whose effective expiry passed in the last 72 hours on each run (§5.8), so the grace normally ends within minutes of a renewal.
- After the grace: `free / uncertain`. Nothing is deleted.

### 5.7 App Store Server Notifications V2
`POST /v1/appstore/notifications/<secret path>`. Body ≤ 64 KiB [R].
- Verify `signedPayload`, then the nested transaction and renewal JWS. Backend environment check.
- **Verified with subscription data:** one batch inserts `appstore_notifications(notification_uuid)` with `ON CONFLICT DO NOTHING` and gates every fact statement on that insert having happened in this batch (`EXISTS … received_guard = :guardId`), so a duplicate changes nothing. `200`.
- Verified without subscription data or of an unknown type: record the UUID and type. `200`.
- Signature or format failure: `400`, counted; an alert at 10 per hour.
- Verification could not complete (OCSP or network): `500`.
- **History recovery (bounded and resumable, F13)** (daily, and after a restore): a run starts a **recovery window** `{startDate = checkpoint − 6 h, endDate = run start}` and stores it in `checkpoints` (`history_recovery`) with the next `paginationToken` and pages done. Each run processes at most 10 pages or 2 minutes, checks the verification budget per page (§3.2), applies each item like an ingest, and saves progress in the same batch as the page's facts. The next run resumes the stored window; only when `hasMore` is false does the main checkpoint advance to the window's `endDate`. [U] Apple doesn't document how long a `paginationToken` stays valid; if Apple rejects it, the run restarts the same window from the beginning, which is safe because applying is idempotent (UUID gating). History items reflect state at send time [A], so they only merge facts under the ordering rules; current state still comes from lookups. If the window would start before history retention (180 days Production, 30 Sandbox), every linked subscription is marked `refresh_required` instead.

### 5.8 Daily status job
Runs every 5 minutes on a small batch (≤ 50 lookups per run, inside the hourly budget), choosing subscriptions with effective **or pending** links (R4) in this order: subscriptions with only pending links and no successful lookup; `refresh_required`; effective expiry passed within the last 72 h (in grace) with no lookup in the last 15 minutes; effective expiry within the next 24 h; no lookup for 7 days. Each lookup merges facts as §5.3.

### 5.9 Complimentary claims
- `POST /v1/entitlements/complimentary-claim {evidenceRevision, appTransactionJWS, claimCode}`. The claim row itself is keyed by `app_transaction_id` and safe to upsert whatever the order; linking this installation, and recording its `app_transaction_id`, uses the same `evidence_revision` guard as §5.1 (F5). The code is generated by the app (8 characters, Crockford base32, shown in Settings) [R]. Verified AppTransaction required.
- Claim rules as spec §4.5. Limits 3 per installation per day, 20 per day globally.
- If the claim for this `app_transaction_id` is `approved`, the installation is linked under kind `complimentary`, `entitlement_id = claim id`, through the §5.5 admission rules. A `revoked` claim (`revoked_at` set) refuses resubmission; a plain rejection can be resubmitted after 7 days (spec §4.5).
- **Linking after approval and after a restore:** every evidence submission (§5.1) also links an approved claim with the same verified `app_transaction_id`, and the approval script links every live installation whose `installations.app_transaction_id` matches. So a recipient gets server Plus at approval if their device has submitted evidence, otherwise on their next launch, and gets it back after a restore the same way. `app_transaction_id` is per Apple Account and environment, so this never reaches another person's installation.
- Approval, rejection and revocation are journaled owner scripts (§3.7). The approval payload carries the claim's `app_transaction_id`, code and times, so replay can recreate a claim the restore removed; any approval that can't be applied is printed. The operator report lists pending claims with their codes and claim times so the owner can match them to known recipients.
- Pending claims expire after 90 days (lifecycle job); the app may resubmit.

---

## 6. Watchlist sync

### 6.1 Request
`PUT /v1/watchlist` as spec §5: `{revision, snapshotId, complete: true, country, shows: [{tvmazeId, state, addedAt, order}]}`.
- `revision`: integer 1 … 2⁵³−1. `country`: ISO 3166-1 alpha-2 uppercase, or `null` (season monitoring only, no availability monitoring). Whether the app sends a default country before the user confirms one is a #28 UI decision; the server supports both.
- `tvmazeId` positive integer; duplicates, more than 1,000 shows, unknown `state`, `addedAt` before 2000 or more than a day in the future → `400`, nothing written.

### 6.2 Hash and outcomes
`snapshot_hash = SHA-256(JCS({country, shows sorted by tvmazeId, addedAt as epoch ms}))`. `snapshotId` is not hashed; it only correlates logs.
- `revision > current_revision` → apply.
- `revision == current_revision` and same hash → `200`, no writes.
- Otherwise → `409 stale_revision {currentRevision}`.

### 6.3 Atomic replace
One installation-guarded batch. Phase 1's `InstallationGuard` gains an optional `extraWhere`, so the guard itself carries `current_revision < :rev`. When the snapshot adds show IDs the system doesn't know, the new-show creation budget (§6.4) is reserved first, in its own counter batch. If the guard writes nothing, nothing else does.
1. Guard.
2. `INSERT INTO shows (id, validation, created_at) SELECT value, 'pending', now FROM json_each(:ids) WHERE guard ON CONFLICT DO NOTHING`.
3. `DELETE FROM watchlist_associations WHERE installation_id = :inst AND show_id NOT IN (SELECT value FROM json_each(:ids)) AND guard`.
4. Upsert from `json_each(:shows)`: new rows get `baseline_seq = (SELECT COALESCE(MAX(seq),0) FROM events)` (no history for a new association, spec §7.1); existing rows change only when a field differs (`DO UPDATE … WHERE` the values differ), so an unchanged show costs no row write. `baseline_seq` of an existing row is kept, including on reactivation, so paused shows catch up (spec §7.1).
5. Update the installation: `current_revision`, `snapshot_hash`, `projection_token = random`, `projection_due_at = now`; if `country` changed, `country` and `country_baseline_seq = MAX(events.seq)`.
6. If `country` changed: mark this installation's **pending** availability deliveries for other countries `suppressed` (spec §5, #18 travel decision).

After commit, `waitUntil` runs the projection for this installation (§6.6); the cron catches anything missed.

A 1,000-show snapshot binds about 80 KB of JSON as one parameter, which Cloudflare's guidance supports (§1). Tests send a maximum-size body to local D1, and hosted validation repeats it (P2-24).

### 6.4 Unknown shows and admission quotas **[refines §5]**
- New `shows` rows start `pending` with `admitted_at = NULL`. **[Revised for F8]** Draft 2's total cap on pending rows could be exhausted for good by rows that paused, ineligible or abandoned associations keep alive. Draft 3 separates the two things the cap was protecting:
  - **Creation rate (abuse):** creating unknown show rows is limited per day, globally (5,000/day starting value), reserved before the PUT for the number of unknown IDs it adds. Over budget, the whole PUT returns `429 rate_limited` with `retryAfter` at the next window and writes nothing (never a partial Watchlist); local monitoring continues and the client retries. Reorders, removals, state changes and known shows never touch the budget. The budget renews daily, so it can't be exhausted permanently.
  - **Storage (cleanup):** a daily job deletes `pending`, unadmitted `shows` rows that **no association references** and that are older than 24 hours, in bounded batches. Rows still referenced by a saved show are kept, whatever the association's state: users' saved Watchlists are never touched. Their storage is bounded by the 1,000-show ceiling per installation and the registration limits. An operator alert fires above 50,000 pending rows.
  - **Validation capacity:** only the admission job creates validation work, and it admits only shows with live demand (below), so paused or ineligible associations never consume it.
- **Admission job** (every minute) admits shows by **demand**, not by who first sent them: candidates are unadmitted shows that have at least one association with `effective_monitoring = 1`. It walks installations that have such shows round-robin, admitting at most 50 per installation per day and 500 per day globally (Phase 1 counters), and charges each admission to the installation it was taken for. Shows wanted only by paused or plan-limited associations don't consume the quota. Only admitted shows become provider demand (#26 validates them; two definitive 404s ≥ 24 h apart make a show `invalid`, spec §5).
- The quota is decided by a job, not inside the PUT, which keeps the PUT batch simple; the delay is at most a minute.

### 6.5 Server-side eligibility
Spec §5 rule, matching `WatchlistLimitPolicy`: Plus → every `active` association; Free → the user's `active` set if ≤ 3, otherwise the three oldest by `added_at`, ties by `show_id`. `paused` never creates demand.

### 6.6 Monitoring projection **[refines §4.2 "never stored"]**
`watchlist_associations.effective_monitoring` (already in the schema) is the demand projection #26 scans, and `needs_fresh_state` is the catch-up flag #27 reads.
- `projectInstallation(id)`: read the installation, links, facts and claims; compute `effectivePlan`; then one installation-guarded batch whose `extraWhere` includes `projection_token = :readToken`:
  - `effective_monitoring = 1` for associations eligible under §6.5 when the installation is `active`, or `provisional` and unexpired with `provisional_enabled` on; and the show is not `invalid`. Otherwise 0. (Admission, §6.4, isn't part of this: demand for an unadmitted show is what gets it admitted.)
  - The guard allows every status except `deleted`, so the projection also zeroes suspended, reset or quarantined installations.
  - `needs_fresh_state = 1` wherever `effective_monitoring` goes from 1 to 0 (spec R4). Only #27's reconcile clears it.
  - `installations.effective_plan`, `plan_reason`, `projection_due_at = validUntil` (or `+24 h`), `readiness_push_due_at = now` if any association turned off (#27 sends the coalesced background push, spec §7.2).
- **Any write that can change the answer sets a new `projection_token` and `projection_due_at = now` in its own batch**, for every installation it affects: the Watchlist PUT (self); evidence and link admission (self, plus any installation it displaces); facts merges (every installation linked to that subscription); account-change unlinking (self); deletion and purge (other installations sharing the entitlement); upgrade and provisional changes (self); every catalog effect (§4.1, which also zeroes monitoring directly when access is removed); and `config-set` of `provisional_enabled` (every provisional installation). A projection that read before such a write finds its token changed and commits nothing; the cron picks the installation up again. So the projection can be late, never silently stale.
- Projection cron: every minute, up to 100 installations with `projection_due_at ≤ now`. Its index covers every status except `deleted` (§11).
- Restore window rule from §4.4.

### 6.7 Demand contract for #26
#26 reads demand only from `watchlist_associations WHERE effective_monitoring = 1` (index `watchlist_by_show`), joined to `shows.admitted_at IS NOT NULL` and to installations. **The projection is a superset filter, not the final word (F14):** the demand query itself re-checks, at query time, the conditions that can change by time or by a switch without a write to the association: installation status `active` or `provisional`; for provisional installations, `provisional_expires_at > now` and `provisional_enabled` on; and it classifies each show's demand as provisional-only when every demanding installation is provisional, so the MotN provisional reserve (Phase 1 §7.1) applies. A projection that hasn't been recomputed yet can therefore never keep provider work going for an expired or switched-off provisional installation. and availability demand per `installations.country`. #25 calls no provider and creates no work items.

---

## 7. APNs tokens
`PUT /v1/apns-token {token, authorizationStatus}` and `DELETE /v1/apns-token`, as spec §6.1 with Phase 1's random versions.
- `token`: hex, 32–100 bytes. `token_hash = SHA-256(token)`.
- One installation-guarded batch: delete any other installation's row with the same `token_hash` and set that installation's `token_lost_at` and `token_unusable_since`; upsert this installation's row. A new `token_version` is issued when the token differs or the current version is disabled; an unchanged token only updates `authorization_status`.
- **Journaled removals (F1).** A write that removes a token from an installation is a security operation, because a restore must never give back a token whose owner withdrew it or that now belongs to someone else:
  - `DELETE /v1/apns-token`, and a `PUT` whose `authorizationStatus` is `denied` or `notDetermined` (the row is deleted rather than kept with that status), → `token_removed` for this installation;
  - a `PUT` that **replaces** this installation's existing token with a different one → `token_removed` for the old token hash;
  - a `PUT` whose token is currently held by **another** installation → `token_removed` with that installation as subject (it is losing the token). The move and the new registration commit in the same `runJournaled` batch.
  The payload holds the installation, the token **hash** and the removed `token_version`, never the raw token. Replay deletes the subject's row only where `token_hash` matches (§4.1), so a newer registration of a different token survives, and a restored row for a withdrawn or moved token disappears even if the app never launches again. A first registration with no previous token is not journaled (§4.2).
  - Per-subject serialization applies to the installation losing a token; if it is busy, the `PUT` gets `409 subject_busy` and retries.
- `token_unusable_since` on the installation: set when the token is removed, disabled or moved away, or permission is withdrawn; cleared when a usable token is stored. It drives orphan purge (§10).
- The Watchlist is never touched.

---

## 8. `GET /v1/installations/current`
Spec §7.2 response, computed fresh, plus:
- `attention: ["rotation_required" | "upgrade_available" | "token_missing"]`.
- `apnsToken: {state: "none" | "usable" | "disabled" | "not_authorized", fingerprint}` where `fingerprint` is the first 8 hex characters of `token_hash`, so the client can tell whether its current token is registered (§4.2) without the server returning the token.
- `countryHint`: `request.cf.country` when it is a supported ISO country and differs from the stored country; **never stored or written to our logs** [P #18 7855543466]. Suppressing repeated prompts after the user declines is client-side, keyed to the hinted country (#28). [U] Whether Workers Logs (`observability.enabled`) record `request.cf` fields; the hosted run checks, and if they do, the backends set `observability` to exclude them or the owner accepts it as platform logging (spec §10 already lists Cloudflare's IP logs).
- `readiness`: `{revision, evaluatedAt, validUntil}` as spec. **`serverPushEnabled` stays false in every backend until #27 turns on `push_enabled`**, so no client disables local monitoring because of Phase 2.
- Per-show `serverMonitoring`: `active`, `paused_by_plan`, `displaced`, `deferred_quota` (unadmitted and the installation's daily quota used), `baseline_pending` (admitted, no provider snapshot yet), `pending_validation`, `invalid_show`, plus `provisional_expired` and `suspended_by_switch` **[refines §7.2]**.

A changed plan here also marks the projection due.

---

## 9. (Reserved: reconcile)
`POST /v1/reconcile` is listed in spec §3.1, but its events and current state come from #26 and #27. Phase 2 routes it to `501 not_implemented` behind auth, so clients built against the full contract fail soft.

---

## 10. Lifecycle and retention jobs
Daily unless noted; bounded batches as Phase 1.

| Job | Rule | Journaled? |
|---|---|---|
| Orphan purge | `active`, `provisional` or `reset` installations (the purge nulls the verifier, so a returning device re-registers automatically, §4.1) where 90 days (beta: 30) have passed since the **later** of `last_contact_at` and `token_unusable_since` (a usable token means never purged) [P #18 7850143799, Phase 1 F9]. Never-token installations use `created_at`/contact. ≤ 50 per run. | **Yes**, `purged`, one row each |
| Tombstone purge | `deleted` rows 30 days after `deleted_at`: physical delete (FK cascades clean leftovers). | No: the deletion is already journaled |
| Provisional non-use expiry | §3.3 | No |
| Suspended installations | Kept until the owner acts; listed in the report after 180 days. | |
| Pending claims | Expire after 90 days. | No |
| Subscription facts | `sub_transactions`, `sub_renewal`, `sub_status`, `apple_lookups` for an `original_transaction_id` with no links for 90 days are deleted. [R] #18: "other entitlement records only as required for entitlement or recovery obligations". | No |
| `link_displacements` | 30 days. | No |
| Challenges, notification UUIDs | Existing Phase 1 rules (48 h after expiry; 90 days). | |

---

## 11. Schema changes (migration `0002`, additive)
- `installations`: `deleted_at`, `rotation_required_at`, `provisional_idempotency_key`, `provisional_idem_expires_at`, `provisional_reasons_json`, `effective_plan`, `plan_reason`, `projection_token`, `projection_due_at`, `readiness_push_due_at`, `token_unusable_since`, `app_transaction_id`. Indexes: `(projection_due_at)` partial on `status != 'deleted'`; `(provisional_idempotency_key)`; `(app_transaction_id)`; the orphan scan.
- `shows`: `admitted_at`. Indexes on unadmitted rows and on unreferenced-pending cleanup.
- New `apple_lookups`, `link_displacements`, `pending_links`.
- `installations`: also `evidence_revision INTEGER NOT NULL DEFAULT 0`.
- `sub_status`: `version INTEGER NOT NULL DEFAULT 0`, `status_order_key`, `status_source`.
- Journal DB migration `0002`: `journal.last_applied_at` (+ index replacing `journal_at` for candidate selection); `flags.replay_state`, `flags.replay_progress_seq`; new `owner_requests`.
- `appstore_notifications`: `received_guard`.
- `last_security_op`, `security_changed_at` on `installations` and `complimentary_claims`; new `config_ops(key, op_id, value, at)` (§13).
- `complimentary_claims`: `installation_id` (last claimant, `ON DELETE SET NULL`), `decided_by_op`, `revoked_at` (terminal revocation, §4.1; a column because the `status` CHECK can't gain a value without a table rebuild).
- `config` keys: `restore_refresh_until`, `apple_status_hourly`, `apple_history_hourly`, `provisional_cap`.
- `MIN_SCHEMA` = 2 in the Phase 2 build. Every new query gets an `EXPLAIN QUERY PLAN` test.

---

## 12. iOS client core (D25-1)
Swift 6.2, iOS 18, no UI, behind a `V2BackendEnabled` flag that defaults off. Before writing it, read the installed `swift-concurrency-pro`, `swift-testing-pro` and `swiftdata-pro` skills (AGENTS.md).
- **Routing (spec §1.2):** backend from verified `AppTransaction.environment`; no registration when unavailable or unverified.
- **Keychain:** credential, App Attest key ID, pending registration request, pending rotation secret, backend name. `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false`. A first-launch marker in `UserDefaults` (not in SwiftData or anything CloudKit will sync) triggers wiping leftovers after reinstall (spec §2.1). Nothing credential-related is ever stored in a SwiftData model.
- **Registration state machine,** persisted: `unregistered → attesting(challenge, keyId, retry schedule) → submitting(exact request) → registered`, with `provisional` and `upgrade_pending` branches, `deletion_pending → server_deleted`, and stop states for `403` and `426`. A registered client that sees `status: provisional` in `GET /current` after an upgrade succeeded (a restore lost it) returns to `upgrade_pending` with a new key. Error handling follows spec §3.3 exactly.
- **Sync rules:**
  - S1. Every committed local Watchlist change (after Undo windows), plan or country change bumps the local revision and schedules one PUT; launch, foreground and network recovery retry.
  - S2. `409 stale_revision` → set local revision to `currentRevision + 1` and resend.
  - S3. If `GET /current` reports a `watchlistRevision` lower than the last acknowledged revision (restore), resend.
  - S4. Re-send the APNs token when the fingerprint differs or the state is `none`.
  - S5. Evidence after `Transaction.updates`, purchase or restore, when the set of current Plus transactions differs from the last acknowledged set, when `GET /current` shows a plan that disagrees with local StoreKit, and otherwise at most once a day. Uses `currentEntitlements` (complete) when it finished, partial otherwise.
  - S6. Send `DELETE /v1/apns-token` when the server reports a usable token but the client has withdrawn it (notification permission off, or the user turned server notifications off).
  - S7. A device with the local complimentary grant submits a claim once (and again after a rejection's 7 days); it never treats the server's answer as changing local Plus.
- **Request discipline (F15):** one actor owns all backend traffic. At most one request per kind (registration, evidence, Watchlist, token, deletion) is in flight; each carries its revision (`revision`, `evidenceRevision`). Every request is tagged with the local `registrationEpoch`, which increments on deletion, `server_deleted`, credential reset and re-registration. A response whose epoch isn't current is discarded, so a late `201` or `200` can never revive a registration the user deleted or that was reset. While `deletion_pending`, no other kind is sent.
- **Off switch:** with `V2BackendEnabled` off (the default), the client core makes **no** network request of any kind (registration, challenges, evidence, claims, Watchlist, token), creates no App Attest key and writes nothing to the Keychain. A test runs launch, purchase, Watchlist edits and token updates with the switch off and asserts zero requests.
- Local monitoring, local Plus and the Watchlist are untouched whatever the backend says. Cutover is #28.

---

## 13. Hosted timestamp-restore drill (#25 acceptance criterion)
**Goal:** on throwaway hosted resources, restore the main DB from a bookmark looked up **by timestamp** (runbook step 2 `--timestamp`, §4.4), keep that state through runbook steps 3–7, and verify that (1) security operations lost by the restore are replayed correctly, (2) operations already in the restored DB are not applied twice, and (3) registrations deleted or revoked before the restore are not resurrected. No assumption about where the restored state lands (#24 saw gaps from one write to about 7 minutes); the expected results below are defined for every landing position.

**Making "applied twice" observable.** Handlers are idempotent, so re-applying one wouldn't change status fields. Every catalog effect therefore also writes `last_security_op = op_id` and `security_changed_at = DB now` on its subject row (installation or claim; a `config_ops` row for `config_set`). An operation applied a second time changes those two fields even when nothing else changes, so a row comparison detects it. The replay tool's own `applied`/`skipped` report is recorded too, but the checks don't rely on it.

**Setup** (separate owner approval, same pattern as #24: throwaway `dev` Worker, D1 pair, queues, run from the owner's Mac). Seed installations I1–I13 and claims C1–C3, and subscription S1 linked to I3, directly with known verifiers and `app_transaction_id`s. App Attest can't be produced off-device, and registration isn't journaled, so seeding changes nothing the drill tests. Give each installation a Watchlist and a token through the real HTTP API.

**Timeline:**
1. **Group 1** (t₀): delete I1 (HTTP); withdraw I3's notification permission (`PUT` with `denied`, journaled `token_removed`); suspend I2 (stays suspended); suspend I3, then unsuspend I3 (a complete reversing pair); rotate and promote I4 (HTTP); approve C1, then revoke C1 (pair); approve C2; approve C3; suspend I10; `config-set provisional_enabled 0`; purge I8.
2. Wait **15 minutes**. Record `T` from the journal clock. Wait 1 minute.
3. Seed I9 directly, then delete it over HTTP, so its row can't be in a restore at or before `T` (exercises the missing-row tombstone).
4. **Group 2**: delete I5 (HTTP); `DELETE` I10's APNs token (withdrawal after `T`); register I12's token on I13, so it **moves** away from I12 (journaled for I12); post a verified **refund notification** for subscription S1, which links I3, signed by the drill's test root (the `dev` backend alone trusts it, §1.5; `beta` and `prod` refuse it, which a test asserts); suspend I6 (stays suspended); reset I7; unsuspend I10 (reverses a group-1 operation); revoke C3 (reverses a group-1 approval); rotate and promote I11 (HTTP); `config-set min_bundle_version` to a higher value; a Watchlist PUT on I12 (non-journaled control).
5. Runbook steps 1–2 with `--timestamp T`. Before step 3, the harness records the landing point (latest write present), the set of `op_id`s already in restored `security_ops`, and every subject's row.
6. Steps 3, 4 (replay by the Worker's runbook-window job, §4.3), 5, 6, 7 **on that restored state** (no step 2r). Then let one projection cron cycle and one history-recovery run complete.

**Expected results, any landing position.** The final state is the same wherever the restore lands, except for the two rotations:

| Subject | Final state | Request with its original secret |
|---|---|---|
| I1, I5 | `deleted`, no tokens, associations or links | `410 installation_deleted` |
| I9 | Tombstone recreated from the journal payload | `410 installation_deleted` |
| I8 | Purged; verifier nulled | `401 unauthenticated` (intended: the device re-registers, §4.1) |
| I2, I6 | `suspended`, `effective_monitoring = 0` everywhere | `403 installation_suspended` |
| I3, I10 | `active` | `200` |
| I7 | `reset` | `401 credential_reset` |
| I4, I11 | Rotation present in the restored DB: new generation, new secret works (`200`), old secret `401 unauthenticated`. Rotation lost: `reset`, both secrets rejected (old: `401 credential_reset`; new: `401 unauthenticated`). | as stated |
| C1, C3 | `rejected`, `revoked_at` set, no links | — |
| Tokens | I3 (withdrawn in group 1), I10 (deleted in group 2) and I12 (moved to I4 in group 2) hold **no** token row, even without the app launching again. I13 holds the moved token only if its registration survived the restore (it isn't journaled); otherwise I13 has none until it re-sends. | — |
| S1 | Revoked; I3 `free / lapsed` even inside the no-downgrade window (F9) | — |
| C2 | `approved`; linked installations effective | — |
| `config` | `provisional_enabled = 0`; raised `min_bundle_version` | — |
| I12 | Restored revision may be lower; a PUT with the client's next revision is accepted (§4.2) | `200` |

**Checks:**
- **(1) Lost operations replayed:** every committed operation of both groups is in `security_ops` exactly once after step 4. For each subject, `last_security_op` equals that subject's last operation in `seq` order. Every operation that was absent before replay is now present, and the table above holds.
- **(2) Present operations not applied twice:** for every subject whose operations were **all** present before replay, the subject's row (including `last_security_op` and `security_changed_at`) is byte-identical before and after step 4. For a subject with some operations lost, `security_changed_at` changes and `last_security_op` names its last operation; no present operation's `op_id` appears as `applied` in the tool's report.
- **(3) No resurrection:** after step 7 **and again** after the projection cycle and the history run: the codes in the table; none of I1, I2, I5, I6, I8, I9 has an association with `effective_monitoring = 1`, a usable token or an effective link; their shows get no demand from them (`watchlist_by_show`). C1 and C3 grant nothing and can't be resubmitted.
- **Coverage requirement.** The run reports where it landed. Check (1) needs at least one lost operation and check (2) at least one subject whose operations were all present. With a 15-minute gap, a landing between the groups gives both. If a run lands before group 1 (everything lost) or after group 2 (everything present), it is reported as partial and repeated until both have been shown across runs.
- **Not covered by the hosted drill:** the `--already-restored` path and uncertain rows (P2-6, P2-7), the paused-request fence test (P2-45) and two successive restores (P2-47), which are covered locally and stated so in the drill report.
- Cleanup: every test resource deleted and verified, as in #24.

Local tests run the same timeline against the restore simulation for each landing position (before group 1, between, after group 2) on every build, plus a second restore that lands between the first restore and its replay (P2-47).

---

## 14. Threat model additions
| Threat | Mitigation | Residual |
|---|---|---|
| Brute-forcing installation IDs to learn status | Status-specific errors only after a verifier match (§2.3) | None identified |
| Notification endpoint flooding | Signature first; per-IP limit; body cap; failure alert | CPU spent on invalid signatures, bounded by the limits |
| Apple API loops or abuse through evidence spam | Coalescing, per-installation and global evidence limits, hourly Apple budgets | |
| Restore re-grants a revoked claim, unsuspends, or undoes a kill switch | Owner config changes journaled (`config_set`); unsafe uncertain actions fail closed and are listed; revocation is terminal; missing rows recreated as stubs (§4.1) | Owner review needed after an outside restore |
| Restore resurrects a suspended or reset device whose row was lost | Stub row with the journaled verifier hash and status (§4.1) | None identified |
| Token returns to an old installation after a restore, or a withdrawn permission comes back | Removals, moves and withdrawals journaled; replay deletes the restored row (§4.1, §7) | None identified |
| A request stalls across a restore | Contexts captured first; fence returned with every security read; journal fence (§2.2) | None identified |
| Replay script partially applied | Idempotent handlers, `security_ops` last (§4.3) | |

---

## 15. Behavior matrix
Verify: **U** local Worker test · **C** concurrency or fault injection (local) · **H** hosted (approval) · **D** device · **T** TestFlight gate · **R** review or drill. Spec rows 1–51 carry over unchanged in meaning; the column says where Phase 2 verifies them. New rows are `P2-n`.

| # | Scenario | Expected | Source | Verify |
|---|---|---|---|---|
| spec 1–8a, 2c, 7a | Registration paths | As spec | spec | U, C (fixtures for crypto; T for real attestations) |
| spec 9–12 | Extensions, expired leaf, bodies, floods | As spec | spec | U |
| spec 13–18, 17a | Provisional, renewal, expiry, upgrade | As spec | spec | U, C |
| spec 21–23g | Access isolation, reset, suspension, deletion, restore | As spec | spec | U, C, R (drill) |
| spec 24–33, 26a–f, 27a–g, 29a–b, 31a–b | Entitlements | As spec | spec | U, C; 24, 27a, 27b, 27e Sandbox (§16) |
| spec 34–43 | Watchlist and tokens | As spec | spec | U, C |
| spec 44–44c | Readiness | As spec; push stays off | spec | U |
| P2-1 | Bearer for a deleted installation within 30 days | `410` | §2.3 | U |
| P2-2 | Wrong secret for a suspended or deleted ID | `401 unauthenticated` | §2.3 | U |
| P2-3 | Contact update older than 1 h, concurrent with a deletion | Contact batch commits nothing | §2.4 | C |
| P2-4 | Promotion concurrent with another promotion or deletion | One wins; the other `subject_busy` or `401`/`410` | §3.5 | C |
| P2-5 | Promotion, then restore to before it | Replay sets `reset`; old and new secret both rejected | §4.1, spec 23f | U, R |
| P2-6 | Uncertain `unsuspended`, `complimentary_approved`, `slot_reassigned`, `displacement_reset`, `purged`, loosening `config_set` | Not applied; subject left in the stricter state; listed for review | §4.1 | U |
| P2-7 | Uncertain `deleted`, `reset`, `suspended`, `token_disabled`, tightening `config_set` | Applied | §4.1 | U |
| P2-8 | Replay job interrupted midway (crash, time budget), then resumed | Resumes from `replay_progress_seq`; completed operations skipped by receipt; final state equals one clean run | §4.3 | C |
| P2-9 | Replay of a deletion, suspension or reset whose installation is absent in the restored DB | Stub row with the journaled verifier hash: `410`, `403`, `401 credential_reset` | §4.1 | U, H (I9) |
| P2-10 | Restore, then subscription renewed after the restore point | No downgrade during the refresh window; refreshed to Plus | §4.4 | U |
| P2-11 | Evidence while Apple is down | `202 pending_verification`; link created; no Plus | §5.1 | U |
| P2-12 | Two evidence requests for one subscription at once | One Apple call (lease); both answer | §5.2 | C |
| P2-13 | Apple 429 | Backoff to `Retry-After`; stored facts used | §5.2 | U |
| P2-14 | JWT signer | Matches Apple's documented claims; verified by a test vector | §5.2 | U, H (Sandbox) |
| P2-15 | Duplicate notification racing its own history copy | One applies; the other changes nothing | §5.7 | C |
| P2-16 | History checkpoint older than retention | Every linked subscription marked for refresh | §5.7 | U |
| P2-17 | Lapsed subscription renewed | Links still effective; Plus returns with no admission | §5.5 | U |
| P2-18 | Displaced link, fresh evidence, full slots, 3 displacements this week | Stays displaced, flagged | §5.5, spec 26c | U |
| P2-19 | Projection races a fact change | Projection commits nothing; re-run later reflects the fact | §6.6 | C |
| P2-20 | Plus → Free with 5 active shows | Three oldest effective; two get `needs_fresh_state`; readiness push due | §6.5–6.6 | U |
| P2-21 | Watchlist PUT adding unknown shows beyond the daily creation budget | `429` with `retryAfter`; nothing written | §6.4 | U |
| P2-22 | 120 new shows from one installation | 50 admitted today, the rest `deferred_quota`; admitted round-robin later | §6.4 | U |
| P2-23 | Country changed in a PUT | New baseline; pending old-country availability deliveries suppressed | §6.3 | U |
| P2-24 | 1,000-show snapshot | Accepted within D1 limits; unchanged re-PUT writes no association rows | §6.3 | U, H |
| P2-25 | Token moved to another installation | Old holder's token removed, `token_unusable_since` set | §7 | U |
| P2-26 | Orphan with a usable token for 200 days | Never purged | §10 | U |
| P2-27 | Never-token installation, no contact for 90 days | Purged (journaled) | §10 | U |
| P2-28 | `countryHint` | Returned only when it differs; never stored or logged | §8 | U |
| P2-29 | `POST /v1/reconcile` in Phase 2 | `501` after auth | §9 | U |
| P2-30 | Owner request while maintenance is on | Script refuses; the job doesn't run during maintenance | §3.7 | U |
| P2-31 | Every catalog handler applied twice | Identical state except the self-record fields | §4.1 | U |
| P2-32 | `config-set` after the restore point, then restore | Replayed; step 5 prints no config differences | §4.1, §4.4 | U, H |
| P2-33 | Suspension, reset or replay removes access | Same batch zeroes `effective_monitoring` and bumps the token; no demand remains | §4.1 | U |
| P2-34 | Displacement, slot reassignment, revocation or unlinking changes another installation's links | That installation's projection reruns | §6.6 | U |
| P2-35 | Subscription just passed expiry, lookup not yet run | `plus / verifying`, no readiness push | §5.4, §5.6 | U |
| P2-36 | Lookup succeeds but still shows the old expiry (renewal processing) | Still `plus / verifying` until a newer fact or expiry + 72 h | §5.6 | U |
| P2-37 | Refund of an earlier, already-ended renewal | Current period unaffected | §5.3 | U, Sandbox |
| P2-38 | Claim approved after the claimant submitted evidence; after a restore | Linked at approval; re-linked on the next evidence | §5.9 | U |
| P2-39 | Revoked claim resubmitted | Refused | §5.9 | U |
| P2-40 | Watchlist reorder or removal while the creation budget is used up | Accepted | §6.4 | U |
| P2-41 | First requester of an unadmitted show deletes it; another installation wants it | Admitted for the other installation | §6.4 | U |
| P2-42 | Suspended installation holding an effective link | Not counted; not a displacement candidate (D25-2) | §5.5 | U |
| P2-43 | Purged installation returns | `401 unauthenticated`; re-registers automatically | §4.1 | U |
| P2-44 | Token withdrawn on the device | Client sends `DELETE` (S6); journaled | §7, §12 | U |
| **P2-45** | **Request paused between context, authentication and write; restore; resume** (and the owner-request job paused the same way) | **No write to the restored DB; no journal write** | **F2, #24 (a)** | **C** |
| P2-46 | Deletion and replayed deletion, from every allowed status | No row for the installation in any table with an installation-ID column | F11 | U |
| **P2-47** | **Two successive restores; the original operation is older than 31 days at the second** | **Selected by `last_applied_at` and replayed; unreviewed uncertain rows listed whatever their age** | **F3** | **U** |
| P2-48 | Owner request: lost CLI response, re-run; job crash mid-request; abandoned claim reclaimed; two jobs claiming at once; two requests on one entitlement | Same `op_id` throughout; applied once, atomically; second waits (`subject_busy`) and re-checks state | F4, R3 | C |
| P2-49 | Evidence for Account A completes after newer evidence for Account B (also via the claim path) | A's facts merged; no change to links or `app_transaction_id`; `409 stale_revision` | F5 | C |
| P2-50 | Partial submission with a different AppTransaction | No unlinking, no association change | F5 | U |
| P2-51 | Status lookup in flight while a refund notification arrives | Refund status stands; lookup merges only signed facts and re-queues | F6 | C |
| P2-52 | Repeated expiry updates (client JWS, history) without an affirmative status | Grace deadline unchanged; no `plus / verified` | F6 | U |
| P2-53 | Equal order keys, active vs inactive | Inactive wins | F6, spec | U |
| **P2-54** | **Ten effective installations; an eleventh attested one submits evidence during an Apple outage** | **Pending link only; nobody displaced; admitted later only if verified Plus** | **F7** | **U** |
| P2-55 | Creation budget used up by abandoned shows; demand removed | Unreferenced rows cleaned; next window accepts new shows; saved associations untouched | F8 | U |
| **P2-56** | **Restore before both a renewal and a refund (two subscriptions)** | **Renewed one keeps Plus during the window; refunded one is `free / lapsed` once replay finishes, in `GET /current` and the projection alike** | **F9** | **U, H** |
| P2-57 | Review `applied` for an old unsuspend or approval after a newer suspension or revocation, including one that starts while the review request is queued | Refused by the journal-side check or blocked by the per-subject lock, then refused; intervening operation printed | F10, R3 | C |
| P2-58 | Request whose JWS count exceeds the remaining verification budget | Refused before verifying; history stops at the page boundary | F12 | U |
| P2-59 | History backlog larger than one run; pagination token rejected | Resumes the stored window; restarts it safely; checkpoint advances only at the end | F13 | U |
| P2-60 | Provisional installation expires or `provisional_enabled` turns off before its projection reruns | Demand query excludes it immediately | F14 | U |
| P2-61 | Token withdrawn, permission denied, token moved; then restore to before each | Replay removes the restored token rows; no push possible to the old installation without an app launch | F1 | U, H |
| P2-62 | Late `201`/`200` after the user deleted or the server reset the registration | Discarded by epoch; no revival | F15 | U (Swift) |
| P2-63 | Client switch off | Zero backend requests, no key, no Keychain writes | F15 | U (Swift) |
| P2-64 | A owns token X, B owns Y; A registers Y | Two `token_removed` rows (A/X, B/Y) and A's registration commit together; a restore to before brings back neither X on A nor Y on B | R1 | C, U |
| P2-65 | Two installations register the same token at once | One wins; the other retries; the journal names only rows actually removed | R1 | C |
| P2-66 | Permission withdrawn, then re-granted with the same token; restore to before the withdrawal | Withdrawn version removed; the re-granted version (if present) survives; never reinstated | R1 | U |
| P2-67 | Crash after a replayed operation commits, before its journal bookkeeping; resume; second restore needing it again | `last_applied_at` reconciled from the receipt; selected and replayed again | R2 | C |
| P2-68 | Subscriber registers during an Apple outage and closes the app | Status job verifies it; projection admits the pending link; Plus without relaunch | R4 | U |
| P2-69 | Lookup `signedRenewalInfo.signedDate` vs response time (Sandbox) | Recorded; if not established, the fallback rule replaces it before release | R5 | Sandbox |
| **P2-R1** | **Hosted timestamp-restore drill** | **Checks (1)–(3) of §13** | **#25 criterion** | **H** |
| P2-C1–C6 | Client core: reinstall wipe, routing, lost 201 replay, `deletion_pending`, re-upgrade after a lost upgrade, sync rules S1–S7 | As §12 | §12 | U (Swift Testing), D, T |

---

## 16. Verification and hosted validation
- **Local (every build):** Vitest in workerd with local D1, as Phase 1. Crypto paths use Apple's test-CA StoreKit fixtures and the public App Attest fixtures (with extensions disabled only in a test-only policy that a test proves can't be selected by `beta` or `prod`).
- **Hosted (separate approval):** the §13 drill; P2-24 at full size; CPU per endpoint against the §8 verification caps; cost through `usage_daily`.
- **Sandbox StoreKit integration tests are part of #25 acceptance** (recommended by ChatGPT; each step still needs the owner's separate approval). The owner creates an App Store Connect In-App Purchase key (stored only as a Wrangler secret on the throwaway backend) and points the Sandbox notification URL at the throwaway `beta`-configured backend for the test window. With the iOS client core on a development device (switch on in a debug build): purchase, renewal (Sandbox accelerated renewals), auto-renew off, expiry, refund (via a Sandbox refund request), refund reversal if Sandbox supports it, and account change; verify evidence submission, the JWT signer, status lookups including the in-flight ordering rule, notification ingest, history recovery and the earlier-period refund case (spec rows 24, 27, 27a–g, 29, 31, 31a; P2-14, P2-37, P2-49–P2-52). Afterwards the URL is restored and the key revoked or kept, at the owner's choice. [U] which of these Sandbox can produce on demand (for example refund reversals) is recorded with the results.
- **Release gates unchanged** (spec §12): production App Attest with extensions, App Review routing, complimentary with a real recipient.

---

## 17. Open items for review
1. ~~D25-1 client scope~~: decided Dec 20, client core included.
1a. ~~D25-2~~: confirmed by the owner Dec 20. Suspended, reset and quarantined installations don't count toward the limit of 10 (§0, §5.5).
2. [R] Tombstones keep the verifier hash for 30 days to return `410`; purges null it so devices re-register (§2.3, §4.1).
3. [R] Own ES256 JWT signer instead of the library's API client (§5.2).
4. ~~Token accepted limitation~~: withdrawn (F1).
5. [R] No-downgrade window after a restore (§4.4).
6. [R] Projection as a cache with a token, refining "never stored" (§6.6).
7. [R] Link state independent of subscription status; LRU by installation contact (§5.5).
8. [R] New-show admission by a job rather than inside the PUT (§6.4).
9. [R] Retention of subscription facts: 90 days after the last link (§10).
10. [U] Large bound parameters in D1 (§1, mostly settled; hosted P2-24 confirms).
11. [R] Notification body cap 64 KiB; signature-failure alert at 10/h.
12. [R] Fail-closed uncertain effects instead of the spec's quarantine (§4.1).
13. [R] Derived 72-hour grace, starting at effective expiry rather than at a failed lookup (§5.6).
14. [R] Only revocation of the granting transaction confirms inactivity (§5.3).
15. ~~Rendered-SQL replay~~: withdrawn (F4); replay and owner actions run in the Worker through D1 batches.
16. [U] Whether Workers Logs record `request.cf` (§8).
17. [U] Lookup `signedRenewalInfo.signedDate` reflects response time (§5.3); Apple `paginationToken` lifetime (§5.7); which Sandbox scenarios can be produced on demand (§16).
18. [R] Daily creation budget of 5,000 unknown shows (§6.4); verification budget 3,000/h and `cpu_ms` 300 (§3.2), all to be tuned from hosted measurements.

## 18. Review log

**Review 1: fresh-context Claude reviewer, Draft 1 (Dec 20).** Needs another revision: 2 Blocking, 5 High, 8 Medium, 5 Low. It confirmed that the registration batch, the guard-gated statements, notification UUID gating against history replay, Free-tier parity with `WatchlistLimitPolicy` and cost at the stated limits are consistent. Draft 2 dispositions:

| ID | Disposition |
|---|---|
| B1 drill can't prove (2)/(3) | Fixed: 15-minute gaps; reversing pairs inside group 1 and across groups; sticking suspensions and revocations; I9 missing from the restore; self-recording `last_security_op` makes a second application observable; expected results for every landing; exact status codes; repeat until both lost and present operations are shown; re-check after projection and history runs; runbook `--timestamp` (§13, §4.4). |
| B2 config rewound by restore | Fixed: owner config changes are journaled `config_set`, tightening-only when uncertain; step 5 prints differences; drill and P2-32 (§3.7, §4.1, §4.4). |
| H1 quarantine undefined and loosening | Fixed: per-action fail-closed uncertain effects; quarantine not used for uncertain rows; ordering rule; review applies as a new operation (§4.1). |
| H2 tombstones without verifier; missing rows | Fixed: payloads carry the verifier hash; stub rows for deleted, suspended and reset (§4.1, P2-9). |
| H3 monitoring stays on | Fixed: catalog effects zero monitoring and bump tokens; cross-installation token bumps listed; projection index covers every non-deleted status (§4.1, §6.6, §11). |
| H4 Free gap at renewal | Fixed: derived grace from effective expiry (`plus / verifying`); `uncertain_since` only pins the deadline; status job checks in-grace subscriptions every 15 min (§5.4, §5.6, §5.8). |
| H5 complimentary links | Fixed: evidence links approved claims; approval links matching installations; payload recreates claims (§5.1, §5.9). |
| M1 purge vs deletion | Fixed: purge nulls the verifier (`401`, automatic re-registration); uncertain purge not applied (§4.1). |
| M2 any revocation confirms inactive | Fixed: only the granting transaction; Sandbox check added (§5.3, P2-37). |
| M3 pending cap blocks edits | Fixed: cap only when adding unknown IDs, counting pending + new (§6.3–6.4). |
| M4 admission tied to first requester | Fixed: admission by live demand, round-robin over installations that want the show (§6.4). |
| M5 suspended links count | Changed per D23-7's wording, recorded as D25-2, confirmed by the owner (§0, §5.5). |
| M6 replay mechanism unmarked | Marked as a refinement; guard and fence check specified; `replayOperation` kept as the cross-checked equivalent; idempotency test (§4.3, P2-31). |
| M7 token removal not journaled | Fixed with client rule S6 (§4.2, §12, P2-44). |
| M8 revoked claim can return | Fixed: terminal `revoked_at` (§4.1, §5.9, §11). |
| L1–L5 | Fixed: D1 binding guidance cited; decline suppression is client-side, Workers Logs check added; re-upgrade transition; evidence only on change or daily; drill report states local-only coverage. |

**Review 2: ChatGPT, Draft 2 (relayed by the owner, Dec 20).** Targeted revision required: 2 Blocking, 7 High, 6 Medium. Approved: the iOS client core behind an off switch; verifier hashes in tombstones; D25-2; automatic eligibility after renewal; unlinked subscription facts kept 90 days; journaled config changes. Approved in principle: the derived 72-hour grace, the projection token, admission by a job, action-specific uncertain handling. Acceptable subject to hosted verification: the ES256 signer. Good with additions: the drill. Recommended: Sandbox StoreKit tests as part of #25 acceptance. Cost: no change to the $5–10 budget. Draft 3 dispositions:

| ID | Disposition |
|---|---|
| F1 restored tokens and withdrawn permission (Blocking) | Fixed: token removals, replacements, moves and permission withdrawals are journaled `token_removed` (hash and version only, no raw token); replay deletes the matching restored row; accepted limitation withdrawn; drill and P2-61 (§4.1, §4.2, §7, §13). |
| F2 fence captured after auth (Blocking) | Fixed: contexts (main fence, DB clock, journal fence) opened first and carried through the request, `waitUntil` and journal writes; security reads return the fence and must match; owner requests use the same path; P2-45 (§2.2, §2.3, §3.7). |
| F3 repeated restores (High) | Fixed: candidates selected by `last_applied_at` (refreshed by replay), unreviewed uncertain rows regardless of age, retention from `MAX(resolved_at, last_applied_at)`; P2-47 (§4.3). |
| F4 owner-script and replay atomicity (High) | Fixed: owner actions become journal-DB requests executed by the Worker through `runJournaled` (D1 batch); replay uses Phase 1's `replayOperation` in a runbook-window job; rendered SQL withdrawn; P2-48 (§3.7, §4.3). |
| F5 stale evidence undoing an account change (High) | Fixed: `evidenceRevision` guards every installation-specific entitlement change (evidence and claims); facts still merged; partial submissions never replace the account or unlink; P2-49, P2-50 (§5.1, §5.9). |
| F6 status ordering (High) | Fixed: per-source precedence (revocation facts, notification `signedDate`, lookup ordered by its signed renewal info and applied only under an in-flight version check); only affirmative statuses clear the grace deadline; P2-51–P2-53 (§5.2, §5.3, §5.6). |
| F7 unverified subscriptions displacing (High) | Fixed: `pending_links`; a slot or displacement only for a verified-Plus subscription; P2-54 (§5.5). |
| F8 pending-show cap exhaustion (High) | Fixed: daily creation budget instead of a total cap; cleanup of unreferenced pending rows; admission by live demand; P2-55 (§6.4). |
| F9 no-downgrade window vs revocation (High) | Fixed: revocations, reversals and confirmed-inactive statuses journaled as `apple_fact` and replayed; the window excludes known-inactive subscriptions; one rule for `GET /current` and the projection; P2-56 (§4.1, §4.4, §5.3). |
| F10 manual resolution | Fixed: review `applied` re-checks later operations and current state in the same transaction; P2-57 (§4.1). |
| F11 deletion completeness | Fixed: deletion allowed from suspended, reset and quarantined; every private table; schema-driven completeness test; P2-46 (§3.6). |
| F12 verification budgets | Fixed: each verification counted, reserved per request, per-request caps, `limits.cpu_ms`; guarantee stated honestly (no true concurrency limit); P2-58 (§3.2). |
| F13 history recovery | Fixed: bounded, resumable window with stored pagination; P2-59 (§5.7). |
| F14 stale projection | Fixed: the demand query re-checks status, provisional expiry, the provisional switch and provisional-only classification; P2-60 (§6.7). |
| F15 client reconciliation | Fixed: one actor, one request per kind, revisions, `registrationEpoch` discards late responses; off-switch test; P2-62, P2-63 (§12). |
| Sandbox StoreKit tests | Made part of #25 acceptance, subject to the owner's separate approval and App Store Connect changes (§16). |

**New product decisions:** none. F1 follows the owner's existing rules (explicit withdrawal wins over "duplicates over misses"); everything else is mechanism.

**Review 3: ChatGPT focused review of Draft 3 (relayed by the owner, Dec 20).** **Approved for implementation**, subject to R1–R5 being incorporated into the design and acceptance tests before the affected mechanisms are implemented. No Draft 4 or further comprehensive review. Proceed with 2a (server), then 2b (iOS client core), keeping the independent behavioral acceptance review and hosted validation. Keep the switch off by default and preserve all local functionality. F2, F8, F9, F11–F14 were resolved. F1, F3–F5, F7, F10 and F15 were resolved in principle, and F6 is acceptable subject to Sandbox verification. Draft 3.1 incorporates the conditions:

| ID | Incorporated |
|---|---|
| R1 Token reassignment, every affected installation (High) | One token `PUT` can remove two tokens: the requester's old one, and the incoming one from another installation. Both are journaled in **one journal batch** (`journalBeginMany`: one row and `op_id` per affected installation, each with the per-subject rule), and committed with the new registration in **one main batch** that includes every receipt. Every removal is conditioned on the exact `(installation_id, token_hash, token_version)` read before the batch, so the journal describes exactly the rows removed. If any row changed, the guard fails and nothing commits, and the request re-reads once, then answers `409` retryable. Replay deletes only where hash **and** version match, so a later re-grant of the same token (a new version) survives. Two installations registering one token at once: `UNIQUE(token_hash)` and the conditioned removal let one win, and the other retries. Tests P2-64, P2-65 and P2-66 (§4.1, §7). |
| R2 Replay bookkeeping survives a crash (High) | **For every candidate, including skipped ones,** replay sets the journal's `last_applied_at = MAX(last_applied_at, receipt.committed_at)` from the durable `security_ops` receipt. `replay_progress_seq` advances only after that journal write. `replay_state = 'done'` is set only when every candidate's bookkeeping is durable. A replay lease (`replay_lease_owner`, `replay_lease_until`, compare-and-set in the journal) admits one job at a time, in `seq` order. A job whose lease expired writes nothing. Test P2-67: crash after the main commit and before the journal write, resume, finish, then a second restore that needs the same operation (§4.3). |
| R3 Owner requests idempotent (Medium) | The script generates the `op_id` and writes it **in the request row** before anything runs. Every retry and resume reuses it. Claiming uses a lease (`claimed_by`, `claim_until`, compare-and-set). An abandoned claim is reclaimed after expiry. A second execution can't happen because `journal.op_id` is `UNIQUE` (a second `journalBegin` fails and the job reads that row's outcome) and `security_ops.op_id` is the primary key. **How the two databases combine:** the main batch can't read the journal, so the guarantee is split. `journalBegin` checks, in one journal statement, that the subject has no pending row and (for a review) **no committed row with a higher `seq` than the reviewed one**. Once inserted, that pending row is a per-subject lock: no other journaled operation on the subject can start until it resolves. The main batch checks the main-database preconditions (for example, still `suspended`) in the same transaction as the effect. Security state changes only through journaled operations, so nothing can intervene between the two checks. P2-48 and P2-57 are extended (§3.7, §4.1). |
| R4 Pending links processed (Medium) | The status job selects subscriptions with effective **or pending** links. Account changes delete pending links created under the old `app_transaction_id`. Promotion re-checks, inside the promoting batch, that the pending link's `app_transaction_id` still equals the installation's and that the subscription is verified Plus. Equal-revision retries must carry the same request hash (`evidence_request_hash`); a different body at the same revision gets `409`. Test P2-68: a subscriber registers during an Apple outage and closes the app. After recovery the status job verifies the subscription and the projection admits the pending link, with no relaunch (§5.1, §5.5, §5.8). |
| R5 Apple status timestamp (Medium) | Kept as an explicit Sandbox acceptance item (P2-69). If Sandbox doesn't show that the lookup's `signedRenewalInfo.signedDate` reflects response time, the rule changes before release: a lookup's status is ordered by the **lookup's start time on the database clock**, applied only under the version check, and loses to any notification status received after the lookup started (§5.3). |

**Implementation notes, Phase 2a (Dec 20).** Small corrections found while writing the code and the local drill; none changes a decision.
- §13 timeline: "unsuspend I10" moves ahead of I10's own token `DELETE` in group 2, because a suspended installation can't call the API (`403`). The final state is unchanged.
- §13 check (3) "no usable token": suspended installations (I2, I6) keep their token row, so an unsuspension restores pushes without an app launch. "Usable" therefore means an enabled token on a live (`active`/`provisional`) installation, which is what #27 sends to. Deleted and purged installations hold no token row at all.
- §13 check (2) compares the security fields of each subject row (status, verifier, generation, deletion and rotation marks, `last_security_op`, `security_changed_at`), not the projection token, which a replayed operation on a sharing installation legitimately bumps.
- Replay report: an operation whose effect committed in a crashed run before its report row is reported `skipped` by the resumed run (its receipt is already present). The `last_applied_at` bookkeeping still comes from the receipt (R2).
- The verification budget refusal is `503` with `retryAfter` (server capacity), not `429`.
- `credential_rotated` replay also bumps the projection of installations sharing an entitlement with the reset one (§4.1 rule; found by P2-34).
- Admission round-robin repeats passes until the limits or a pass that admits nothing (a single installation previously got only two admissions per run).
- Log redaction now also covers APNs tokens longer than 64 hex characters and long base64 runs.
- Runbook step 4 now requires step 3 (migrations) first; the Phase 1 path from step 2 is gone because replay runs in the Worker during step 3.

## Implementation notes, ChatGPT implementation review fixes (Dec 20)

- **H1.** `sub_status.status_expires_date` (migration 0003) holds the last transaction's expiry as signed with the accepted status. `plus / verified`, the slot and displacement check (`verifiedPlusSql`) and the derived-grace base all use it, plus Apple's billing grace while the status is 4. A transaction fact alone (client JWS, history, any newer transaction) never moves it. `maxValidExpires` was removed from the grace base.
- **Pre-existing bug found by the H1 tests.** The lookup status upsert had `AND ?7 = 0` in its SELECT. Any lookup made after a status row existed was therefore silently dropped, so lookups never updated an existing subscription. It has been removed. The F6 version check in the `ON CONFLICT … WHERE` is unchanged.
- **H2.** `admissionStatements` checks, inside the batch, that the installation's `app_transaction_id IS` the requested one. For subscriptions, it also checks that Apple hasn't bound the subscription to another account. Evidence always builds admissions, and the account condition decides. A claim always runs its set-if-null and admission, and the admission links only for the claim's account.
- **H3.** On replay, lookup-sourced statuses are not applied. The lookup's signed transaction and renewal facts are merged, and `refresh_required` is set, so the status job looks up again. Notification statuses replay as before, under signed-date ordering. A status rejected live (F6) can't become authoritative in recovery. This matches the restore window's existing refresh.
- **M1.** A status may replace `last_transaction_id` (and `status_expires_date`) only with the same transaction or one purchased at or after the current one. REFUND, REVOKE, REFUND_REVERSED, REFUND_DECLINED and CONSUMPTION_REQUEST notifications also set `refresh_required`. A refund of a past period therefore doesn't confirm inactivity, while a refund of the granting transaction still does.
- **Q1.** `readiness.validUntil` is now the earliest of now + 72 h, the plan's `validUntil` and the provisional expiry, and never earlier than now.
- **Q2.** `sub_transactions.app_transaction_id` persists Apple's binding from any signed transaction (device, lookup or notification). The first value wins. Evidence whose subscription Apple binds to another account gets `400 evidence_invalid`. The Apple facts are still merged, and no links change. With no binding anywhere, the compatibility policy and device limits apply.

## Implementation notes, ChatGPT focused follow-up fixes (Dec 21)

- **H3, redone.**
  - Journal receipts (`security_ops`) are now written first in a journaled batch, as replay already ordered them. They carry `detail_json`, added in migration 0004.
  - An `apple_fact` merge records, in the same batch, whether each lookup status was accepted (`{"a<i>": 1|0}`).
  - `runJournaled` copies the detail into `journal.detail_json` when it finalizes the row. The step-1 resolver does the same for rows left pending by a crash between the main commit and finalization (journal migration 0003).
  - Replay applies accepted lookup statuses (ordering only) and never applies rejected ones. When the outcome is unknown (an uncertain row, or one finalized without detail), it fails closed: an inactive status is applied, an affirmative one isn't. Every replayed lookup status sets `refresh_required`.
  - So a confirmed expiry survives recovery without a fresh Apple call (F9, §4.4), and so does a confirmed renewal.
- **H1, billing grace.** `sub_status.status_grace_expires_date` is set from the renewal info signed with the accepted status. Plan, slot eligibility and grace use it instead of the mutable `sub_renewal.grace_period_expires_date`.
- **Q2, follow-up.**
  - Apple's signed renewal info `appTransactionId` is extracted and persisted (`sub_renewal.app_transaction_id`, first value wins). The binding check covers both transactions and renewals.
  - An existing link whose subscription Apple binds to another account (comparing the link's account, or the installation's when the link has none) no longer grants Plus (`computePlan`). It no longer counts toward the 10-device limit and isn't picked for displacement (`linkAccountOkSql`).
  - Bindings are plain facts, not journaled. After a restore, step 5's refresh of every linked subscription re-reads them from Apple.

## Implementation notes, final review points (Dec 21)

- **H3 marker.** The status upsert writes `sub_status.status_mutation` (main migration 0005), a fresh random value for each statement, only when it applies. The journaled acceptance record checks for that marker, not for a row with equal values. An equal-ordering-key lookup is therefore recorded as not accepted.
- **Q2 recovery.** A fact carrying Apple's binding is journaled as `apple_fact` in two cases: when no binding is stored yet for the subscription, or when an existing or pending link belongs to another account. Replay then restores the binding without Apple. Merging a renewal's binding no longer depends on that renewal being the newest one: a separate `UPDATE … WHERE app_transaction_id IS NULL` keeps an older signed renewal's binding.
