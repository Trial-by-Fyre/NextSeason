# NextSeason V2 backend

Cloudflare Workers, D1 and Queues backend for server-side monitoring (Milestone 2, Issues #23–#29). This directory holds the Phase 1 foundations from #24, the Phase 2 registration, entitlements and sync server from #25, the Phase 3 TV data providers from #26, and the push alerts and launch catch-up from #27. The protocol is in #23. The full designs are [Phase 1](../Documentation/V2/phase1-design.md), [Phase 2](../Documentation/V2/phase2-design.md), [Phase 3](../Documentation/V2/phase3-design.md) and [Phase 4](../Documentation/V2/phase4-design.md), with later decisions in #24 to #27.

The HTTP API covers registration (App Attest), credentials, deletion, Watchlist sync, APNs tokens, entitlement evidence, complimentary claims, `GET /v1/installations/current`, `POST /v1/reconcile` and App Store Server Notifications at a secret path.

New registrations are controlled by two separate switches, both off by default:

- `registration_enabled` gates challenges, attested registration and upgrades (`/v1/challenges`, `/v1/installations`, `/v1/installations/current/upgrade`).
- `provisional_enabled` gates provisional registration (`/v1/installations/provisional`). Turning it off also pauses monitoring for existing provisional installations.

**To stop all new registrations, turn off both.** Neither switch turns off the rest of the API: installations that already have a credential can still sync and delete their data, and App Store notifications are still accepted.

Cron jobs dispatch the outbox, sweep, settle quota, resolve the security journal, check for restores, run owner requests, project monitoring, admit new shows, refresh subscription status, recover notification history, run lifecycle purges and purge old data. For each alerting event the queue consumer creates one delivery per installation that should hear of it (`src/push/fanout.ts`).

## Provider Worker

Provider polling (#26) runs in a second Worker per backend, `src/provider.ts` with `wrangler.provider.jsonc`. It has no public address and its own CPU limit, so slow or failing provider work can't affect the API or dispatch. It uses the same databases, so the database IDs in both files must match, and both Workers are deployed together. `tvmaze_enabled` and `motn_enabled` are off by default. The restore runbook covers it: it reads the maintenance flag before every run, and its writes are fenced like all others. MotN needs one extra step after a restore (below).

### MotN (streaming availability)

The free plan is one account with 1,000 units a month, so **only one backend holds the key at a time**. The key is the secret `MOTN_API_KEY` of the provider Worker; never save it anywhere else. Before the first activation, set `motn_cycle_anchor_day` to the day of the month on which the dashboard shows the reset (UTC).

- `scripts/ops/motn-handover.sh` switches MotN on for the first time and moves it between backends. A move resets the key on MotN's dashboard, and the script checks that the old one is refused.
- Every call is reserved, journaled and charged before its reply is read. MotN's own count can raise ours, never lower it. Only the owner action `quota-correct` lowers it. If MotN's count can't be saved, no further call is made until it is.
- Calls stop, with a critical alert, if the key is refused, the plan is smaller than expected, or the reset date doesn't match. A period's first call goes alone until its reply confirms the reset date.
- **After a database restore MotN stays off** (alert `motn_waits_after_restore`), because the restored database may not know MotN's latest count or that calls were stopped. After runbook step 7, check the plan, the reset date and the usage on MotN's dashboard, then run `scripts/ops/motn-handover.sh restored <backend> <used>`.
- Matches MotN gets wrong, renamed services and mass losses are settled with `security-op.sh` (`motn-show-match`, `motn-season-match`, `motn-alias`, `motn-freeze-confirm`). The alert's key names what to decide.

## Push Worker

Alerts are sent by a third Worker per backend, `src/push.ts` with `wrangler.push.jsonc`. It runs every minute, has no public address and is the only holder of the APNs key (secrets `APNS_KEY_ID`, `APNS_PRIVATE_KEY`). Before each alert it checks once more that the person should still get it and that it is still true. All three Workers are deployed together, because a build that doesn't know the database's schema stops.

- **Switches**, all set with `security-op.sh config-set`: `push_enabled` (off by default), `push_rollout_percent` (0 by default) and `push_daily_limit` (20 alerts per installation in 24 hours; premiere alerts are always sent). Turning push off ends waiting alerts, and news from before it was turned on is never pushed. `dispatch_enabled` pauses sending and keeps the alerts.
- **Reminders** go out at 17:00 UTC seven days before a premiere, to people last told of its date at least 21 days earlier, once per season. `reminder_enabled` turns them off; `reminder_lead_days` and `reminder_gap_days` set the two periods. A change applies to dates announced from then on, and a longer lead drops reminders that would already have been due.
- **Readiness pushes** are silent background pushes, at most one in six hours, telling the app to check whether its local alerts are needed again. They are also sent while push is off.
- **Apple's answers:** "accepted" means accepted by Apple, never shown on a phone. Without a clear answer an alert is tried once more, so a rare duplicate is possible.
- **A token is disabled** only if Apple says so and the same key, host and topic work for another installation. If more than 10 of the last 200 answers are bad tokens, or 20 in a row, disabling stops (alert `push_token_disabling_stopped`) while sending continues. Find the cause, then set `token_disabling_enabled` to 1.
- **If Apple refuses our key, team or topic** (alert `push_configuration`), all sending stops, nothing is lost, and it goes on by itself once the setup is right.
- **After a database restore** the runbook's step 7 records the time. News from before it stays in the app; alerts for premieres still ahead are sent, even if that repeats one.
- `scripts/ops/push-report.sh` shows results, waiting times and the state of the safeguards.
- **Before giving the Worker a new key,** run `scripts/ops/push-check.mjs`. It asks Apple whether the key works in that environment, without reaching a phone. It can't show whether the key may use our topic; only an accepted alert does.

## Catching up at launch

`POST /v1/reconcile` sends the app what it missed and the current state of its shows. It works with push off and changes no delivery. The app keeps its own position for each show, in two streams: season events (`after`) and availability events in its country (`availabilityAfter`).

- A stream without a cursor gets the current state and no old events. The same happens after a restore, when the answer has another `epoch` and `cursorReset`: the app then drops all its cursors, also those of shows it hasn't asked about yet.
- An answer holds at most 500 events, 50 states and 1 MB. Shows that no longer fit are `deferred`, shows synced a moment ago are `pending`, and `more` means that a show has another page. The app passes the first answer's `upTo` along, so news that arrives meanwhile can't keep it going.
- State has a `stateVersion`, which the app returns. If the server's differs, the state is sent again, because a provider's first answer, some corrections and the age of the data change it without an event.
- State says how old it is. Seasons are fresh when they were checked in the last 48 hours and since the show's monitoring began; otherwise a check is brought forward. Availability is `known`, `unknown` or `off`, and a season that isn't listed is unknown, not unavailable. The same goes for what a `truncated` list leaves out.
- Fresh state carries a `stateAck`. Only when the app returns it does the server stop sending the state of a show that had been paused or outside the plan.

## Layout

| Path | Contents |
| --- | --- |
| `migrations/main`, `migrations/journal` | D1 schema for the main database and the security journal. The journal is never restored together with the main database. |
| `src/db/guarded.ts` | The only write path for the main database. It enforces the restore fence, the writer deadline and optional installation guards. |
| `src/events.ts` | Atomic snapshot, event and outbox recording |
| `src/outbox.ts` | Dispatch, queue and DLQ consumers, sweeper, replay |
| `src/work.ts`, `src/quota.ts`, `src/counters.ts` | Shared work items and leases, provider quota reservations, global limits |
| `src/journal.ts`, `src/restore.ts` | Journal write order and resolver, maintenance mode, detection of restores done outside the runbook |
| `src/ops.ts`, `src/retention.ts`, `src/log.ts` | Heartbeats, alerts, usage metering, retention purge, redacting logger |
| `src/http`, `src/identity` | Request pipeline, authentication, registration, rotation, deletion, contact tracking |
| `src/entitlements` | StoreKit verification, App Store Server API, facts merge, effective plan, link admission, notifications, status job |
| `src/watchlist.ts`, `src/apns-token.ts`, `src/projection.ts`, `src/admission.ts`, `src/current.ts`, `src/reconcile.ts` | Watchlist snapshots, tokens, monitoring projection, show admission, current state, catching up at launch |
| `src/security` | The security-operation catalog (live, owner requests and replay share it), the replay job and owner requests |
| `src/provider.ts`, `src/tvmaze` | The provider Worker: TVMaze client, season rules, event classification and the runner |
| `src/motn` | MotN: reading large replies (`frame`, `client`), season matching (`match`), availability rules (`classify`), pacing (`plan`, `quota`), the runner (`run`) and owner actions (`actions`) |
| `src/demand.ts`, `src/breaker.ts` | Which shows need watching; one runner per provider and its outage breaker |
| `src/push.ts`, `src/push` | Alerts: recipients (`fanout`), the check before sending (`rules`), wording (`text`, `zones`), Apple's service (`apns`), the seven-day reminder (`reminder`), the sender (`run`) and what an answer changes (`outcome`) |
| `src/lifecycle.ts` | Provisional expiry, orphan purge, Phase 2 retention |
| `scripts/restore` | Owner-run restore runbook. The tests execute the same SQL files. |
| `scripts/ops/security-op.sh` | Owner security operations (suspend, reset, claims, `config-set`, …), executed by the Worker as journaled owner requests |
| `scripts/ops/motn-handover.sh`, `scripts/ops/provider-report.sh`, `scripts/ops/push-report.sh` | Moves the MotN account between backends; read-only figures about provider monitoring and alerts |
| `scripts/ops/replay-outbox.sh` | Owner-run replay of dead or parked outbox rows |

## Tests

Requires Node.js 22 or later. Tests run inside the Workers runtime with local D1 bindings, through Cloudflare's Vitest integration. No Cloudflare account is used.

```sh
npm ci
npm test            # Vitest in workerd, local D1
npm run typecheck
```

Fault scenarios in the tests are deterministic interleavings within one process: delayed or failed batches, timeouts after commit, lost or duplicated queue messages, and a restore simulated by rewinding every table, including `sqlite_sequence`. Real Queues delivery, Time Travel restores and hosted CPU need the hosted drill described in #24.

## Safety rules

- Every main-database mutation goes through `guardedBatch`. A test fails if other code writes directly.
- Security mutations are catalog actions (`src/security/catalog.ts`) run through `runJournaled`, which records the operation ID in `security_ops` in the same batch. After a restore, runbook step 4 asks the Worker's maintenance job to replay them in `seq` order; uncertain operations that would loosen access are not applied and are listed for review.
- Every owner change to `config` goes through `security-op.sh config-set`, so a restore can't silently undo it. Runbook-managed keys are excluded.
- Outbox handlers perform external effects and return their database effects; those commit together with `done` under the execution claim. Don't write to the database from inside a handler.
- Call `markDispatched` immediately before every provider call made under a quota reservation.
- `scripts/restore/runbook.sh` is the only supported way to restore the main database. A restore done any other way is detected and suspends the system until the runbook is run with `--already-restored`.
- Queue messages and cross-database references use random UUIDs. Token versions are random 128-bit values, compared only for equality.
- Never log credentials, tokens, JWS, receipts or Watchlists. Use `log()` from `src/log.ts`.
- Secrets (Wrangler secrets, never committed): `NOTIFICATION_PATH`, `APPLE_API_ISSUER_ID`, `APPLE_API_KEY_ID`, `APPLE_API_PRIVATE_KEY`, and on `dev` only `STOREKIT_TEST_ROOT_B64`. The other two Workers hold `MOTN_API_KEY` and the APNs key. `TEAM_ID` (JTVUXCB28U, owner-confirmed) is set per backend in `wrangler.jsonc`.
- Database IDs in `wrangler.jsonc`, `wrangler.provider.jsonc` and `wrangler.push.jsonc` are placeholders. Creating resources, applying remote migrations, deploying and running the scripts in `scripts/` all change hosted state and need the owner's explicit approval.
