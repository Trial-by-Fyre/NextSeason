# NextSeason V2 monitoring: Phase 4 push and reconciliation design (Draft 3)

> **Repository note (January 1, 2027).** This is the full Phase 4 design for [#27](https://github.com/Trial-by-Fyre/NextSeason/issues/27), kept here so the project's history doesn't depend on an assistant's private notes. Below this note, the text is the working document. It was kept up to date during implementation, but its status line, "No code" and some "next" steps describe the time before it. "The spec" is the Phase 0 protocol, posted in [#23](https://github.com/Trial-by-Fyre/NextSeason/issues/23). Row numbers such as P4-35 refer to the behavior matrix in §10.
>
> The code in `Server/` and the records in #27 are authoritative. §8.5 is the contract for the app (#28), §8.7 describes stage 4c as built, and §14 lists every review finding.
>
> | Design text | Final code or result |
> |---|---|
> | §2.1: the 10,000 ms CPU limit is to be tuned | Measured on a hosted run: at most 368 ms. The limit stays. |
> | §3.7: until V-2 shows what Apple checks first | It was shown: Apple checks the key and its environment, never the topic. The single real alert after a configuration fault stays. |
> | §8.7, §14: hosted CPU of large requests still to be measured | Measured: at most 29 ms, of 300 allowed. |
>
> Still open: sending speed (1,000 recipients took 296 of 300 seconds), the Production key and real phones, all in [#29](https://github.com/Trial-by-Fyre/NextSeason/issues/29).

Issue #27 · Draft 3 · December 31, 2026 (Pacific) · Author: Claude Code (Opus 5.6)
Status: **revised after two ChatGPT reviews (G1 to G12, R2-1 to R2-5) and a fresh Claude review with a re-check (C1 to C15, N1 to N6); the answers are in §14. No code.** ChatGPT allows stage 4a once R2-1 and R2-2 are settled, without waiting for V-1 and V-2. Builds on the Phase 0 protocol (#23, "the spec") and the [Phase 1](https://github.com/Trial-by-Fyre/NextSeason/blob/main/Documentation/V2/phase1-design.md), [Phase 2](https://github.com/Trial-by-Fyre/NextSeason/blob/main/Documentation/V2/phase2-design.md) and [Phase 3](https://github.com/Trial-by-Fyre/NextSeason/blob/main/Documentation/V2/phase3-design.md) designs. Changes to those are marked **[refines …]**.

Evidence tags: **[A]** documented platform rule; **[O]** observed in our code or reports; **[P]** product decision already made; **[U]** unverified, with the check that settles it; **[R]** recommendation for reviewers to challenge.

## 0. Scope, risk, decisions

**Risk: High.** Alerts can be missed or repeated, sending can't be undone, and the work is asynchronous, concurrent and private.

**Builds:** recipient selection; per-installation deliveries; the APNs client and sender; retries, ambiguity and outage handling; token disabling; the seven-day premiere reminder; the background push that tells the app to re-check readiness; `POST /v1/reconcile`; operator alerts for all of it.

**Doesn't build:** any app code, screen, cutover, catch-up banner or push entitlement (#28); real-device and production APNs checks, shadow run and rollout (#29); new provider polling. Two small additions to #26's provider code are needed (§5.3).

**App code [R].** #25 included a client core. Here I recommend server only, with the app's side written as a contract (§8.5) and shared JSON fixtures. The app side must apply reconcile results to the saved Watchlist in one step, which is #28's work, so a separate core now would be written twice.

**Stages, each reviewed separately:** 4a deliveries and sending, 4b reminder and readiness push, 4c reconcile. Everything stays behind `push_enabled` = 0.

### 0.1 Questions for the owner

| ID | Question | Recommendation | Status |
|---|---|---|---|
| D27-1 | Should news found at night wait until morning? | Send right away, as the app does today. The phone's own Sleep and Focus settings silence it | **[P] Send right away (owner, Dec 31)** |
| D27-2 | What if many shows have news at once? | One alert per show, with a safety limit of 20 a day; the rest appears in the app | **[P] One alert per show, limit 20 a day (owner, Dec 31)** |
| D27-3 | Alert wording | Table in §5.2, with the date added to both premiere alerts | **[P] Approved with that change (owner, Dec 31, through ChatGPT's review)** |
| D27-4 | When does the seven-day reminder go out? | 17:00 UTC: 9 AM Pacific, noon Eastern and 5 PM in London in winter, one hour later on the clock in summer. In Sydney that is 3 or 4 AM the next day, accepted | **[P] 17:00 UTC all year (owner, Dec 31, through ChatGPT's review)** |
| D27-5 | After a database restore, should news from the lost period be pushed again? | No. It appears in the app. Most of it was already pushed, and repeating it could mean days of old alerts at once | **[P] Only in the app; alerts for premieres still ahead are sent (owner, Dec 31)** |

All five are answered.

### 0.2 Invariants
1. An event is never lost because a push failed. Reconcile returns it whatever APNs did.
2. A push recorded as accepted is never sent again in normal operation. After a database restore it may be (spec §2.8, accepted). If Apple accepts one and we fail to record it, it counts as ambiguous.
3. At most two submissions of one alert can have an accepted or unknown outcome.
4. Nothing is sent to an installation that is no longer entitled to it, as checked immediately before the submission.
5. "Accepted by Apple" is never called delivered, received or seen, in a field, log or report.
6. Turning push off or on, adding a show, changing country, returning from a pause or restoring never causes a burst of old news.
7. A newer registration is never disabled because an older one failed.
8. The app is never told to stop its local alerts while the server has no usable token for it.

## 1. Facts this design depends on

| Fact | Tag |
|---|---|
| APNs is best effort and may reorder. If a device is offline it stores **one** notification per app, usually the latest, for up to 30 days | [A] [Sending requests](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) |
| `apns-expiration` is honored by best effort only. A notification may arrive after it | [A] same |
| `apns-collapse-id` ≤ 64 bytes; payload ≤ 4,096 bytes; a background push must use priority 5 | [A] same |
| The provider token's `iat` may be at most one hour old. Refresh it at most every 20 and at least every 60 minutes. The same token may be used by several servers | [A] [Token-based connection](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) |
| New team keys work in either sandbox or production, two per environment. Older keys that work in both remain valid | [A] same |
| Retry 5xx after 15 minutes. Don't retry `BadDeviceToken`, `DeviceTokenNotForTopic`, `Forbidden`, `ExpiredToken`, `Unregistered`, `PayloadTooLarge`. A 410 carries the time at which the token stopped being valid | [A] [Handling responses](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns) |
| Background pushes aren't guaranteed; no more than two or three an hour; a newer one replaces one being held; lost if the app was force-quit | [A] [Background updates](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app) |
| A Worker run waits for at most 6 responses at once and may make 10,000 subrequests; a cron run may last 15 minutes | [A] [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Database queries count against a limit per run: 10,000 by default on our plan, and a batch counts as one. Phase 1 recorded 1,000, which is out of date | [A] [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| D1 runs one query at a time. A timed-out write may still have happened | [A] [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [debugging](https://developers.cloudflare.com/d1/observability/debug-d1/) |
| A deployed Worker reached sandbox APNs with `fetch()` and a phone received the alert. Local `workerd` can't reach APNs | [O] December POC |
| No row has ever been written to `deliveries` or `delivery_attempts`: fan-out is a placeholder | [O] code |
| The app is English only, and its tap handling reads a top-level integer `showID` | [O] code |
| Stored TVMaze data has the broadcaster's name and country but not its time zone. Stored MotN data has service IDs but no display names | [O] code |
| At 12:00 UTC it is already the next date somewhere in 14 countries or territories, New Zealand and Russia among them | [O] computed from tzdata, January and July 2027 |
| Whether Cloudflare shares APNs connections between runs, how fast we can send, and whether Apple counts re-signed tokens as new | [U] hosted check V-1 |

## 2. Overview

```
event + outbox row  →  fan-out (public Worker's queue consumer)  →  deliveries
deliveries          →  push Worker, every minute  →  check, claim, send, record
events + snapshots  →  POST /v1/reconcile  →  app
```
The two paths share only the events.

### 2.1 A separate push Worker [R]
One per backend, `src/push.ts` with `wrangler.push.jsonc`: no public address, a one-minute cron, `cpu_ms` 10,000 to be tuned, and the only holder of the APNs key.
- The public Worker's 300 ms of CPU doesn't suit sending, and a key that can push to every user shouldn't sit behind a public address.
- It isn't part of the provider Worker, because reading very large MotN replies could exhaust memory in the middle of a send.
- **Rejected:** one queue message per delivery. It costs several database writes and a queue message each, and parallel consumers would each need the provider token and the outage state.
- It takes the existing one-run-at-a-time lease (`breaker.ts`, provider `apns`), held for 3 minutes. A run stops starting groups after 50 seconds or 200 groups, which is about 2,000 of the 10,000 database calls a run may make, so outcomes can always be recorded.
- All three Workers check the schema and maintenance state, are deployed together and are listed in the restore runbook.

### 2.2 Who gets a delivery: fan-out
The `fanout` handler reads the event, then repeats one guarded statement: insert deliveries for the first 1,000 qualifying installations **that don't have this `alert_key` yet**, in ID order. It is done when a page inserts fewer than 1,000, and that last page commits with the outbox row's `done` (Phase 1 contract).
- **Progress is the rows themselves,** so an interrupted fan-out needs no saved position: the next run continues with whoever is missing. Every page also requires that this run still holds the outbox row's execution claim.
- **Membership changing meanwhile is harmless.** Someone who begins monitoring later has a later `monitored_since` and doesn't qualify. Someone who leaves is caught before sending.
- `(installation_id, alert_key)` is unique, so a repeat changes nothing.

A recipient must satisfy all of these, in the statement itself, so that cached switches can't matter:
- `push_enabled` is on, and the event was detected at or after `push_enabled_since` and less than 30 days ago;
- the event has `alert`;
- the association has `effective_monitoring` = 1 and a non-null `monitored_since <= newsSince`; for availability also the same country and `country_changed_at <= newsSince`;
- the installation is live (`LIVE` in `demand.ts`), is in the rollout share and has an enabled token.

Everyone else simply has the event in reconcile. Stored plan and monitoring values only choose candidates here; §3.3 decides.

**`alert_key`** is `g:` plus the `groupKey` for grouped announcements and `e:` plus the event's seq otherwise; reminders are in §4. **Groups:** only members with `alert` whose own `newsSince` passes for this recipient count. The delivery points to the lowest such event.

Dispatch today moves at most 50 outbox rows a minute. It will repeat up to 10 times per run, so a busy release day doesn't hold up premiere alerts. The queue consumer also gets the schema check that the other entry points have, so an old build can't finish fan-out rows without creating deliveries.

### 2.3 Switches

| Switch | Off means |
|---|---|
| `push_enabled` | Server alerts stop and `serverPushEnabled` is false, so phones take over again. Waiting deliveries become `suppressed` (`push_off`) in the same batch. Events recorded meanwhile never become pushes. A readiness push is scheduled for everyone with a token |
| `push_rollout_percent` | Share of installations included, by a fixed hash of the random installation ID. Raising it only adds people. Lowering it schedules a readiness push for those who leave |
| `dispatch_enabled` | A pause: fan-out and sending wait, nothing is dropped except by expiry |
| `reminder_enabled` | No reminders |

**`serverPushEnabled` in `/current`** becomes true only if `push_enabled` is on, this installation is in the rollout **and it has an enabled token that isn't marked as not working (§3.6)** **[refines Phase 2 §8]**. Without the last condition, someone whose token is missing or disabled would lose local alerts and get none from us.

`push_enabled_since` is set in the same journaled step, and only when the switch really goes from off to on. Repeating "on" changes nothing.

## 3. Sending (stage 4a)

### 3.1 States **[refines Phase 1 schema]**

| State | Meaning |
|---|---|
| `pending` | Waiting for its time, a retry or another alert's outcome |
| `submitting` | Recorded just before the request starts |
| `apns_accepted` | Apple answered 200. Final |
| `apns_ambiguous` | We can't tell whether Apple took it, and the extra try is used up or no longer allowed. Final |
| `apns_rejected` | Apple refused it for good. Final |
| `expired`, `suppressed` | Never accepted, and no longer wanted, with a reason. Final |

Once any try was ambiguous, the row can only end as `apns_accepted` or `apns_ambiguous`, whatever stops it later.

No state says that a phone received or showed an alert, because this design has no way to observe it.

Each submission is a `delivery_attempts` row with its own ID, `apns-id`, the token version and `registration_id`, times, status and reason. The `apns-id` is saved before sending.

### 3.2 One run
1. Take the lease. Check schema, maintenance, switches and the breaker. Load the provider token.
2. Turn leftovers of a dead run (`submitting` for over 3 minutes) into ambiguous tries (§3.5). Expire what is past its time.
3. Take up to 6 due deliveries, each for a different installation. Premiere alerts come first, then the rest by due time.
4. Read everything about them in **one batch**, so it is one consistent picture: event, installation, entitlement facts, associations, token, provider data and history. Decide each (§3.3, §3.4) and write its text.
5. **Claim.** One guarded batch marks the rows `submitting` and adds their attempts. For each row it requires that **nothing the decision used has changed**:

   | Compared | Covers |
   |---|---|
   | Delivery still `pending`, lease still ours | Another run |
   | `installations.projection_token` | Plan and link changes, device displacement, status, Watchlist and country. The projection already relies on it. The re-check found two small gaps, which 4a closes: `claim.ts` filling in a missing Apple account, and a status lookup that clears `refresh_required` |
   | The plan's own end time is still ahead; installation live | Entitlements that end by time alone |
   | The association's `monitoring_id` (§9) | Paused and resumed, removed and added again |
   | `apns_tokens.registration_id`, enabled | Registration changes, also of the same token |
   | `write_seq` of the show's TVMaze and, for availability, MotN data | Date changes, removed offers |
   | `push_enabled`, rollout, `push_enabled_since`, `push_restored_at`, `dispatch_enabled` | Switches and restores |
   | `expires_at` is still ahead, by the database clock | Everything that waited |
   | For a reminder: `reminder_enabled`, the history row's round and date, not yet reminded except by this same delivery (its extra try), and its last date alert at least 21 days ago | Creating a reminder decides nothing about sending it later |

   A row that fails stays `pending` and is decided again from fresh data in the next group. After three such losses it waits a minute.
6. Read the maintenance flag from the journal, uncached. If it is set, or more than 5 seconds have passed since the claim, give the rows back to `pending` without counting a try. The attempt row stays, marked `not_sent_again`.
7. Send at once, all 6 together, each with a 10-second limit. Always consume or cancel the reply body.
8. Record all outcomes in one guarded batch, by the rules of §3.2a. Repeat from 3.

Only the journal read lies between the claim and the request. **Accepted race:** a change in that moment isn't seen. **[refines spec §2.8]** The maintenance flag is read before each group of at most six simultaneous sends, not before each one.

**A run that stalls and wakes up:** the lease outlasts a run by far and the 5-second rule stops a late send. A stall exactly between step 6's check and the request can't be excluded by any design.

### 3.2a Recording outcomes, late and recovered ones
A delivery names its **current attempt**. An outcome is *current* if the delivery is still `submitting` with that attempt. Otherwise it is *late*: a recovery or a newer try has taken over.

| | Current | Late |
|---|---|---|
| The attempt's own row | Gets its result | Gets its result, replacing "unknown" |
| 200 | `apns_accepted` | `apns_accepted`, unless it already is. A newer try that is waiting is cancelled; one that is running becomes late itself |
| Anything else | §3.5 | **Nothing else changes:** not the state, the retry time, the counters or the history. A 200 already recorded always stays |
| Token disabling | §3.6 | §3.6, because its guard refers to the registration, not to the delivery |
| Error thresholds and breaker | Counted | Not counted |

- **A dead run's leftover is recovered by the same function that records an ordinary ambiguous answer,** in one batch: attempt "unknown", ambiguous count, next try or final state, history, and for a reminder "reminded". So the two can't differ.
- **History** is written only if the association still has the `tracking_id` the delivery was created with. That ID is new each time a show is saved, and a pause keeps it. So a late or recovered result can't create history for a show that was removed, or removed and saved again. A late 200 makes the stored last message certain only if that message came from the same event.
- **After a restore** the old run's fence no longer matches, so it can't write anything. The restored copy of its row, if it was `submitting`, is recovered as ambiguous.
**Target:** 1,000 recipients of one event within 5 minutes of its creation [U, V-1]. **Measured (Jan 1, 2027):** 296 seconds, so met with almost no margin. Runs that were probably far from the database took twice as long per group; placing the sender near it is proposed for #29.

### 3.3 Checks right before sending

| Check | If it fails |
|---|---|
| Installation live, in the rollout, push on | `suppressed` |
| Detected after push was last switched on, and §7.1 after a restore | `suppressed` |
| Plan computed fresh, and the show among this installation's eligible shows, by the same function `/current` uses | `suppressed` |
| Show still saved and active, `monitored_since` still at or before `newsSince` (so a pause and return in between suppresses it) | `suppressed` |
| Same country, for availability | `suppressed` |
| Token enabled, which also means notifications are allowed: withdrawing permission deletes the token. The server knows no other preference | `suppressed` (`no_token`). If only the version changed, the new one is used |
| Not past `expires_at` | `expired` |
| Still true (below) | `suppressed` (`superseded`) |

**Still true,** judged against the stored provider data:

| Kind | Condition |
|---|---|
| `season_announced` | At least one of the delivery's seasons (§2.2) still exists and has no date. Only those are named |
| `season_scheduled`, `season_date_changed` | The season still has this date. Suppressed as `already_told` only if the last message this installation can have seen about the season gave exactly this date (§4) |
| `season_date_withdrawn` | Still no date |
| `season_premiering` | Same date. If the time moved and more than 2 hours 30 minutes remain, it waits for the new time, and its expiry moves to the new premiere |
| `season_airing` | Same date, and §3.4 |
| `series_ended` | Still ended, with no season ahead |
| `season_available`, `season_new_option`, `season_returned` | At least one of the event's offers is still listed in that country, after following approved service renames (`motn_aliases`). Only those are named |
| Reminder | §4 |

For TVMaze news, suppressing a superseded alert is safe: the change that replaced it is an event of its own. **MotN has one exception.** If a wrong season match is corrected while an alert waits, #26 deliberately creates no second event. The alert would name the wrong season, so it is suppressed (`match_corrected`) and counted in the report; the right season's availability is in the app. This needs a correction during a retry, so I accept it (§13).

### 3.4 Rules between alerts
- **`season_airing`** follows Phase 3 §3.6 exactly. The sender looks for this installation's alert for the same season and date, or one of its `earlierDates`: `season_premiering`, or a date alert with `replacesPremiere`. Accepted: suppressed (`premiere_accepted`). Still `pending` or `submitting`: look again in 5 minutes. Anything else: send.
- **Many shows [P D27-2]:** at most 20 alerts per installation in any 24 hours. Further ones are `suppressed` (`daily_limit`) with an operator warning. It is a hard limit for everything except premiere alerts, which count but are always sent. What counts is deliveries, not tries: one that was accepted or had an ambiguous try counts once, by its first try. Refused ones don't count.
- **Night [P D27-1]:** no delay.

### 3.5 Outcomes
Rows are checked from the top; the first match wins. A successful reply has no reason; only errors do.

| Apple's answer | Result |
|---|---|
| 200 with the `apns-id` we sent | `apns_accepted` |
| No answer, a timeout, a connection error, a Worker that died; 200 with another or no `apns-id`; an error without our `apns-id` or a readable reason | Ambiguous try |
| 403 `ExpiredProviderToken` | Not accepted, no try used. Renew the provider token if it is over 20 minutes old, once per run. The alert goes back to `pending` and through every check and a new claim, with its own attempt row [CR-B1]. Otherwise as the next 403 row |
| 429 `TooManyProviderTokenUpdates` | Not accepted, no try used; sending pauses for 20 minutes. An operator alert only if it happens again |
| Any other 403, `BadTopic`, `MissingTopic`, `TopicDisallowed` | Our configuration is wrong. Not accepted, no try used; all sending stops (§3.7) |
| 410 `Unregistered`, `ExpiredToken` | `apns_rejected`; disable the token (§3.6) |
| 400 `BadDeviceToken`, `DeviceTokenNotForTopic` | §3.6 |
| 500, 503, 429 `TooManyRequests` | Confirmed not accepted. Try again after 15 minutes, 1, 6 and 24 hours, or later if `Retry-After` says so; then `apns_rejected`. Premiere alerts: every 15 minutes until they expire |
| 413 and other 4xx | `apns_rejected`, operator alert: a defect in our request |

**The one extra try [P #18].** After a first ambiguous try the delivery is due again in 5 minutes, goes through every check again and is sent once more with the same collapse ID. A second ambiguous try is final. My reading: a confirmed refusal (say 503) during the extra try doesn't use it up, because Apple didn't take anything. The normal limits on tries and expiry still apply. So invariant 3 holds and an alert isn't lost for no benefit.

**An outage must not use up the extra try.** While the breaker is open nobody's alert is sent, and the extra try waits.

A dead fan-out row replayed by the operator is safe: deliveries are unique and expiry still applies. Finished deliveries can't be replayed.

### 3.6 Disabling tokens **[refines spec §6.2 and Phase 2 §7]**
- Only through the journaled `token_disabled` action, for the exact version that was sent.
- **Every successful registration gets a new random `registration_id`,** also when the token is unchanged. Today nothing but a time changes then, so a stale failure could disable a token the app has just renewed. The sender records the ID with the attempt.
- **Both the live operation's guard and the action's effect require that ID** as well as the version. If a registration came a moment earlier, the whole operation is refused and never enters replay.
- **If the Worker dies after a refusal, before the journal is updated,** the resolver finds no receipt and marks the operation failed, so it isn't replayed. If a restore comes first, it is replayed as uncertain, and the effect still touches only the registration that failed.
- **`token_version` keeps its present meaning and its role in the journal.** Giving it a new value each time, my first idea, would have let withdrawn tokens come back after a restore, because journaled removals match the version.
- **410** carries the time at which the token stopped being valid. If the registration we sent to is *newer*, the answer is outdated: nothing is disabled and the registration isn't marked as failing either [CR-B3]. Both values belong to that registration, so they can't change meanwhile.
- **The newest request decides about a registration [CR-B2].** Attempt rows are written before each request, so their order is the order of the requests. A late refusal doesn't mark or disable a registration that a later request proved good, and its alert is tried again. A late acceptance doesn't clear a later failure. The guard of the journaled action checks this too.
- **Replay after a restore:** if the restored row has an earlier registration, nothing is disabled, and the next failure does it again. If it has exactly the failed one and a later renewal was lost, it is disabled. That is the safe direction: `serverPushEnabled` turns false, local alerts continue, and the app registers again at its next start.
- If the journal is busy with another action for the installation, disabling is skipped. The next failure tries again.

**`BadDeviceToken` and `DeviceTokenNotForTopic`** can mean a dead token or that *we* use the wrong environment or topic.
- **If Apple accepted a push for another installation, with the same key, host and topic, in the last 24 hours,** the token is at fault: `apns_rejected`, and that version is disabled.
- **Otherwise we can't tell.** The delivery goes back without using a try, and nothing is sent to that registration for an hour, unless it registers again or our key, host or topic changes. No token is touched. After three different installations like this, sending enters **trial mode**, also in the middle of a run, with an operator alert.
- **Trial mode:** each run tries up to six installations not tried in the last hour, one at a time, and stops at the first acceptance. A new key, host or topic starts the trial afresh, so a small group of testers can't be used up. An acceptance ends the trial, and the waiting ones are then judged by the first rule, unless disabling is stopped. So three dead tokens, or many junk ones, can slow sending but never stop it for good, and a wrong environment disables nobody's token.
- **The spec's safeguard stays [R2-1]:** if `BadDeviceToken`, `DeviceTokenNotForTopic`, `TopicDisallowed` or `InvalidProviderToken` make up more than 5% of the last 200 answers (more than 10), or come 20 in a row, **all automatic disabling stops,** also after a 410, with a critical operator alert.
  - Each registration counts once until Apple accepts a push to it, and each configuration fault counts only when it begins. Probes never count. So three dead tokens tried every hour can't add up to 20.
  - The stop is recorded in the batch that records the outcomes, before any token is disabled, and then journaled as the switch `token_disabling_enabled` = 0. So it survives a restore like any other switch.
  - **Only the owner starts it again,** after a diagnosis, by setting that switch to 1. That also clears the 200 answers and the streak. An uncertain replay can turn it off, never on.
- **A failing registration that isn't disabled is marked as not working,** in trial mode, in the "can't tell" case and while disabling is stopped. `serverPushEnabled` is false for it, so the phone goes back to local alerts instead of getting none. The mark refers to the `registration_id`: a new registration or an accepted push ends it. Sending may still try it.
- **Sending is a separate matter.** While disabling is stopped, installations that work are served as usual. A token that fails is left alone: its delivery waits as in the "can't tell" case, and nothing else goes to that registration for an hour. After a 410 the delivery is `apns_rejected` and the token stays enabled.
- So at most about ten tokens can be disabled before the safeguard acts.
- An alert that was rejected isn't sent again when a new token arrives. It is in the app.

### 3.7 Outages and configuration faults
- **Outage:** three ambiguous or 5xx results in a row open the breaker for 1, 2, 4 … up to 30 minutes.
- **Configuration:** one such answer opens it at once, with a critical operator alert.
- **Probe:** a request to a made-up device token, so it uses no one's alert. During an outage it is due when the breaker's wait ends; for a configuration fault every 15 minutes, and hourly after a day. Never more than one at a time.
- **What a probe proves:** only that Apple answered. After an outage that is enough to resume. After a configuration fault, until V-2 shows that Apple checks the key and topic first, sending resumes with a *single* real delivery, and only its acceptance reopens the rest. A probe never proves the environment; trial mode does that.
- `push-check` lets the owner run the probe by hand. It comes with the hosted check of V-1 and V-2, not in 4a.

### 3.8 Provider token
One token per backend, signed by the one running sender, renewed after 45 minutes and never within 20. Different runs may use different isolates, so it is kept in the database, encrypted: a copy of the database can't be used to push.
- AES-256-GCM with a random nonce per write. The key is derived with HKDF from the APNs private key. The backend, key ID, team, topic and issue time are authenticated with it, so a token from another setup doesn't open.
- **Key rotation:** a stored token under another key ID, or one that doesn't open, is ignored and replaced, and the acceptance record of §3.6 starts afresh. The old key is revoked only after the new one was accepted.
- A token that can't be opened or was lost in a restore may mean renewing within 20 minutes. Apple may refuse that, which only pauses sending (§3.5).

### 3.9 Request

| Field | Value |
|---|---|
| Host | `dev` sandbox; `beta` and `prod` production |
| Priority | 10 for alerts, 5 for background |
| Collapse ID | `tv.{show}.S{season}` for everything about a season's dates, premiere and reminder, so the newest replaces older ones and a resend replaces itself. A group announcement has its own, `tv.{show}.g` plus a short hash, so a later date for one season doesn't remove news of the other. `tv.{show}.ended`. Availability: `av.` plus a short hash of the event key, so two services don't overwrite each other. The seq isn't used, because a restore can give it to a different event |
| Sound | Default, as today. No badge, no time-sensitive level |
| Custom data | `showID`, and `event: {epoch, seq}`. A reminder has no event, so it has only `showID`. The readiness push has only `readiness: true` |

**[refines spec §3.4]** The spec allowed only an opaque event ID. The app needs `showID` to open the show on a tap, and the payload already contains its name, so a public TVMaze number reveals nothing more.

**Expiry**

| Kind | Expires |
|---|---|
| `season_premiering`, or a date alert replacing it | The premiere; end of the premiere date if only the date is known |
| `season_airing` | 7 days after detection |
| `season_scheduled`, `season_date_changed` | The premiere, at most 30 days after detection |
| Reminder | 00:00 UTC on the premiere date, or the premiere's own time if that is known and earlier |
| All others | 30 days after detection |

Retries never extend it. Only a premiere that moves does, and never beyond 30 days after detection.

## 4. History and the seven-day reminder (stage 4b; the history itself in 4a)

**`season_push_history`** outlives deliveries. It has one row per installation, show and season, refers to the association and is deleted with it. So removing a show forgets it, and a show restored from the archive starts fresh.

| Part | Updated | Used for |
|---|---|---|
| Last message: event seq, its date or "no date", and whether it is certain | At the first accepted **or** ambiguous try of a scheduled, changed or withdrawn alert, never by an older event than the one stored | `already_told` (§3.3). It applies only if the message is certain, so a doubtful one never silences a true alert |
| Last date alert: when | With the above, for alerts that gave a date | The 21-day gap |
| `reminder_at`, round, reminded | Below | The reminder |

- **Which alert starts the 21 days [R]:** the *latest* `season_scheduled` or `season_date_changed` submitted, accepted or ambiguous. Someone told of a new date ten days ago doesn't need a reminder. "Submitted" is #18's word, and it doesn't claim receipt.
- **`reminder_at` is always calculated from the date stored for the show,** never from an event's payload, so events handled out of order can't set a wrong one. It is 17:00 UTC [P D27-4] seven days before the premiere, if that is at least 21 days after the last date alert; otherwise empty.
- It is recalculated when a row is written and when any date event of the season fans out, pushed or not. A withdrawn date clears it.
- **When due,** the sender recalculates first. If TVMaze shows no date just then, it waits, because only the confirmed withdrawal ends it. It also waits while a date alert for the season is still to be created or sent; the decision and the claim check that again. The decision also checks the 48 hours again: a reminder waits for fresh data for up to three days after it was made, then it is `suppressed` (`stale`). If the date moved, it stores the new time and does nothing else. Otherwise it creates the delivery if the date was validated in the last 48 hours. With stale data it waits, and every run looks again, until three days after the due time (four days before the premiere). A time before push was last switched on, or before a restore, makes none. All checks of §3.3 apply, except that `monitored_since` only has to be set.

**If the date changes after the reminder was created but not sent**
- Its key is `r:{tracking_id}:S{n}:{round}`, so a show saved again doesn't collide with its earlier reminders, and it stores the date it is for. The history row names the delivery of the current round (`reminding`). The claim in §3.2 requires that the show's data hasn't changed since the decision, so an outdated reminder can't be submitted.
- It is then `suppressed` (`superseded`). The next run, a minute later, closes the round and recalculates `reminder_at`. One statement does this for every way a reminder can end.
- **Creating a reminder clears `reminder_at`. Whenever one ends without an accepted or ambiguous try, for any reason, the round goes up.** So a later date change can set a new time and create a new reminder, even if the date returns to an earlier one. Without a date change there is no second attempt.
- At the first accepted or ambiguous try the season is marked reminded, with the delivery that did it, in the batch that records the outcome. After that there is no further round: one reminder per installation and season, even if the date moves again. A move is still announced by its own alert.
- A reminder whose try was ambiguous and whose date then changed isn't sent again.

It names the original broadcaster and says nothing about streaming. No provider request is made for it.

## 5. Text

### 5.1 Rules
English text is written by the server **[R]**. Localizable keys would show wrong text in any app version that lacks a key, and the app has one language. Title: the show's name, as today. Names are shortened by whole characters if the payload would exceed the limit.

### 5.2 Wording [P D27-3]

| Alert | Body |
|---|---|
| Announced | Season 5 announced. Date to be confirmed. / Seasons 5 and 6 announced. Dates to be confirmed. |
| Scheduled | Season 5 premieres January 5 on HBO. |
| Date changed | New date: Season 5 now premieres January 12 on HBO. |
| Date withdrawn | Season 5 no longer has a premiere date. |
| Premiere, 90 to 150 minutes left and a time to show | Season 5 premieres in two hours! January 5 at 9:00 PM EST on HBO. |
| Premiere, date only | Season 5 premieres today, January 5, on HBO! |
| Premiere, otherwise | Season 5 premieres January 5 at 9:00 PM EST on HBO. |
| Airing | Season 5 premiered January 5 on HBO. |
| Ended | This series has ended. |
| Available | Season 5 is now available: Netflix (subscription), Apple TV (buy, rent). |
| New option | New way to watch Season 5: Tubi (free). |
| Returned | Season 5 is available again: Netflix (subscription). |
| Reminder | Reminder: Season 5 premieres January 5 on HBO. |

- **"In two hours!" can be read late.** A phone that was off may show it 30 minutes before the premiere, because Apple keeps the text as sent. That is why the date and time follow the owner's sentence.
- "Today" needs the premiere date to be today in every time zone of the saved country, from a table generated from the public tz database. Otherwise, or without a country, the date is given.
- At most three services are named, then "and 2 more". A channel add-on is marked "add-on", whatever type MotN gives it, so it can't pass for a subscription to the service itself. Nothing says that the user's subscription includes the show.
- Without a year unless the date is more than 11 months away.

### 5.3 Additions to #26
- `previousCheckAt` in MotN events (§7.1).
- Keep the broadcaster's time zone, which TVMaze supplies. Without one, the time is left out, and then also "in two hours!": the alert gives the date only. That happens with worldwide streaming services, which TVMaze lists without a country.
- Keep each service's display name from MotN's weekly services list. An unknown name becomes "a new service".

None of them causes an event or an extra request.

## 6. Readiness push (stage 4b)
Phase 2 sets `readiness_push_due_at` when the server stops monitoring something. The sender, after alerts, sends one background push per installation and clears the mark it read. A mark set meanwhile stays.
- At most one every 6 hours per installation. A mark older than 72 hours is dropped, because readiness is never valid for longer.
- It goes to any installation with an enabled token that is `active` or `provisional`, **even if its provisional time has run out or push is off**, since those are the reasons for it. `dispatch_enabled` stops it.
- **It must not push out a visible alert.** Apple stores one notification per app for an offline phone, so a stored background push could replace a waiting alert. It is therefore sent with `apns-expiration: 0`, which means one delivery attempt and no storage [A]. An offline phone misses it and checks readiness at its next start. To be tested in #29.
- Priority 5, type `background`. Confirmed failures, a bad token included, are retried twice; ambiguous ones aren't. Tries are counted for the mark they belong to, so a mark set during a request survives its refusal and has all its own tries. After an outage a probe goes first. In trial mode, or after a configuration fault, one is sent per run until Apple accepts one, and a group of bad tokens only ends the run's readiness part.
- **Limit:** best effort only. The 72-hour readiness limit is the real protection. Until #28 adds the background mode, the app ignores it.

## 7. Operations
- **Alerts:** configuration fault (critical); Apple unreachable for 15 minutes (warning), 2 hours (critical); a premiere alert waiting over 10 minutes or another over 30; too many bad tokens; rejected as our defect; daily limit reached; push Worker silent for 6 minutes while push is on. One person's expired token is never an alert.
- **Trial mode** and a configuration fault are visible in the report with their start time.
- **Report:** `push-report.sh` gives daily counts by kind and state, with the reasons and waiting times. It uses the words "accepted by Apple".
- **Logs:** counts and reason codes only. Never a token, installation ID, show name or payload.
- **Retention:** finished deliveries 90 days, then counted in `delivery_summaries` by day, kind and state, which also fits reminders, since they have no event; attempts 30 days; history until its association goes, or 60 days after the premiere. Both the date last told and the stored one must be 60 days past, so a postponed season is still known to have had its reminder.

### 7.1 After a restore [P D27-5]
The database goes back in time, and providers then report the lost period again as new events.
- The runbook sets `push_restored_at` when service resumes, and only if something was really restored (`runbook_bookmark` is set), not when a runbook is aborted.
- **News is pushed only if the provider's data for the show had been accepted once since then, before the check that found the change.** For TVMaze news that time is `newsSince`. For MotN it isn't: a season first found in March carries its January premiere as `newsSince`. So MotN events get `previousCheckAt`, the last accepted reply before this one.
- **Without an earlier reply,** `newsSince` is used, which is then the season's premiere. So a show whose very first lookup happened in the lost period, and is repeated now, doesn't alert about seasons that premiered before the restore. There is no exception that could bring back old news. The cost is that a first lookup that had really been waiting is silent for such a season.
- This limit applies only to events compared with a real restore. Without one, `push_restored_at` is empty and changes nothing.
- `season_airing` is pushed only if the season started after the restore. Deliveries waiting in the restored copy follow the same rules, and a reminder whose time was earlier is dropped.
- What isn't pushed shows in the app through the comparison with current state.
- **Exception:** a premiere alert is sent if the premiere is still ahead. It may be a repeat, and the collapse ID replaces a copy still on screen.
- **Cost:** news from the lost period that hadn't been pushed yet stays in the app only. The alternative repeats up to the whole lost period to everyone.
- `push_enabled` can't be switched on by an uncertain replay. Journaled token disabling survives.

## 8. Reconcile (stage 4c)

The request, limits and cursors are those of spec §7.1. This section fills its gaps.

### 8.1 Per show, cursors and pages

| Status | When | Contents |
|---|---|---|
| `ok` | Saved, active and eligible by the stored projection, which lags by about a minute at most | Events after both cursors; state if needed |
| `inactive` | Paused, or outside the plan | Nothing. Cursors stay, so the catch-up comes on return |
| `not_monitored` | Not saved by this installation | Nothing, whether or not the show exists |
| `pending` | Synced a moment ago, and the projection hasn't decided yet | Nothing; ask again in a minute |
| `deferred` | The response is full | Nothing; ask again with the same cursors |

**Two independent streams per show,** seasons (`after`) and availability (`availabilityAfter`), each in rising `seq`. For each stream:
- **No cursor** (`null`, or after a `cursorReset`): current state and the highest seq as the next cursor, and **no events** **[refines spec §7.1]**. Otherwise every restore would bring back news the user acknowledged months ago, since events are known by `(epoch, seq)`. The app finds what is new by comparing the state with its own. **Limit:** a change that was later undone or replaced, such as a date that moved twice, is no longer visible that way.
- With a cursor, it starts after the largest of the cursor, `baseline_seq` and, for availability, `country_baseline_seq`. So an old cursor from before the show was added can't bring older news.
- It returns at most 100 events. **If more remain,** `more: true`, and the next cursor is the seq of the *last event returned*. **If none remain,** the next cursor is `upTo`, or without it the highest seq in the database at that read. Seqs are assigned in commit order by one writer, so no lower one can appear later in the same epoch.
- A cursor above that highest seq is impossible in the same epoch. It is answered like a wrong epoch, with `cursorReset`.
- The server stores no position. The same request gives the same or a longer answer, so repeating an interrupted one is always safe.

**Progress**
- Shows are handled in the order sent. A response stops *before* the first show whose part no longer fits within 500 events, 50 states and 1 MB, and the rest are `deferred`. The app asks for those next.
- **A response is never larger than 1 MB.** One show's part is limited to 768 KB: a page of events ends early at 256 KB, always with at least one event, and state is limited to 512 KB. Larger state, far beyond any show seen so far, keeps the newest seasons that fit, season data first and offers in the room it leaves. The list that was shortened says `truncated: true`. An event is always recorded in full; if one is larger than 64 KB, reconcile sends it without its long lists, `truncated: true`, and adds the current state.
- So the first show always fits, and every request moves at least one show forward.
- **New events can't keep a reconcile going, nor starve later shows [R2-4].** The first response gives `upTo`, the highest seq at that moment, and the app sends it with the following requests. Streams end there; anything newer waits for the next reconcile. A show with `more` goes to the back of the app's list, `deferred` ones to the front.
- With `more`, state normally comes only with the first page (§8.7 has the exceptions). It may be newer than the events still to come, so events never overwrite it (§8.5).

**Retention gaps:** events are kept indefinitely today. Should that ever change, `events_floor` tells the server what was removed. A cursor below it gives `gap: true`, current state and the remaining events, so the app can say that older changes may be missing.

### 8.2 Events
Each has `seq`, `stream`, `kind`, `season`, `country`, `detectedAt`, `newsSince`, `alert` and the documented fields of its kind, never the raw stored payload. All kinds are returned, `alert` or not. **The app must skip kinds it doesn't know and still advance its cursor.** Whether a push was submitted isn't included: it would say nothing about whether anyone saw it.

### 8.3 Current state
Sent when `wantState`, a missing cursor, `needs_fresh_state`, an old epoch, a gap, a cursor below the baseline, a different `stateVersion` or an event sent without its lists calls for it: name, status, seasons with dates and times, and for the installation's country each season's offers, with the unconfirmed ones marked.
- Seasons and availability each have `validatedAt` and `fresh`.
- **Fresh** for seasons: validated in the last 48 hours and since monitoring resumed. If not: `fresh: false, refreshPending: true`, and the show's check is brought forward with `requestWork`, unless it was tried in the last 30 minutes. With TVMaze switched off: `refreshPending: false`.
- Availability is `known`, `unknown` or `off`, never "unavailable" merely because we don't know. Being behind on it doesn't hold back the seasons, and it brings no extra MotN call beyond #26's rules.

### 8.4 Clearing `needs_fresh_state` **[refines spec §7.1]**
The spec clears the flag when fresh state has been delivered, but a server can't see whether its response arrived. So the app proves it.
- **Only fresh season state carries a `stateAck`.** State marked `fresh: false`, or whose season list was shortened, has none, so it can never clear anything.
- It contains the epoch, the association's `monitoring_id`, and the revision and validation time of the season data that was sent.
- The app returns it in its next request, after saving the state.
- The server clears the flag in one guarded statement, only if the epoch is current, the `monitoring_id` is the association's present one, the validation time is at or after `monitored_since`, and neither value is ahead of what is stored.
- **Newer data doesn't invalidate it:** anything that changed since has its own event after the cursor or another `stateVersion`.
- While monitoring is off, `monitored_since` is empty and no answer is accepted; when it returns, or the show is removed and added, the `monitoring_id` is new. So an old answer does nothing. Until a valid one arrives the state is simply sent again.
- It needs no signature: an app that makes one up affects only its own catch-up.

### 8.5 Contract for the app (#28)
1. Discard a response whose `watchlistRevision` or `country` isn't the current one.
2. Save events and state in one step, **then** advance cursors. Events are identified by `(epoch, seq)`, so repeats do nothing.
3. Never let an older event replace newer state.
4. `cursorReset` on a show: drop its cursors and take the state. On the whole response (another epoch): drop the cursors of **all** shows. Differences become markers, never alerts.
5. Saving isn't acknowledging. Only the user acknowledges.
6. A reconcile never schedules a local notification.
7. A country change starts new availability cursors. Extra options are compared only where both sides are `known`.
8. **Local alerts stay on for a show unless all of this holds:** `serverPushEnabled` is true, the show is `active`, the revision matches, readiness hasn't expired, notifications are allowed, **and the token fingerprint in `/current` is that of the phone's present token.** If the token is missing, disabled, different or being renewed, local alerts continue.
9. Send the token at every start and whenever the system gives a new one.
10. Ask for `deferred` shows and `more` pages until none remain, always from saved cursors. Ask about `pending` shows again after about a minute.
11. Save `stateVersion` with the state and send it with every request for the show, also for its next pages.
12. `validatedAt` and `fresh` describe the moment of the answer. When freshness changes, `stateVersion` changes too, so the next reconcile brings the state again and "checking for updates" ends.
13. Drop all cursors and state versions after registering as a new installation.
14. **What a `truncated` list leaves out is unknown, not removed.** The same goes for offers when availability is `off` or `unknown`: the app must not conclude that known offers have disappeared.
15. Run one reconcile at a time, or protect against answers that arrive out of order. When the epoch changes, also drop the saved `upTo` and ignore answers to older requests.

### 8.6 Consistency and privacy
One read batch supplies revision, country, associations, events and state, so a response can't mix two Watchlists. The epoch comes from the journal. Only shows associated with the authenticated installation return anything. Reconcile works with push off and doesn't change any delivery.

### 8.7 As built (stage 4c)
Choices the sections above left open:
- **Page order.** A show's page holds both streams in order of `seq`. Each stream has its own 100-event limit and cursor; the 256 KB limit is shared. `more` means that either stream has another page.
- **A wrong epoch is also reported for the whole response** (`cursorReset: true` beside `epoch`), because shows that are `deferred`, or that the app asks about in a later request, need their old cursors dropped too. An impossible cursor resets only its show, in both streams.
- **If the main database's `epoch_mirror` differs from the journal's epoch,** the answer is 503. That can only be a restore that the runbook hasn't finished.
- **`upTo` never moves a cursor back,** and with a wrong epoch it is ignored. A show without a cursor gets the present state and the present highest seq, even if that is above `upTo`.
- **`stateVersion` comes with every state, and the app returns it in later requests.** If the server's is different, the state is sent again. Some changes have no event: a provider's first answer about a show, a provider being turned on or off, corrected matches or renames, and data becoming fresh or old. Without this, a newly saved show could stay without dates in the app until its next real change. A version that stays the same costs nothing, so a show MotN doesn't know isn't repeated at every launch.
- **A cursor older than the baseline** (show removed and added, new registration, country changed there and back) still brings no older events, but it does bring the state, once.
- **`pending`** keeps the app from taking a show it has just synced for one outside the plan.
- **State is repeated on later pages** of a show with `needs_fresh_state` until its `stateAck` arrives. The app sends it with the next page.
- **Seasons and offers are two lists in the state,** because TVMaze and MotN have separate times and freshness. Offers missing from the latest replies have `lastSeenAt`; those that nobody can confirm also have `unconfirmed: true`. Availability is `known` when at least one season lists offers in the country; a season that isn't listed is unknown. It is fresh for 14 days, two rounds of #26's weekly checks.
- **With MotN off,** availability is `off` and no last-known offers are sent.
- **No installation country yet:** no availability stream, `nextAvailabilityAfter: null`.
- **`stateAck` is one string,** `epoch.monitoring_id.revision.validatedAt`. The app treats it as opaque. One that can't be read is ignored, not refused.
- **A check is brought forward whether or not the answer has state.** Otherwise an app that got the stale state while the last check was too recent, and saved its version, would never cause another.
- **That happens** only for a show that already has TVMaze data. A new show's first check is already due under admission's own backoff.
- **Not sent:** show name and broadcaster per event (the name is in the state), and `previousCheckAt`, which only the server needs for its alerts.
- **Bounded reads:** index `events_stream (show_id, country, seq)` in migration 0009 replaces `events_show`, so a page reads only its own stream's events, however long the history.
- One malformed field refuses the whole request with 400, as does a repeated show.

## 9. Schema and configuration
Migration `0009`, schema 5. Renaming states breaks older code, so `breaking_schema_version` becomes 2 and older builds stop until all three Workers are deployed.
- `deliveries` and `delivery_attempts` recreated (no row exists): `alert_key`, `event_seq` (null for reminders), show, season, kind, state, reason, due and expiry times, current attempt, counts of tries and of ambiguous ones, `tracking_id`, token version. Unique on `(installation_id, alert_key)`; indexes for due, in-flight and finished rows.
- `delivery_summaries` by day, kind and state.
- `season_push_history`, added to the deletion list (P2-46).
- `watchlist_associations.monitoring_id`: random, new whenever monitoring turns on. Two times can be equal; this can't. `tracking_id`: random, new whenever a show is saved, kept through a pause, and copied to each delivery (§3.2a).
- `apns_tokens`: `registration_id`, new on every successful registration; `failing_registration_id` and `retry_at` (§3.6).
- `push_state`: the encrypted provider token, last acceptance, the last 200 answers as good or bad, the streak, and when disabling was stopped. `provider_state` gets a row `apns`.
- `installations.readiness_pushed_at`; `motn_services.name`.
- Configuration, all journaled: `token_disabling_enabled` (on), `reminder_enabled`, `reminder_lead_days` 7, `reminder_gap_days` 21, `push_daily_limit` 20. `push_enabled_since` is set only by the switch and `push_restored_at` only by the runbook; neither can be set by hand.
- Secrets, push Worker only: `APNS_KEY_ID`, `APNS_PRIVATE_KEY`. No new dependency.
- Existing code that changes: `apns-token.ts` (`registration_id`), the restore runbook, `retention.ts`, `watchlist.ts` (suppressing on a country change), `catalog.ts`, `current.ts`, `index.ts`, `outbox.ts` (repeat dispatch), and the eligibility part of `projection.ts`, shared with the sender.

## 10. Behavior matrix
Automated tests with a fake APNs unless marked H (hosted, needs approval) or D (device, #29).

**Fan-out**

| # | Scenario | Expected |
|---|---|---|
| P4-1 | Event with followers on different plans, states and countries | Deliveries only for those in §2.2 |
| P4-2 | Show added after the change but before detection (P3-4) | No push; in reconcile |
| P4-3 | Country changed after / before `newsSince` (P3-101) | No push / push |
| P4-4 | Null `monitored_since` (P3-102) | No push |
| P4-5 | 2,500 followers; crash between pages while people join, leave and pause; message delivered twice; execution claim lost | Everyone who qualified throughout has exactly one; nobody who joined later |
| P4-6 | Three seasons with one `groupKey` (P3-106) | One push naming all three. With an old season that has no `alert` in the group, it isn't named |
| P4-7 | Event without `alert` | No delivery; in reconcile |
| P4-8 | Push switched on after a week of events; outbox held meanwhile. Push on, off, event, on again, with stale switch caches. "On" repeated | None of them pushed; current news unaffected by the repeat |
| P4-9 | Dead fan-out row replayed after 2 and after 31 days | Sent if still true; nothing |
| P4-10 | Rollout 0, 10, 50, 100% | Stable, growing sets; `serverPushEnabled` matches |

**Checks before sending**

| # | Scenario | Expected |
|---|---|---|
| P4-11 | After fan-out: show removed, paused, paused and resumed, plan lapsed, displaced, suspended, deleted, provisional time over | Not sent |
| P4-12 | Stored plan says Plus, fresh plan says Free, show is fourth | Not sent |
| P4-13 | Token replaced before sending; during the request | New token used; the old version's failure doesn't touch the new one |
| P4-14 | Permission withdrawn (row deleted) | `no_token` |
| P4-15 | Country changed while waiting for a retry | Availability suppressed, season news sent |
| P4-16 | Date A → B → A while waiting; A told, withdrawn and told, A again; A told, B ambiguous, A again | One alert at most; A is sent again; A is sent again |
| P4-17 | Announced, then dated, before sending | Date alert only |
| P4-18 | Offer gone before sending; one of two gone | Not sent; only the other named |
| P4-19 | Premiere time moved later by 3 hours / earlier by 1 hour while waiting | Waits, and expires at the new premiere / sent with true wording |
| P4-20 | 25 shows with news in a day, one a premiere; some with retries or ambiguous tries | 20 others at most, the premiere always; each delivery counted once; operator warned |

**Sending**

| # | Scenario | Expected |
|---|---|---|
| P4-21 | 200 | Accepted; never sent again by a retry, sweep, replay or second run |
| P4-22 | Timeout, then 200 / timeout twice | Accepted / ambiguous after exactly two submissions |
| P4-23 | Worker dies before the request, after it, and before recording | Each counts as ambiguous; one more try; the recovery writes the same history and reminder marks as an ordinary ambiguous answer |
| P4-24 | Timeout, 503, 200 | Accepted after three submissions |
| P4-25 | 502 page without `apns-id`; 200 with a different one | Ambiguous |
| P4-26 | 503 until the end; with `Retry-After` | §3.5 schedule; expiry wins |
| P4-27 | 410 for the current version; the same token registered again before the answer, between answer and write, or after Apple's time but before sending; then a restore and replay | Disabled; never the renewed version; replay doesn't touch a different version |
| P4-28 | `BadDeviceToken` from the first push ever, for everyone | Trial mode; no token disabled; alerts kept until they expire |
| P4-29 | One `BadDeviceToken` on a healthy backend | That version disabled |
| P4-30 | Wrong key, wrong environment, wrong topic | All sending stops, critical alert, nothing lost; resumes after the fix |
| P4-31 | 30-minute outage of Apple with 50 alerts waiting | At most one group of six used a try; all sent afterwards if still valid |
| P4-32 | Two runs overlap; the first stalls after claiming and wakes later; its 200 arrives late | One sends; the late one gives up; the late 200 counts |
| P4-90 | The retry succeeded or is waiting or running; then the first attempt's 200, 410, 503 or timeout arrives | §3.2a: an acceptance stays; no error changes state, counters, retry time or history; a 410 may disable only its own registration, and not if a later request to it was accepted |
| P4-91 | Show removed, or removed and saved again, before a late, ordinary or recovered result | No history |
| P4-92 | A run that started before a restore reports after it | Nothing written |
| P4-93 | Token disabling refused, Worker dies before the journal is updated; then the resolver, or a restore | Never disables a newer registration |
| P4-33 | Token renewal at 45 minutes, a new isolate each minute; renewal right after a restore | One token per 45 minutes; a refusal only pauses. Changed key, damaged or foreign stored token: replaced |
| P4-34 | Maintenance, `push_enabled` off, `dispatch_enabled` off during a run | Stops before the next group; §2.3 |
| P4-35 | 1,000 recipients, plus a premiere alert arriving in the middle | The premiere goes next; done within 5 minutes (H) |
| P4-36 | Database write fails after a 200; the batch had committed although it reported an error | Ambiguous, at most one duplicate, history as for any ambiguous try; accepted, no second send |
| P4-37 | Restore five days back, providers report it all again; premiere still ahead | No old news pushed; the premiere alert may repeat; all in reconcile |

**Premiere, airing, reminder**

| # | Scenario | Expected |
|---|---|---|
| P4-38 | `season_airing` against every state in §3.4, and under `earlierDates` | As in Phase 3 §3.6 |
| P4-39 | 151, 150, 120, 90, 89 and 0 minutes left | Waits; right wording for the next four; expired |
| P4-40 | Date only, at noon UTC, for US, NZ, RU and no country | "Today" for the US; the date for the others |
| P4-41 | Announced 60, 29, 27 days before the premiere | Reminder; reminder; none |
| P4-42 | Date changed 10 days before the reminder | No reminder |
| P4-43 | Date moved by a year after the reminder went out | Date alert, no second reminder |
| P4-44 | Date changed while push was off; events handled in the wrong order; new date's alert rejected | Reminder by the stored date, or none |
| P4-45 | Data stale on reminder day, recovers after 2 / 5 days | Sent / not sent |
| P4-46 | First alert 200 days ago, deliveries purged | Reminder still works |
| P4-47 | Removed and added again; archive restore | No reminder from old history |
| P4-48 | No saved date alert (never pushed, rejected) | No reminder |

**Readiness push**

| # | Scenario | Expected |
|---|---|---|
| P4-49 | Ten shows stop at once; again an hour later | One push; the second after 6 hours |
| P4-50 | Push switched off; provisional time over | Sent |

**Reconcile**

| # | Scenario | Expected |
|---|---|---|
| P4-51 | First request, nothing known | State, no old events |
| P4-52 | 250 events for one show; 700 over many; 1,000 shows | Pages without gaps or repeats |
| P4-53 | Response lost, same request again | Same answer |
| P4-54 | Lost response with `needs_fresh_state` | Flag stays until `stateAck` comes back |
| P4-55 | Before the `stateAck`: paused again, removed and added again, restore, newer data; an ack for stale or invented state | Flag stays; only newer data still clears it |
| P4-56 | Paused for a month with changes, then resumed | `inactive` with no events; then retained events and state |
| P4-57 | Show nobody monitored meanwhile | `refreshPending`; the later change arrives as a marker, not a push |
| P4-58 | Another installation's show; an unknown show | Same answer for both |
| P4-59 | Watchlist or country changes between pages | Response shows it; old country's cursor ignored |
| P4-60 | Epoch changed by a restore; cursor ahead of the server; cursor below `events_floor` | `cursorReset`, state; the same; `gap` |
| P4-61 | Push off, rejected, expired, suppressed, never submitted | Events returned all the same |
| P4-62 | TVMaze off or stale; MotN off, unmatched or unconfirmed | Said so; never "unavailable" |
| P4-63 | 200 shows with very large MotN data | Within 300 ms CPU and 1 MB (H for CPU) |
| P4-64 | Show removed and added again | Only events after it was added again |

**Privacy and upkeep**

| # | Scenario | Expected |
|---|---|---|
| P4-65 | Installation deleted during a send | No row left; the outcome is dropped |
| P4-66 | Logs and alerts of every path above | No token, ID, name or payload |
| P4-67 | Purge at 30 and 90 days with waiting and recent rows | Only finished old rows go |
| P4-68 | Old build on the new schema | Stops with an alert |
| P4-69 | Very long show name, emoji, right-to-left text | Under 4,096 bytes, valid text |

**Rows added after the reviews of Draft 1**

| # | Scenario | Expected |
|---|---|---|
| P4-70 | Between decision and claim: refund, displacement, pause and resume, country change, date change, offer removed, push switched off | Claim fails; decided again; nothing outdated sent |
| P4-71 | Plan's end time passes between decision and claim | Not sent |
| P4-72 | Reminder created, then the date moves, returns or is withdrawn before it is sent, with and without an ambiguous try | New reminder at the right time; the same; none. After an ambiguous try, no second one |
| P4-85 | Register, restore point, register the same token again, withdraw permission or move the token, restore, replay | The token doesn't come back |
| P4-86 | Season found by MotN months after a restore; first lookup ever after a restore, season premiered before / after it; runbook aborted without a restore | Pushed; not pushed / pushed; nothing held back, `push_restored_at` unchanged |
| P4-87 | Acknowledged history, then a restore | State only; no old events or markers |
| P4-88 | Five testers, wrong host, host corrected | Sending resumes by itself |
| P4-89 | Reminder ends as `no_token`, then the date moves a month | New reminder |
| P4-73 | Three dead tokens, nothing accepted for a day, then a healthy installation | No stop after a full day; the trial ends at the first acceptance; dead tokens disabled |
| P4-74 | 30 junk tokens beside accepted ones, mixed and consecutively | The first few disabled, then disabling stops with an alert; working installations are still served; starts again only by the owner |
| P4-75 | Wrong host with a key that works in both environments | Trial mode, alert, no token disabled |
| P4-76 | Busy run reaches its database budget | Stops early; every outcome recorded |
| P4-77 | Service renamed while an alert waits; season match corrected while it waits | Sent with the new name; suppressed and counted |
| P4-78 | `ExpiredProviderToken` with an old, and with a new provider token | Renewed, every check repeated, then sent; configuration fault |
| P4-79 | Random `more`, `deferred`, lost responses and new events during paging, with 1,000 shows | Every event exactly once in the app's store; always ends |
| P4-80 | Oversized state or events for the first show | At most 1 MB, `truncated`; the list still moves on |
| P4-94 | New events arrive during every page | Reconcile ends at `upTo`; later shows are reached |
| P4-96 | Trial mode, or disabling stopped: a registration fails, then a push to it is accepted, or the app registers again | `/current` says false while the token stays enabled; then true |
| P4-97 | Owner starts disabling again, then one bad token | Disabled, no new stop |
| P4-98 | Disabling stopped, then a restore to before the stop; an uncertain "on" | Still stopped |
| P4-99 | Reminder: timeout, then 200 | Accepted, two submissions |
| P4-95 | Reminder waiting for a retry: switched off, newer date alert, round or date changed, expired | Not sent |
| P4-81 | `/current` with no token, a disabled one, or outside the rollout | `serverPushEnabled` false |
| P4-82 | Readiness push | Sent with `apns-expiration: 0` |
| P4-83 | A build from 4a on, on a schema it doesn't know | Its consumer doesn't finish fan-out rows. The build merged today has no such check, so nothing may be deployed from it with push on |
| P4-84 | Offline phone with a waiting alert gets a readiness push (D) | Alert still arrives |

## 11. Interactions with later phases
- **#28:** the app core merged in #25 doesn't send an unchanged token again when the server reports it as `disabled` (`BackendClient.syncPushToken`), so it must be changed for §8.5 point 9; push entitlement and `remote-notification` background mode; §8.5; showing server alerts in the foreground; the review prompt counts every notification that has a `showID`, so decide whether server pushes should; local alerts stay until a show is ready, so both may alert during the handover (accepted).
- **#29:** production APNs; locked and offline phones; the real effect of collapse IDs; the readiness push on a device; the shadow run, which can count deliveries the sender would have made.

## 12. Checks that need approval or hardware
- **V-1 (hosted, sandbox):** sending speed, database calls and time per group, provider token over an hour and across isolates, CPU. Uses throwaway resources and the POC app on the test phone.
  **Result (Jan 1, 2027):** passed with nothing inconclusive. Catch-ups used at most 29 ms of CPU, sending runs at most 368 ms and 392 queries, and the provider token was renewed once, after 45 minutes.
- **V-2 (same run):** the probe's answer with a right key, a wrong key and a wrong topic. If Apple doesn't check them first, the probe proves only the network, and one real alert is used to confirm a configuration fix (already the rule until then). Also the wrong host with each kind of key.
  **Result (Jan 1, 2027):** a wrong key gets 403 `InvalidProviderToken` and the wrong host 403 `BadEnvironmentKeyInToken`, but a wrong topic gets the same 400 `BadDeviceToken` as a right one. So a probe proves the key and its environment, never the topic, and the single real delivery of §3.7 stays.
- **V-3 (owner):** which kind of APNs key exists now. New ones are separate for sandbox and production. **Answer:** a topic-specific Sandbox key. Beta and production need a Production key before rollout.

4a can be written and tested without these. None is a reason to keep push on.

## 13. Known limits
- After a restore the app sees only differences in current state, not changes in between that have since been undone.
- A phone that is offline gets at most one of several waiting alerts. Reconcile shows the rest.
- An alert can reach a phone late or after its expiry.
- At most one duplicate per ambiguous alert. After a restore, a premiere alert may repeat, and unsent news of the lost period stays in the app.
- An availability alert that waits while its season match is corrected is dropped.
- An installation whose token is disabled learns that local alerts should resume only when the app next runs, at the latest when readiness expires and the system runs it.
- A change made between adding a show and its first check is a marker, not a push.
- Dates are written the American way until the app has other languages.

## 14. Reviews of Draft 1 (December 31)

**ChatGPT: revisions requested.** All accepted.

| # | Finding | Answer |
|---|---|---|
| G1 High | Changes just before submission | The claim compares everything the decision used; only one read is left before the request (§3.2) |
| G2 High | Token disabling race, and replay | Every registration gets its own ID, which the guarded operation itself requires; replay keeps matching the version (§3.6) |
| G3 High | Date changes after a reminder was created | Rounds; claim bound to the show's data (§4) |
| G4 High | Fresh-state acknowledgment too weak | `stateAck` bound to epoch, monitoring ID and data version; never issued for stale state (§8.4) |
| G5 High | Pagination rules | §8.1 |
| G6 High | No token, yet local alerts off | `serverPushEnabled` needs an enabled token; contract point 8 (§2.3, §8.5) |
| G7 | Response classification | Ordered table; reason only for errors; ID must match; `ExpiredProviderToken` first (§3.5) |
| G8 | Meaning of the daily limit | §3.4 |
| G9 | Probe isn't proof, and must be bounded | §3.7 |
| G10 | Provider token encryption and rotation | §3.8 |
| G11 | Fan-out pages | §2.2 |
| G12 | Background push may displace an alert | Sent without storage (§6); #29 tests it |

**Fresh Claude: targeted revision.** All accepted, two with a correction.

| # | Finding | Answer |
|---|---|---|
| C1 High | A date that returns after a withdrawal is silenced | History of the last message, with certainty (§4) |
| C2 High | Off, event, on: old news sent | Switch and time checked in the fan-out statement and the claim (§2.2, §3.2) |
| C3 High | A few bad tokens stop everyone | Trial mode (§3.6) |
| C4 High | Database query limit | One read batch per group and a budget (§2.1, §3.2). **Corrected:** the current limit is 10,000, not the 1,000 recorded in Phase 1 |
| C5 | Corrected season match or renamed service | Renames followed; corrections accepted as a limit (§3.3, §13) |
| C6 | Group may name an old season | §2.2 |
| C7 | Restore causes a burst | §7.1, D27-5 |
| C8 | Reminder from the wrong date | Always from stored data (§4) |
| C9 | Stalled run | Lease, age check, outcomes by attempt (§3.2). **Limit stated:** a stall in the last instant can't be excluded |
| C10 | Waiting premiere alert expires at the old time | §3.3 |
| C11 | Reminders would corrupt the summaries | Summaries by day and kind (§7) |
| C12 | Old consumers don't check the schema | §2.2 |
| C13 | 410 exception outside the transaction | As G2 |
| C14 | `stateAsOf` undefined | As G4 |
| C15 | Group's collapse ID hides news | Own ID (§3.9) |

**Re-check of Draft 2 by the same Claude reviewer.** All findings resolved or stated as limits except C3, partly. It found these defects in my changes; all are fixed above, and the fixes haven't been checked again.

| # | Finding | Answer |
|---|---|---|
| N1 High | New token versions would let removed tokens return after a restore | Separate `registration_id` (§3.6) |
| N2 Medium | The restore rule could silence real availability news months later; also set by an aborted runbook | `previousCheckAt`; only after a real restore (§7.1) |
| N3 Medium | A cursor reset would return all old events | No events without a cursor (§8.1) |
| N4 Medium | Trial mode could run out of installations; contradicted P4-74 | Hourly repeat, fresh start after a change, no stop with a recent acceptance (§3.6) |
| N5 Low | A reminder that ended unsent blocked later ones | Round rises every time (§4) |
| N6 Low | Merged app code doesn't renew a disabled token | Listed for #28 (§11) |

**ChatGPT's review of Draft 2: 4a may begin once R2-1 and R2-2 are settled.** All accepted.

| # | Finding | Answer |
|---|---|---|
| R2-1 High | Keep the safeguard against mass token disabling | Restored, separate from sending (§3.6) |
| R2-2 High | Late answers and interrupted runs | §3.2a, and the registration in the journaled effect (§3.6) |
| R2-3 Medium | Alerts without an earlier MotN reply after a restore | The exception is gone (§7.1) |
| R2-4 Medium | Response limit, starvation, lost intermediate changes | §8.1, §13 |
| R2-5 Medium | Final reminder checks | In the claim (§3.2) |

**Re-check of Draft 3 by the Claude reviewer:** N1 to N6 and §3.2a confirmed. Five points, all fixed in this text.

| # | Finding | Answer |
|---|---|---|
| T1 High | While disabling is stopped, a failing phone would get neither server nor local alerts | Marked as not working; `serverPushEnabled` false (§3.6) |
| T2 Medium | Repeated failures of a few dead tokens trip the safeguard | Each registration counts once; a restart clears the window (§3.6) |
| T3 Medium | No mechanism for the stop, and a restore undid it | Journaled switch `token_disabling_enabled` (§3.6) |
| T4 Medium | A reminder could never get its extra try | §3.2, §4 |
| T5 Low | The 1 MB rule contradicted itself | §8.1 |

**Review of the 4a code by a fresh Claude reviewer (December 31).** No way found to get an alert someone isn't entitled to, or a duplicate beyond the accepted extra try. Twelve points, all changed in the code:

| # | Finding | Answer |
|---|---|---|
| K1 Medium-High | Cloudflare's traces record request URLs, and APNs URLs contain device tokens | Traces are off for the push Worker; on ChatGPT's advice now in all three |
| K2 Medium-High | Trial mode was only checked when a run started | Checked after every group with a refused token |
| K3 Medium | Alerts stayed blocked for an hour after the cause was fixed | The wait belongs to the registration, not to the alert |
| K4 Medium | Queue messages dropped on an unknown schema came back after three hours | They are retried every 5 minutes; on its last try a message is left to the sweeper, not declared dead |
| K5 Medium | Rows written by an old build during the deployment never got their new IDs | The projection completes them |
| K6 Low | The second request after a provider token renewal skipped the last look | Maintenance and the 5 seconds are checked again |
| K7 Low | Two operator alerts stayed open | Resolved when the cause is gone |
| K8 Low | One unreadable alert would stop all sending | Put aside for an hour, with an operator alert |
| K9 Low | `dispatch_enabled` off didn't end a run at once | It does |
| K10 Low | One phone with very many alerts slowed the others | Groups are filled from other phones |
| K11 Low | A very long `Retry-After` could hold back the "premiered" alert | At most a day, and never beyond the expiry |
| K12 Low | Switches accepted words such as "on" | Only 0 and 1 |

**Re-check of those fixes:** all twelve confirmed, with new points, fixed except the last:

| # | Finding | Answer |
|---|---|---|
| A High | After K3, six dead tokens could be all that was tried after a long fault, so sending stayed stopped | In careful mode registrations that haven't failed come first and failed ones take turns |
| B (test) | One test depended on random IDs | Fixed order, and a test for the other order |
| C Low | A long schema mismatch would have marked rows as dead | See K4 |
| D Low | A database failure during the token renewal lost answers already received | They are recorded first |
| E Low | A stored snapshot or event that isn't valid JSON stops a run | Accepted: only our code writes them, always as valid JSON, and the watchdog reports it |

**ChatGPT's code review of 4a (January 1):** revisions requested.

| # | Finding | Answer |
|---|---|---|
| CR-B1 High | The second request after a provider token renewal skipped the eligibility checks and reused the attempt row | No direct second request any more (§3.5) |
| CR-B2 High | A late answer could override a newer one about the same registration | The newest request decides (§3.6) |
| CR-B3 High | An outdated 410 marked the registration as failing | Checked first (§3.6) |
| CR-B4 Medium | Add-ons could read as ordinary subscriptions | §5.2 |
| CR-5 Medium | `newsSince` without an earlier MotN reply after a restore | Kept as §7.1 says, with a test. Then `newsSince` is never before the premiere, so a value after the restore is a season that premiered after it and can't be old news. Dropping it would silence first lookups for good, months after a restore |
| CR-6 Medium | "In two hours!" without a time | Date only (§5.2) |
| CR-7 Low | Only the title was shortened | Title or body, whichever is longer |
| Traces | Off in all three Workers | Done |
| Daily limit | Keep the premiere exception | Unchanged |

**Fresh Claude review of stage 4b (January 1, 2027): nothing High. All fixed and re-checked**

| # | Finding | Result |
|---|---|---|
| 4b-M1 | After a failed probe, readiness pushes still went out, used up their marks and lengthened the outage wait | A failed probe ends the run; a probe goes first also with push off |
| 4b-M2 | TVMaze drops a date for an hour around the due time, without an event: the reminder was lost | No date means wait |
| 4b-M3 | A premiere that moves close brought a reminder beside, or before, the new date's alert | The reminder waits for it, at creation, decision and claim |
| 4b-M4 | Each due row was recalculated on every page, every minute | The date is read once per season; at most 2,000 reminders per run. 30,000 followers: 0.18 s instead of 8.3 s (local) |
| 4b-L1 | Bad-token answers used up readiness marks | Same retries; see §6 |
| 4b-L2 | A reminder under way while push went off and on | Dropped |
| 4b-L3 | Changing the lead or gap doesn't recalculate waiting reminders | Accepted, in the README |
| Re-check | Old reminder already due when the date moves; no trial mode if nothing failed before push went off; a deleted delivery ended the round for good; order of seasons without a date; a date missing during fan-out | Fixed |

**ChatGPT's code review of stage 4b (January 1, 2027): revisions requested. All fixed**

| # | Finding | Result |
|---|---|---|
| 4B-G1 Medium | A waiting reminder could go ahead of a date alert not yet created | Decision and claim also look for unfinished fan-out of the season's date events |
| 4B-G2 Medium | A refused readiness push could overwrite a newer mark | Newer marks stay; tries belong to one mark; the wait before a retry has its own column |
| 4B-G3 Medium | Forty blocked seasons could keep others waiting | Only seasons where something can be done now are chosen |
| 4B-G4 Medium | History purged although the season was postponed, so a second reminder | The stored date counts too |
| 4B-G5 Low | Freshness checked only at creation | Checked again before sending |
| Observation | Midnight UTC can be after the premiere | The premiere's own time, if earlier |

### Fresh Claude review of stage 4c (Jan 1, 2027)
| Finding | Result |
|---|---|
| High: a new show's first data has no event, so an app that already had a cursor never got it; the same for the first offers and for corrections without an event | Fixed with `stateVersion` (§8.7); tested with first data, MotN turned on, first offers and a silent correction |
| Medium: a cursor older than the baseline was moved up without a word | Fixed: the state comes with it, once; contract rule 13 |
| Low: `inactive` right after a sync | Fixed: `pending` |
| Low: P4-56 and P4-79 tests too narrow | P4-56 now goes through sync and projection; P4-79 also has shows without cursors |
| Low: P4-63 measured with 12 shows | 200 shows with 150 KB of MotN data each: 13 ms without state and about 35 ms with it, locally (not kept as a test). Hosted CPU still to be measured |
| Re-check, low: freshness could change without the app hearing of it | Fixed: freshness is part of `stateVersion`; the two outdated sentences in §8.1 and §8.3 corrected |

### ChatGPT's code review 1 of stage 4c (Jan 1, 2027)
| Finding | Result |
|---|---|
| 4C-G1 Medium: very large availability data could crowd out season data that the app then confirmed | Season data comes first; no `stateAck` when the season list was shortened; each list has its own `truncated`; contract rule 14 |
| 4C-G2 Medium: a stale show's check was requested only when its state was in the answer | Decided apart from the state, with the same protections |
| 4C-G3 Low: the search for oversized events read the whole range | Only the page's events; a new index also keeps other countries' events out. Reads are the same for 300 and 30,000 events |
| For #28: serialize reconciles, drop `upTo` with the epoch | Contract rule 15 |
