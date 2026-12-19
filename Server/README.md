# NextSeason V2 backend

Cloudflare Workers, D1 and Queues backend for server-side monitoring (Milestone 2, Issues #23–#29). This directory holds the Phase 1 foundations from #24. The protocol is in #23 and the Phase 1 design in #24.

Phase 1 has no public HTTP routes, so every request gets 404. Cron jobs dispatch the outbox, sweep, settle quota, resolve the security journal, check for restores and purge old data. Registration, entitlements, Watchlist sync and tokens arrive in #25. Provider polling arrives in #26, and fan-out and APNs in #27.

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
| `scripts/restore` | Owner-run restore runbook. The tests execute the same SQL files. |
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
- Security mutations go through `runJournaled`, which records the operation ID in `security_ops` in the same batch. After a restore, replay journal rows in `seq` order with `replayOperation`.
- Outbox handlers perform external effects and return their database effects; those commit together with `done` under the execution claim. Don't write to the database from inside a handler.
- Call `markDispatched` immediately before every provider call made under a quota reservation.
- `scripts/restore/runbook.sh` is the only supported way to restore the main database. A restore done any other way is detected and suspends the system until the runbook is run with `--already-restored`.
- Queue messages and cross-database references use random UUIDs. Token versions are random 128-bit values, compared only for equality.
- Never log credentials, tokens, JWS, receipts or Watchlists. Use `log()` from `src/log.ts`.
- Database IDs in `wrangler.jsonc` are placeholders. Creating resources, applying remote migrations, deploying and running the scripts in `scripts/` all change hosted state and need the owner's explicit approval.
