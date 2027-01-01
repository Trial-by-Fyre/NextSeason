# NextSeason V2 monitoring: Phase 3 TV data providers design (Draft 4)

> **Repository note (December 31, 2026).** This is the full Phase 3 design for [#26](https://github.com/Trial-by-Fyre/NextSeason/issues/26), kept here so the project's history doesn't depend on an assistant's private notes. Below this note, the text is unchanged from the working document: it was written before and during implementation, so its status line, "No code", "next" steps and open items describe that time. "The spec" is the Phase 0 protocol, posted in [#23](https://github.com/Trial-by-Fyre/NextSeason/issues/23). Row numbers such as P3-49 refer to the behavior matrix in §7, continued in §13 and §14.
>
> **Where the final code differs.** The code in `Server/` and the records in #26 are authoritative. §13 and §14 describe more differences and gaps that were filled.
>
> | Design text | Final code or result |
> |---|---|
> | §4.6, §4.7: after a restore, the journal's count is enough to go on | MotN stays off until the owner confirms its usage with `motn-handover.sh restored` (§14). |
> | §4.6: a period's first call must confirm the reset date, or calls stop | If no reply comes at all, it may be tried five times, then once a day, with an alert. |
> | §4.3: only offers more than 24 hours early are held | Every offer is held until the premiere has started. |
> | §4.6: new shows get at most half a day's allowance | Also, routine lookups get at most 80% of it, so some stays free for releases. |
> | §5: one main migration, `0007` | `0007` (TVMaze) and `0008` (MotN), plus journal `0004`. |
> | §4.7: `quota-correct` is designed, not built | Built. |
> | §4.6, §4.7, §9 V-3: the next reset date is still to be seen | Seen after the reset on January 1, 00:00 UTC: the next one is February 1, 00:00 UTC. 30 days would have given January 31, so a calendar month from day 1, as built, fits. A fixed 31-day cycle would show the same two dates, but every reply's reset date is compared with ours, and a mismatch stops calls. |
> | §2.3: the 10,000 ms CPU limit is to be tuned on a hosted run | The run was done and the limit stays. Three 136 MB replies in one run took 4,780 ms. |
>
> Still open: that a reset key stops working at once (§9 V-5), which the first handover checks.
>
> Details: [design decisions](https://github.com/Trial-by-Fyre/NextSeason/issues/26#issuecomment-8245721623) and [hosted validation results](https://github.com/Trial-by-Fyre/NextSeason/issues/26#issuecomment-8268052707).

Issue #26 · Draft 4 · December 30, 2026 (Pacific) · Author: Claude Code (Opus 5.6)
Status: **revised after two ChatGPT reviews (F1 to F9, then R1 to R6) and a fresh Claude review (A1 to A4, B1, B2, S1 to S4; §11). No code.** Builds on the Phase 0 protocol (#23, "the spec"), [Phase 1](https://github.com/Trial-by-Fyre/NextSeason/blob/main/Documentation/V2/phase1-design.md) and [Phase 2](https://github.com/Trial-by-Fyre/NextSeason/blob/main/Documentation/V2/phase2-design.md). Changes to those are marked **[refines …]**.

**ChatGPT approved Draft 4 on December 30,** with the clarifications in §12: 3a ready, 3b approved with them, hosted validation and activation pending.

Evidence tags: **[A]** documented provider or platform rule; **[O]** observed in our own reports or code; **[P]** product decision; **[U]** unverified, with the check that settles it; **[R]** recommendation for reviewers to challenge.

## 0. Scope, risk, decisions

**Risk: High.** External data correctness, asynchronous recovery, a hard commercial quota.

**Builds:** the TVMaze and MotN clients; show validation; polling, reconciliation and recovery; classification into durable events; MotN mapping, offer normalization, absence confirmation and budget pacing; control reads and a detection log for #29; an owner script to correct the MotN count.

**Doesn't build:** pushes, recipients, premiere reminders or reconcile (#27); any screen, attribution or country picker (#28); longitudinal validation and rollout (#29); the MotN changes feed; new search sources (#22).

**Stages:** 3a TVMaze, then 3b MotN. Each works without the other and has its own switch (`tvmaze_enabled`, `motn_enabled`).

**Owner decisions**

| ID | Question | Recommendation | Status |
|---|---|---|---|
| D26-1 | Alert on renewals during a season, revivals and withdrawn dates? The app is silent on all three. | All three | **[P] All three alert (owner, Dec 30)** |
| D26-2 | Which seasons can trigger an availability alert? | Newest released season only | **[P] Newest released season only (owner, Dec 30)** |
| D26-3 | When does the premiere alert go out? | At the listed premiere time; noon UTC if none | **[P] Owner's own version (Dec 30):** about two hours before a known premiere time, "Season 5 premieres in two hours!"; if only the date is known, at noon UTC that day, "Season 5 premieres today!" |

D26-1 and D26-2 only set the `alert` flag on events that are recorded either way (§3.3). D26-3 is specified in §3.6.

**Already settled in #18:** 3-hour index polls; paced 24-hour reconciliation including ended shows; daily and weekly MotN cadence; 800 of 1,000 planned, 80 provisional; all access types qualify; first unambiguous sighting counts; removal needs two complete negatives at least 24 hours apart; no push on removal; baselines never alert.

### 0.1 Implementation baseline (checked December 30, 2026)
- Built on `main` at `767b944`. #24 merged as `18a15f0` (PR 30). #25 merged as `9abadbf` (server, PR 31) and `6911245` (iOS, PR 32), and closed with its [closing report](https://github.com/Trial-by-Fyre/NextSeason/issues/25#issuecomment-8242116346).
- **Nothing in #25 blocks #26.** Its remaining items belong to other issues: screens and cutover to #28; the older-iOS TestFlight check, a restore drill on the final code, real complimentary approvals and hosted measurements to #29.
- Nothing is live: every provider, push and registration switch defaults to off, and no lasting hosted resources exist.
- Still open and nearby: #6, an intermittent iOS test timeout, unrelated to this phase; #22, a possible search index, out of scope.
- **Authorization:** no commit, push, deployment, live MotN request or Issue change for #26 has been authorized yet. Live MotN requests happen only if the owner runs the V-1 script or approves them.

## 1. Facts this design depends on

| Fact | Tag |
|---|---|
| TVMaze allows at least 20 calls per 10 s per IP; 429 means pause. Output is cached for 60 minutes. | [A] [TVMaze API](https://www.tvmaze.com/api) |
| `/updates/shows?since=day\|week\|month` returns ID → last update time. No changed fields and no deletion marker. A TVMaze curator says an ID missing from the full index was deleted. | [A] same page; [thread 6950](https://www.tvmaze.com/threads/6950/planned-text-only-import-third-party-exceptions-and-deletion-tracking) |
| Index variants can disagree: one show's timestamp differed between the daily and full index. | [O] Dec 7 report |
| An episode with no listed time has an empty `airtime`, but `airstamp` is still filled in with 12:00 in the channel's time zone (UTC when it has none). So only `airtime` shows whether the time is known. | [O] live schedules, Dec 30: 38 of 230 first-episode entries had no time, and every one still had a stamp, 30 of them exactly 12:00 UTC |
| Outbound Workers requests don't have an IP address of their own unless one is bought, so TVMaze may count other Cloudflare customers' calls with ours. | [U] inferred; watch the 429 rate on the hosted run |
| MotN's show lookup takes a MotN, IMDb or TMDB ID and returns every country unless `country` is given. | [A] [MotN shows](https://docs.movieofthenight.com/resource/shows) |
| **MotN season and episode objects carry no number**, only a title and air years. Records in its changes feed do have numbers. | [A] [OpenAPI schema](https://github.com/movieofthenight/streaming-availability-api/blob/main/openapi.yaml) 4.1.0 |
| `availableSince` is the date MotN detected the offer, not a release date. | [A] same |
| A successful call costs 1 unit; a 404 left the count unchanged. The cost of 429s, 5xx errors and timeouts, and any burst limit, are unknown. | [O] V-1, one 404 only |
| Every reply, 404 included, carries `X-Quota-Granted`, `X-Quota-Used` and **`X-Quota-Reset`, an exact UTC time**. This account: 1,000, 38 used, reset `2027-01-01T00:00:00Z`. The dashboard shows the same moment as 4:00 PM Pacific on December 31. | [O] V-1; owner |
| Free is 1,000 requests a month, a hard stop. **Starter is now listed at $59 for 20,000**; our November report had $49 for 25,000. | [A] [pricing](https://www.movieofthenight.com/about/api/pricing), stored copy of Dec 30 |
| Isolate memory is 128 MB. Cron runs under an hour apart default to 30 s of CPU, but our public Worker sets `cpu_ms: 300`. | [A] [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |

**Reply size [O, V-1].** One lookup with every episode and country, uncompressed:

| Show | Seasons / countries | Size | CPU to scan* | Peak memory* |
|---|---|---|---|---|
| Stranger Things | 5 / 70 | 8.5 MB | 115 ms | 10 MB |
| Murdoch Mysteries | 20 / 15 | 10.3 MB | 74 ms | 12 MB |
| Ted Lasso | 4 / 53 | 12.2 MB | 103 ms | 17 MB |
| The Simpsons | 38 / 60 | **135.8 MB** | 513 ms | 24 MB |

\* A throwaway streaming scan in Node on a Mac, not in a Worker. Loading The Simpsons whole isn't possible in a 128 MB Worker, and about 90% of it is offers for episodes we don't use.

## 2. Shared polling machinery

### 2.1 Demand (F7)
A show has demand when an admitted, non-`invalid` show has an association with `effective_monitoring = 1` on an installation that is, at query time, `active`, or `provisional` with `provisional_expires_at > now` and `provisional_enabled` on. It is provisional-only when every such installation is provisional. One SQL fragment implements this and every query uses it.

- **Checked three times:** when work is chosen, after it is claimed, and **immediately before the request**. For MotN the last check is a condition inside the batch that marks the reservation dispatched, so no demand means no call and the unit is returned.
- A demand sync in the provider Worker creates missing work items and removes idle ones without demand. Work for a show nobody follows any more is removed by the next sync, at most two minutes later, and the check right before each request already prevents a call.
- **Accepted race:** demand can end after the last check. That one request finishes, and its result updates shared state. #27 checks each recipient again before sending, so nobody is notified because of it.
- **Rechecking `invalid` shows:** weekly, and only if at least one installation would be monitoring the show were it valid. Paused shows, shows over the free limit and inactive installations don't count. The projection stores this in a new column, `watchlist_associations.eligible`, because `effective_monitoring` is 0 for every invalid show.

### 2.2 Who may be alerted **[refines Phase 2 §6.6]** (F7)
A shared event can be older than a user's interest in the show, so every event carries the time from which it counts as news. Migration `0007` adds `watchlist_associations.monitored_since` (server clock, set when the projection turns monitoring on) and `installations.country_changed_at`.

| Event | `newsSince` in the payload |
|---|---|
| Provider change to a season (TVMaze) | Last validated TVMaze observation before the change |
| Availability in a country (MotN) | The last accepted reply in which this season showed no offer in that country (§4.3), not the show's last MotN check. If the season premiered after that, the premiere |
| `season_premiering` | The moment it was due |
| `season_airing` | When the season **started**, not when the fallback is due. If the premiere was learned late (§3.6), the last validated observation before it was learned |

**Contract for #27:** push only if `monitored_since <= newsSince`, and for availability also `country_changed_at <= newsSince`. Otherwise it is an in-app catch-up marker. So someone who adds a show an hour before its premiere alert is due still gets it, and someone who adds a show after a gap in its data isn't told old news.

- New demand makes the TVMaze check due at once if the last attempt is older than `monitored_since` (the attempt, so that a failing show isn't retried in a loop). For MotN, if the show's last accepted global reply is older than 24 hours, whichever country the person is in. So many new followers cause one lookup.
- `monitored_since` is cleared when monitoring stops. The migration sets both new times to the moment it runs for rows that already qualify. **Null means "not eligible for a push",** never "always eligible".
- **Accepted cost:** a change between adding a show and its next check becomes a marker, not a push.

### 2.2a What a check updates **[changes Phase 1 §4]** (F1)
Today's `recordObservation` can't support this design [O, code]. An identical good response updates only `last_checked_at`, so a healthy show that never changes would look stale after 48 hours. A lower provider version is never stored, even when confirmed. Four things need to be separate:

| Field | Meaning | Changes when |
|---|---|---|
| `last_checked_at` | Last attempt | Every attempt, including failures |
| `last_validated_at` (new) | Last complete response consistent with what we store. **All freshness rules use this.** | Any accepted response, identical or not |
| `observed_version` | Provider's version of the stored data | Any accepted response. May go down only through a confirmed correction |
| `revision` | Version of the meaning | Only when the normalized content or derived status changes |

A new `write_seq` rises on every write and is what concurrent writers compare, instead of `revision`. Pending confirmations and occurrence counts move out of the snapshot into `classifier_json`, so they don't look like content changes. The outcomes are:

| Outcome | Effect |
|---|---|
| Same content, same or newer version | Validated; version may rise; `revision` unchanged; no events |
| New content, same or newer version | Validated; `revision` + 1; events |
| Lower version | Not validated and not applied. Recorded as pending |
| Lower version, same content again at least 65 minutes later | Applied as a correction: version goes down, `revision` + 1 if the content differs |
| Calendar transition | Status and events only. Version and `last_validated_at` unchanged |
| Suspicious: seasons missing that we had (§3.2) | Not validated and not applied. Recorded as pending. Applied when a second fetch at least 65 minutes later agrees |
| Failure or incomplete | `last_checked_at` and the error only |

MotN has no version number, so its version is always 0 and only the content is compared.

### 2.3 Runner (F9)
- **A separate provider Worker (R4), one per backend.** It has no public address, only cron triggers: TVMaze every 2 minutes, MotN every 15. It is built from the same code and uses the same databases. The public Worker keeps `cpu_ms: 300` and never holds the MotN key. The provider Worker gets `cpu_ms: 10,000`, to be tuned on a hosted run. Reading The Simpsons took 1,148 ms of CPU in Node, so 300 can't work for MotN [O].
  - A slow or crashing provider run can't delay notifications or use the public Worker's memory.
  - It creates events and outbox rows. The existing minute job in the public Worker sends them on.
  - Both Workers check the schema version and the maintenance and restore flags before each run, so the restore runbook covers both. The runbook must list both, and both are deployed together.
- One runner per provider, enforced by a lease row. TVMaze calls are sequential, at most one per second, and a run stops claiming after 90 seconds. A MotN run does at most three lookups, one at a time.
- **No starvation:** each TVMaze run takes calendar work first, then confirmations, index hints and reconciliation, but 25% of its calls are kept for reconciliation. Unused shares pass to the others.
- `claimWork` returns everything its context holds, whatever the kind, so each provider uses its own context.
- Limits are enforced **while reading** the body, before parsing: TVMaze detail 5 MB, TVMaze index 10 MB, MotN 400 MB as a stream (§4.2). TVMaze requests time out after 15 seconds.
- Each request has a User-Agent naming the app and its public repository.

**Scale.** #18 plans for about 1,000 users; Phase 1 modelled 2,000 different shows.

| Work | At 2,000 shows | Available |
|---|---|---|
| TVMaze detail calls a day | 2,000 reconciliation, plus index, calendar and confirmation work | About 64,800 at one a second for 90 of every 120 seconds |
| Daily index, 8 a day | 309 entries, 6 kB, 2 ms to parse [O] | — |
| Full index, at most once a day | 92,305 entries, 1.7 MB, 14 ms to parse and match against 5,000 shows [O, Node] | — |
| MotN lookups a day | More than the free plan covers (§4.6) | About 24 |

A load test with 5,000 synthetic shows must show that every kind of work progresses and dispatch stays on time (P3-79, P3-80).

### 2.4 Outages **[refines Phase 1 §6]**
Phase 1 counts failures per item. In a day-long outage every show would reach 8 failures and park, then wait up to 24 hours after the provider recovered.

- **Provider breaker:** three consecutive timeouts, 5xx or 429 responses open it for 1, 2, 4 … up to 30 minutes, or for `Retry-After` if longer. While open, nothing is claimed except one probe. A success closes it.
- **Calendar work needs no request and ignores the breaker and per-show backoff.** It is its own kind of work item, `tvmaze_calendar`, and runs from stored data (§3.6).
- Provider-wide failures don't count against the item. A new `deferWork(item, dueAt)` returns the lease without adding an attempt. Quota refusals use it too.
- Failures specific to one show (bad payload, 404) keep Phase 1's backoff and parking.
- Alerts: breaker open for 2 hours, warning; 12 hours, critical.

## 3. TVMaze (stage 3a)

### 3.1 What gets fetched, and when
One work item per show. Its next due time is the earliest of:
1. **Reconciliation:** 24 hours after the last validated check, spread by a hash of the show ID. Ended shows are included.
2. **Index hint:** every 3 hours, `since=day`. Shows whose index time is newer than the stored version become due now with raised priority. The index position advances only in the batch that queues the work. After a gap: `week` beyond 20 hours, `month` beyond 6 days, full reconciliation beyond 27 days.
3. **Before a premiere:** within two days of one, every 8 hours, and three hours before a known time. So stored data is fresh if TVMaze then goes down. **A last check runs 10 minutes before each premiere alert and season start,** so a late postponement is caught. If that check fails, the alert still goes out on time from stored data under the 24-hour rule (§3.6).
4. **Confirmation** of a soft change: 3 hours after it was first seen.

Calendar moments themselves (premiere alert, season start, season end) are separate `tvmaze_calendar` items. They make no request, except when a late run is about to alert (§3.6).

The request is the app's own: `/shows/:id?embed[]=seasons&embed[]=nextepisode`.

**Cache lag:** if the detail is older than the index said, the good data is stored and the item is due again in 65 minutes, using a new `work_items.wanted_version`. After three tries it is logged and left to reconciliation.

### 3.2 Status
A TypeScript port of `NextSeasonCalculator`, kept in step by one shared JSON fixture file that both the Swift and server tests read. The one intended difference is when a season becomes "airing": at the first episode's `airstamp` when its `airtime` is known, otherwise at 12:00 UTC on the premiere date. The app switches at 00:00 UTC, which is the afternoon or evening before in the US.

**Complete response:** HTTP 200, valid JSON, the requested ID, an integer `updated`, a known status, and an embedded `seasons` array whose rows have integer numbers. A missing array is incomplete, not empty. The app's mapping treats the two the same; the server must not.
**Suspicious response:** seasons disappear, or `updated` goes backwards with different content. It is applied only if a second fetch at least 65 minutes later agrees.

### 3.3 Events
Every meaningful change is recorded. `alert` says whether #27 may push it.

**Only seasons that are still ahead can alert.** Announced, scheduled, date-changed and withdrawn alert only if the season's number is above the latest season that has started, judged on both the old and the new data. Otherwise the change is recorded with `alert` off. So a corrected date from 2011, an old season added late, or a small correction for the season now airing tells nobody. The app behaves the same way today [O, `NextSeasonCalculator`]. Two exceptions:
- **A premiere learned of on the day.** A date alert that takes the premiere alert's place (§3.6) may alert until that window closes, although a date-only season counts as started from 12:00 UTC.
- **A postponement entered late.** If the latest season started within the last 14 days and its premiere moves to a future date, `season_date_changed` alerts, because people were just told it was premiering.


**Where dates come from.** Events are judged from season rows, never from the derived status. A season's date is its row's premiere date. If the row has none, it is episode 1's date, which is kept once learned until TVMaze gives episode 1 another date or a direct lookup no longer finds it. `nextepisode` moving on to episode 2 is therefore never a withdrawn date. A season that has started can't have its date withdrawn.

| Change | Kind | Confirmation | Alert |
|---|---|---|---|
| New season, no date | `season_announced` | Second check ≥ 65 min later | Yes, including while another season airs or after "ended" [P D26-1] |
| New season with a date, or a date added | `season_scheduled` | None | Yes, same cases [P D26-1] |
| Premiere date moved | `season_date_changed` | None | Yes |
| Premiere date withdrawn | `season_date_withdrawn` | Second check | Yes [P D26-1] |
| Premiere is about to happen | `season_premiering` | Checked beforehand | Yes [P D26-3], §3.6 |
| Season has started | `season_airing` | Checked 10 minutes before, if TVMaze answers | Yes, only to recipients whose premiere alert Apple didn't accept (§3.6) |
| Time changes, same date | `season_time_changed` | None | No. Moves the premiere alert (§3.6) |
| Series ended | `series_ended` | Second check, and only once its last season is over: its end date has passed, or 14 days since the premiere without one, and TVMaze lists no further episode. A show already marked ended at the baseline alerts only if its last season wasn't over then | Yes |
| Announced season removed | `season_withdrawn` | Second check | No, recorded as a correction |

- "Second check ≥ 65 min later" replaces the app's "two polls in a row", because two reads inside TVMaze's 60-minute cache are the same answer.
- **Keys:** `tv:{show}:S{season}:{kind}:{detail}:{occurrence}`. `event_key` is unique forever, so without the occurrence number a date that moves from A to B and back to A would silently lose its last alert. The count is kept in `classifier_json` and committed with the event, so a retry from the same `write_seq` produces the same key.
- The first observation of a show is a baseline: no events.
- Several seasons announced in one check get one event each with a shared `groupKey`. #27 sends one push for the group.

### 3.4 Missing, merged and invalid shows
- A 404 is definitive only if TVMaze is otherwise answering and the ID is absent from the full index, fetched at most once a day and only when a 404 is waiting.
- Two definitive 404s at least 24 hours apart make the show `invalid` and mark the affected installations for projection. Last good data stays and no event is created. It is rechecked weekly under the rule in §2.1.
- A response with a different ID is treated as a merge: nothing is applied and it goes on the operator report. The server never remaps, because the phone's Watchlist is authoritative.

### 3.5 Readiness **[refines Phase 2 §8]**
`GET /v1/installations/current` calls a show `active` when it has a snapshot from *any* provider. It must require a TVMaze snapshot with `last_validated_at` within 48 hours. Neither existing time works: `last_good_at` doesn't move for unchanged shows, and `last_checked_at` moves on failures. Older than that is reported as `provider_stale`, which isn't `active`. The merged iOS client doesn't read `serverMonitoring` yet [O], so the new value breaks nothing; #28 must treat anything except `active` as "keep monitoring locally".

### 3.6 Premiere alert [P D26-3] (F2)
**Finding the time.** `nextepisode` is only the next episode of the *show*, so it can belong to a season still airing or be episode 2. It is used only when it is episode 1 of the right season. Otherwise the server asks TVMaze for that episode directly with `/shows/:id/episodebynumber?season=S&number=1`, which returned the episode for a known one and a 404 for one not yet listed [O]. This runs with every check from 8 days before the premiere until the season is announced as airing.
- **If that lookup gets no answer,** the rest of the check is applied, but `last_validated_at` stays when the stored date or time comes from an earlier lookup. So an old time is used for at most 24 hours. The server asks again after 30 minutes.
- **If TVMaze answers that episode 1 isn't listed,** or lists it as next without a date, a date that came only from that episode is withdrawn, even if it has passed. Only a season already announced as airing keeps it.
- The time counts only if `airtime` isn't empty and the episode's date equals the season's premiere date. If the dates disagree, the server checks again after 65 minutes. If they still disagree, it uses the season's date and treats the time as unknown.

**When the event is created**
- Time known: two hours before `airstamp`. Date only: 12:00 UTC on the premiere date.
- **If a check fails or runs late,** stored data validated within the last 24 hours is good enough. Older than that, nothing is sent until a check succeeds. **How late it can still be created:** with a known time, up to the premiere. With only a date, from 12:00 to 24:00 UTC on that date. After that, only `season_airing` is.
- **A late run asks first.** The server makes one check before a premiere or airing alert if the last check planned for it was missed, if TVMaze was last asked more than 30 minutes ago, or if any check of that show is due. Then it decides. Without a usable answer, during an outage or in a backoff, the 24-hour rule above applies.
- **Otherwise these events are made from stored data without a request,** so an outage that starts shortly before a premiere doesn't block them. **Accepted limit:** a postponement entered in the last 10 minutes, or during an outage, isn't seen in time.
- **Same date, new time:** `season_time_changed` moves the scheduled moment. An alert not sent yet follows the new time. If it was already sent, nothing more goes out.
- **New date:** the pending premiere alert is dropped and the date-change alert goes out.

**One alert per person, not per show.** `season_airing` is the fallback for people whose premiere alert didn't go through. When it is due, #27 looks at that recipient's earlier alert for the same season and date: `season_premiering`, or a `season_scheduled` or `season_date_changed` that took its place under the table below.

| State of that alert | `season_airing` |
|---|---|
| `apns_accepted` | Not sent |
| Still being submitted | Decided when the outcome is known |
| `apns_ambiguous` | First the one extra submission #18 allows, if the premiere alert hasn't expired. **If the outcome is still ambiguous, it is sent** |
| `apns_rejected`, `expired`, `suppressed`, or none | Sent, if the recipient is eligible now |

- This follows #18: a rare duplicate is better than a silent miss. Both alerts use the same collapse ID, which helps to consolidate them. It can't guarantee that nobody sees two alerts, and Apple doesn't guarantee their order.
- **`apns_accepted` means Apple took the request. It doesn't mean delivered,** and no field or log may say so. Phase 1's `deliveries.state` uses `accepted` and `failed`; #27 renames them in a migration.
- **Accepted limit:** a phone that is offline until after the premiere misses the push and shows the in-app marker.

**When only the date is known,** the status becomes airing at 12:00 UTC on the premiere date, and only `season_premiering` is created then. `season_airing` is due 24 hours later, as the same per-person fallback. The two can never be due at the same moment.

**Dates that appear or move late.** This applies to a new date and to a changed one, including a move into the past. "Date alert" is `season_scheduled` or `season_date_changed`.

| The server learns of the date | Time known | Only the date known |
|---|---|---|
| Earlier than the alert is due | Date alert now, premiere alert when due | The same |
| After the alert was due, before the window above closes | Date alert only. It takes the premiere alert's place | The same |
| After that, up to 14 days after the premiere | `season_airing` only, at once | The same |
| Later, even if the season is still airing | Recorded and shown in the app, no alert | The same |

The 14 days count from the premiere to the moment the server first learns of it.

**A small correction after the premiere** (Feb 3 becomes Feb 2) is silent, and `season_airing` stays the fallback. Its payload then lists `earlierDates`. #27 must also look for the recipient's premiere alert under those dates, or people who had it would be alerted twice.

**Wording, chosen when the push is sent**
- The owner's "Season 5 premieres in two hours!" is used with 90 to 150 minutes left.
- "Season 5 premieres today!" is used only if it is the premiere date in **every** time zone of the recipient's saved country at that moment. That excludes New Zealand at noon UTC, for example.
- Otherwise it is absolute: "Season 5 premieres January 5", with the time and the broadcaster's own time zone when known. The same applies if no country is saved.
- The push expires at the premiere, or at the end of the premiere date when only the date is known.
- #27 keeps the app's practice of naming the broadcaster, so the alert doesn't imply availability in the user's country.

## 4. MotN (stage 3b)

### 4.1 Matching shows
- Use TVMaze's `externals.imdb`. The result must be a series with the same IMDb ID and a first air year within one year.
- **No IMDb ID, no match:** season monitoring continues and availability is `unknown`, never "not available". No title search: it costs quota, and a wrong match would send false alerts. The daily TVMaze check notices if an ID is added later. In a sample of scripted shows airing Dec 31 to Jan 8, all 46 returning English-language shows had an IMDb ID, but only 11 of 20 returning shows in other languages did [O]. An owner script can record a match by hand.
- If two TVMaze shows match one MotN show, both are held and reported.
- "Not found" at MotN is retried weekly for shows with a recent or upcoming season, otherwise monthly.

### 4.2 Matching seasons and first episodes (F3)
MotN's seasons and episodes have no numbers and MotN doesn't document their order, so **list position is never evidence by itself**. Our own sample shows why: MotN lists one episode of The Simpsons season 9 in a different place from TVMaze, which shifts 14 others, and 33 episodes across the series differ in position [O].

**Season:** the air years must overlap TVMaze's first and last episode dates for that season. If they don't, there is no match, whatever else agrees. Then one of:
1. The title ends in a plain season number ("Season 5", "Series 5", "Stranger Things 5") that exists on TVMaze.
2. The title has no number ("Borneo", "The Final Season"), and episode 1 is identified **by title** in exactly one season with overlapping years.

- A generic "Episode 1" identifies an episode inside a matched season. It never supports the season match.
- Titles with a year or a year range ("Season 2026/27") never match by number. The two providers can label the same season with different years.
- Specials (season 0, or "Specials") are never matched.
- Two MotN seasons that claim one TVMaze season are both unmatched.
- The owner can record a season match by hand with a script, for shows the providers number differently.

**Episode 1,** wherever it is in the list, needs one of:
1. Exactly one entry has the same title as TVMaze's episode 1 after normalizing punctuation, "Part One" and "(1)".
2. No entry matches exactly, and exactly one is close, by a fixed score: 100 minus the share of characters that must change (Levenshtein distance over the longer title). It needs at least 80, and at least 25 more than the next entry **and** than the best match to any other TVMaze episode of the season. Both titles need 8 characters or more, and any numbers in them must be the same, so "Part 1" never matches "Part 2".
3. Exactly one entry is titled "Episode 1".

Normalizing removes accents, punctuation, "the", "a" and "and", a leading "Chapter One:", and turns "Part One" and "(1)" into 1. The thresholds are constants with tests just above and below them. A tie is ambiguous.

Removed after review (R1): treating the offer as proven when every listed episode has it. A list can be long enough and still leave out episode 1.

Otherwise availability for that season is **unknown**. It is never shown as unavailable, and it is retried on the normal schedule.

**Tested on ten shows, 203 MotN seasons [O, V-1 and V-4]** with a throwaway script using exactly these rules:

| Show | Matched | Notes |
|---|---|---|
| Stranger Things, Ted Lasso, Murdoch Mysteries, The Simpsons | 67 of 67 | |
| Doctor Who (2005) | 13 of 13 | "Flux" has no number and was matched by title. MotN leaves out the specials |
| Doctor Who (2023) | 2 of 2 | **MotN's first entry in season 1 is a Christmas special.** Episode 1 is the second entry |
| Attack on Titan | 4 of 4 | "The Final Season" was matched by title |
| Survivor | 49 of 51 | Two seasons a year, 40 named without a number. Seasons 1 and 13 stayed unknown |
| La Casa de Papel | 1 of 3 | TVMaze numbers its seasons 1, 3, 4, 5 and MotN 1, 2, 3. **MotN's season 3 is TVMaze's season 5.** The air years prevented a wrong match |
| Match of the Day | 0 of 63 | Year-based seasons, all left unknown. MotN had no season offers for it |

No season was matched wrongly, and episode 1 was identified in all 136 matched seasons. Draft 2's rule for year-numbered shows would have matched Match of the Day one season off, so it was replaced by the rules above. Ten shows still can't prove the rules are always safe, so unmatched and hand-matched seasons are reported during #29.

**When a match changes (R6).** Each match is stored with its evidence and a `mapping_version`. **The version is never part of an event's identity.** Availability is recorded under TVMaze's show and season, the country and the offer (§4.4).
- A correction starts a new observation history for the season. Old offers aren't treated as removed or new ones as added.
- Availability already recognized moves with the corrected match. If an alert was already created for the same MotN season and offers, even under a wrong season number, the correction creates no second one.
- If it was only recorded silently, as an older season is, and the corrected season is the newest one, `season_available` is created, because nobody was told.
- Every correction is logged for review.

**Reading large replies [R].** One global lookup per show, still 1 unit, read as a stream:
- **A small splitter plus the built-in JSON parser.** The splitter finds where each season starts and ends. `JSON.parse` then reads one season at a time, so every byte is still checked. We keep each season's title, years and offers, its episode titles, and the offers of the identified episode 1.
- One MotN lookup runs at a time, with a 60-second limit (The Simpsons took 11 seconds) and a 400 MB limit. A reply that ends early or breaks a limit is a failure, never a negative.
- **Compared on the real replies (R4)** [O, Node]:

| Approach | The Simpsons, CPU | Peak memory | Murdoch, CPU | New dependency |
|---|---|---|---|---|
| Splitter + `JSON.parse`, about 40 lines | **1,148 ms** | **59 MB** | 179 ms | None |
| `@streamparser/json` 0.0.26 | 4,821 ms | 74 MB | 321 ms | One package, MIT, one maintainer, version below 1.0 |
| Load the whole reply | 2,702 ms | 818 MB | — | None. Can't work in a Worker |

  Draft 2 proposed a complete hand-written parser that skipped unread parts without checking them. That is withdrawn. The splitter only counts brackets and strings.
- **Tested in the prototype [O]:** 865 ways of cutting valid documents into chunks, including inside UTF-8 characters and with properties reordered, all read correctly. On 5,538 damaged documents (cut short, characters removed, added or changed anywhere) it agreed with `JSON.parse` every time. Invalid UTF-8, repeated keys and oversized fields are refused. These become permanent tests.
- One season may be at most 16 MB; the largest seen was 4.2 MB. No dependency is requested.
- **Stored size** [O, V-1]: the normalized seasons and offers came to 18 to 26 kB for three shows and **145 kB** for The Simpsons. D1 allows 2 MB per row. A snapshot over 1 MB is refused before the write, kept as last known good and reported.

Rejected: one lookup per country (1 unit each, multiplying quota use), and season-level replies (smaller, but without the first-episode check in §4.3).

### 4.3 Offers, baselines and new seasons (F4)
- Identity: season, country, service, access type, add-on. Links, prices, quality and languages are ignored, so they can't cause events.
- **An offer qualifies when the season and its identified episode 1 both list it.** In V-1, 127 of 3,843 season-level offers had no first-episode offer, and none was the other way round [O]. Season only: held and checked again. Episode only: a conflict, recorded as unknown.
- If TVMaze says the premiere is more than 24 hours away, the offer is held and checked again. **A held offer, or one seen up to 24 hours early, is kept and judged again when the season is released.** It is never recorded silently in a way that uses up the alert.
- All countries in the response are stored. Events are created only for countries with demand.

**Is a first sighting news?** It depends on what we knew before, not on whether the season has aired:

| Situation | Result |
|---|---|
| First accepted MotN reply for the show, except as below | Baseline, silent |
| No offer was ever recognized for this matched season in that country, the last accepted reply showed none, and now there is one | **`season_available`**. This includes a country MotN didn't list for the show at all |
| Season is new to MotN and its TVMaze premiere is **after** the show's MotN baseline | **`season_available`**, even though it has already aired and was never seen before |
| Same, but matched late because of a missing title or a corrected match | **`season_available`**: the viewer still hasn't been told |
| First MotN reply for a show that was already being monitored when this season premiered (the lookup was waiting for quota), **if the premiere was also after MotN was last activated on this backend** | **`season_available`** for that season, with `newsSince` the premiere. Its other seasons are baselines |
| Offers were recognized there before and never confirmed removed (absence pending or `unconfirmed`) | Not news, no event |
| Season premiered **before** the baseline and turns up through a match correction or a MotN backfill | Baseline for that season, silent |
| Premiere date unknown | Held until TVMaze has a date, then decided by the rows above |

**"No offer shown" is weaker than "absent", on purpose.** Not seeing an offer is enough to call its later arrival news, because #18 says the first unambiguous sighting counts. It is never enough to record a removal, which needs §4.5.

Draft 1's rule, "a newly matched season that had already aired is a baseline", is withdrawn. It would have silenced the main alert this feature exists for.

### 4.4 Events
| Change | Kind | Alert |
|---|---|---|
| Season's first qualifying offer in a country | `season_available` | Newest released season: yes. Older: recorded without an alert [P D26-2] |
| Another service or access type | `season_new_option` | Same |
| Return after confirmed absence | `season_returned` | Same |
| Confirmed removal | `offer_removed` | No |

- **Keys:** `motn:{TVMaze show}:S{TVMaze season}:{country}:{kind}:{offers}:{occurrence}`. The occurrence number rises only after a confirmed removal. MotN's own IDs and the mapping version are left out on purpose.
- A record per season and country keeps which offers were recognized, whether an alert was created, and from which match.

Everything found for one season and country in one check is **one event listing all its offers**, so a release-day check that finds four stores produces one alert.

### 4.5 Completeness and absence (F5)
MotN omits a country with no offers. In V-1 no country at any level had an empty list [O], and the documentation doesn't say what a missing country means. So a missing country can't be told apart from missing data in a single reply.

**What one reply proves for a season in a country**, given a complete reply, a matched season and an identified episode 1:

| The reply shows | Reading |
|---|---|
| The season lacks the offer, but its episode 1 still lists it | **Uncertain.** Never a negative |
| Season has offers in the country, but not this one, and episode 1 agrees | Offer absent |
| Country listed for the show, but not for this season | Season has no offers there |
| Country not listed for the show at all, or no countries anywhere | **Can't tell.** Last known good is kept |
| Season missing, unmatched, or without episodes | Can't tell |

- The first two count as negatives. **Two at least 24 hours apart confirm removal.** A sighting in between cancels it.
- **"Can't tell" twice, at least 24 hours apart, becomes `unconfirmed`:** the app shows the last known offers with the date they were last seen, not as current and not as removed. No removal is recorded, so a later return isn't announced as news.
- **Asking for one country doesn't settle it [O, V-4].** For a show with no offers in Japan, a lookup limited to Japan returned an empty map with no mention of Japan, although Japan is on MotN's list of countries. That is the same answer as in a global reply, so no extra lookup is made and `unconfirmed` stays until offers are seen again. A show that loses its last option in a country, or everywhere, is shown as "last seen on" a date, never as confirmed gone.

**Before any removal is recorded (R2)** three things must hold:
1. Two complete negatives at least 24 hours apart, for that show, season, country and offer. **Time passing never replaces a negative,** and "can't tell" never becomes one.
2. MotN's list of services per country, fetched **after the first negative**, still has that service in that country. The list costs one unit for all 70 countries [O, V-4] and is fetched weekly, so a removal can wait up to a week. Removals send no push, so nobody notices the wait.
3. The service isn't frozen by the check below. It is evaluated in the same batch that would record the removal, and it counts **pending** negatives, not only recorded ones. So the pattern is seen before the first removal is committed.

Until then the offers are shown with the date they were last seen.

**A service was probably renamed:** its ID is gone from the list. Removals for it wait, even if only one show is affected. New offers are held **only if all of these are true:** the show lost the old service, the new offer is in the same country, and its service ID is new to MotN's list since the previous one. Every other new offer is announced normally. The owner is told and either approves an alias, which carries the offers over with no events, or rejects it. After 7 days without an answer, held offers are announced.

**Many shows lost a service that is still on the list:** at least three shows, and 20% of those with it in that country, have pending negatives. This could be a provider fault or a real loss. Removals for it freeze and the owner is told. New offers are **not** held.

| What happens next | Result |
|---|---|
| A show has the service again | Its pending negative is cancelled, no event |
| The owner confirms the loss | Shows that meet conditions 1 and 2 are recorded as removed |
| 14 days pass | The freeze ends. Each show still needs its own two complete negatives, at least one from after the freeze ended. The others stay unconfirmed |

**A return after a recorded removal always creates `season_returned`,** also after a mass loss. Draft 2's 30-day silence is withdrawn, because it contradicted #18.

### 4.6 Budget (F6)
**One account, one backend at a time.** Only one backend may call MotN. Separate limits per backend are withdrawn, because three databases can't protect one account.
- **What enforces it:** the API key exists as a secret on only one backend. Without it the code can't call. `motn_enabled` is also off everywhere else.
- **Handover (R3), an owner procedure in a script that stops at the first failure:**
  1. Turn MotN off on the old backend. Wait until no reservation is open, at most 15 minutes.
  2. Export a handover record: the period, total used, **provisional used**, and the last quota headers. Delete the key from the old backend.
  3. The owner resets the key on MotN's dashboard.
  4. **Prove the old key is dead:** one request with it, for a show that doesn't exist, must be refused. The script asks for the key without showing or saving it. If the key still works, stop.
  5. Import the record on the new backend. Total used becomes the highest of the record, the dashboard and the new backend's own count. Provisional used becomes the higher of the record and its own count. **Both are written to the journal first, then to the main database, and MotN can't be turned on until both agree.** If there is no record, provisional counts as fully used (80) until the next period.
  6. Set the new key there, then turn MotN on.
- **An activation lasts until the next handover.** The imported counts apply to the period in which it happens. Later periods start at zero on the same backend without any owner action, after the 60-minute pause. The period's first call goes alone, and no other is made until its reply carries a valid reset header that confirms the new date. A missing or malformed header doesn't count. If it doesn't, calls stop with an alert. A backend that was never activated can't call. The very first activation starts from the dashboard's figure with provisional at 0.
- **Lookups made by hand** use the same account. They show up in the next reply's `X-Quota-Used`, which raises our count. Between replies they are covered by the 200 units we never plan to use. If the provider's count rises by more than our own calls explain, that is logged, and above 20 units in a day it raises an alert, since it could mean a second caller.
- **Restarts and concurrent runs:** all state is in the database. One runner lease, and one reservation per call, made before the call.
- **Limits:** 1,000 hard, 800 planned, and at most 80 of **those 800** for provisional-only shows. A provisional call counts against both. Limit changes apply through a journaled owner action that refuses a provisional limit above the planned one or a planned one above the hard one.

**Counting**
- Our count is deliberately cautious: failed and expired calls are charged. So **`X-Quota-Used` below our count is normal** and stops nothing. The difference is logged, and above 10% of the plan the report suggests a correction.
- `X-Quota-Used` above our count raises it, **in the journal first and then in the main database**, so a restore keeps it. Today's code raises only the main database [O].
- **If the second write fails,** the journal holds a higher provider figure than the main database. Every reservation compares the two first. It raises the main count before going on, and if it can't, it refuses.
- Used and reset headers are applied only if `X-Quota-Reset` equals the end of our current period. A late reply from the old period can't distort the new one.

| Quota header | Response |
|---|---|
| `X-Quota-Granted` lower than 1,000 | Calls stop, alert. The owner must set new limits |
| `X-Quota-Granted` higher | Logged. The plan doesn't grow by itself |
| `X-Quota-Reset` not the end of our period | Calls stop, alert |
| Any of the three missing or not a valid number or time, on a 200 or 404 | The reply is still used and charged 1 unit. That header is ignored and logged. After three replies in a row, calls stop with an alert |
| `X-Quota-Used` lower than in an earlier reply of this period | Logged. Our count stays |
| Missing on 401, 403, 429 or 5xx | Expected. 401 and 403 stop calls until the owner acts. 429 follows §2.4 |

**Billing period**
- **Before MotN is ever switched on,** the reset date shown after January 1 must have been checked against our period (R3).
- Confirmed as UTC, starting on day 1. The period's end is compared with `X-Quota-Reset` on every reply. **That comparison, not the count, is the evidence for a wrong date.** On a mismatch, calls stop and an alert is raised.
- No calls in the 60 minutes before the reset **or the 60 minutes after**, in case MotN resets late.
- Other time zones and 30-day periods aren't built, because they don't apply. If the check after January 1 says otherwise, periods must be stored as exact start and end times taken from the provider before 3b.

**Order and pace**
- Fresh baselines, those with the nearest or most recent premiere first, then the daily group, then the weekly group. Baselines get at most half a day's allowance.
- **Daily group:** premiere within the next 14 days or the last 45; or aired within 180 days and not yet available in a country with demand. Everything else is weekly.
- Each day may spend what's left, less a 10% reserve, divided by the days left. If demand exceeds that, intervals stretch in proportion: daily up to 3 days, weekly up to 4 weeks. The most overdue relative to its interval goes first. Beyond those limits, an operator alert says the free plan no longer fits. Nothing upgrades automatically.
- **Capacity on the free plan:** about 24 calls a day after the reserve. With 20% of shows in the daily group, that covers about 75 different shows across all users at full frequency, and about 250 at the longest intervals.

### 4.7 The three requirements carried forward from #24
All three must be complete before `motn_enabled` is turned on in any backend.

| # | Requirement | How it is met | Evidence |
|---|---|---|---|
| 1 | Confirm the quota anchor date and time zone, and set the period from it | **Confirmed Dec 30:** the period ends at 00:00 UTC on January 1, so the anchor day is 1, already the default. Not yet proven: that the period is a calendar month and not 30 days. The next reset date shown after January 1 settles it. | V-1, V-3; P3-54, P3-71 |
| 2 | Verify the per-call cost and the usage header on live responses | **Verified for successes and one 404:** successes cost 1 whatever the size; the 404 cost 0. We still charge 1 for every dispatched call. Other failures can't be produced on demand, so they stay unknown and are watched in #29. | V-1; P3-50 |
| 3 | An owner-approved way to lower the recorded count | `quota-correct`, below. Designed, not built. | P3-45, P3-51 to P3-53, P3-72 |

**`quota-correct`, crash-safe across both databases.** Checkpoints only ever rise, so lowering one needs a marker for "newer than the old high value". Both the bucket and the checkpoint get a `correction_epoch`.
1. The owner gives the current period and the dashboard's figure. It is refused if MotN is on, a reservation is open, the period isn't current, the figure is higher than ours, or it is lower than the last `X-Quota-Used` in this period.
2. The journal records the request as pending.
3. One main-database batch sets the new count, raises the epoch and stores the operation's receipt.
4. One journal batch marks it committed and writes the checkpoint with the new epoch and count.
5. The owner turns MotN on again. **This is refused while any correction is pending or unresolved.**

- **Interrupted before 3:** nothing changed. **Between 3 and 4:** the existing resolver finds the receipt and finishes step 4. Until then the checkpoint is too high, which is the safe direction.
- **As a second barrier,** each reservation writes its checkpoint only if the epochs in the two databases match. If they don't, it is refused, whatever the switch says.
- **Restore after a correction:** the runbook takes the checkpoint's count when its epoch is newer than the restored bucket's, and the higher of the two otherwise. Every call after the correction was checkpointed before it was made, so this can't under-count. If the restore falls between 3 and 4, the correction is lost and the count is too high. The owner can repeat it.
- The action isn't replayed after a restore, since the checkpoint already carries its result. Runbook step 6 needs the epoch rule.

## 5. Schema, configuration and existing code
- **Main migration `0007`, additive:** `watchlist_associations.monitored_since` and `eligible`; `installations.country_changed_at`; `provider_snapshots.last_validated_at`, `write_seq` and `classifier_json`; `work_items.wanted_version`; `quota_buckets.correction_epoch`; season mappings with evidence and version; recognized availability per season and country; the services list, freezes and aliases; `detection_log`. No new table holds an installation ID.
- **Journal migration:** `quota_checkpoints.correction_epoch` and `provider_used_seen`; handover records.
- **Changes to merged Phase 1 code:** `recordObservation` (§2.2a), `reconcileFromHeader` and runbook step 6 (§4.6, §4.7), `handleCurrent` (§3.5). Their existing tests must still pass, or change with a stated reason.
- **One new Worker per backend** (§2.3), with two cron triggers. **Secret:** `MOTN_API_KEY`, on one provider Worker only.
- **Fan-out until #27:** every event creates an outbox row, and with no handler those rows park and raise alerts. #26 registers a handler that completes them without deliveries. Events stay; old ones never turn into pushes when #27 arrives.
- The logger's allowlist gains the numeric fields used here. No show names, keys or response bodies are logged.

## 6. Validation support for #29
- `detection_log`: show, provider, what triggered the check (index, reconciliation, calendar, control), provider time, detection time, kind. Kept 400 days.
- **Control reads:** up to 20 shows with demand are also read directly every 3 hours, halfway between index polls. A change found there or in reconciliation that the index never reported is an index miss.
- For MotN: the premiere date, the first qualifying sighting, held offers and unmatched seasons are logged.
- A read-only script prints lag percentiles, index misses, match rates and the quota forecast.

## 7. Behavior matrix

All rows are automated tests unless marked H (hosted) or L (live provider).

| # | Scenario | Expected |
|---|---|---|
| P3-1 | First check of a show | Snapshot and `valid`; no events |
| P3-2 | Paused, expired-provisional or switched-off demand | No calls |
| P3-3 | Many installations, one show | One call |
| P3-4 | Show added after a change happened unseen | `newsSince` is earlier than `monitored_since`; marker, not push |
| P3-5 | Index reports a change | Fetched next minute; one event |
| P3-6 | Change never reported by the index | Found by reconciliation; logged as a miss |
| P3-7 | Detail older than the index | Retried after 65 min, three tries, no false event |
| P3-8 | Index polls missed for 2 days, 10 days, 40 days | Week, month, full reconciliation |
| P3-9 | Known premiere time, no provider edit | Alert two hours before; at the premiere, `season_airing` is created, and not sent to anyone whose premiere alert was accepted |
| P3-9a | Date only | One alert at 12:00 UTC that day. `season_airing` isn't due until 24 hours later, and only for people without an accepted alert |
| P3-9b | Empty `airtime` with a filled `airstamp` | Treated as date only |
| P3-9c | Time added on the day, before and after noon UTC | One premiere alert |
| P3-9d | Date first appears 3 hours before, 1 hour before, 13 days after, 15 days after the premiere (season still airing) | Both alerts; date alert only; now airing; recorded only |
| P3-9e | Push delayed past the premiere | Not delivered (contract for #27) |
| P3-10 | Premiere moved just before the boundary | No premiere alert; date change instead |
| P3-11 | US viewer, evening before the premiere | No premiere alert yet, and the status isn't airing |
| P3-12 | Date A → B → A | Three distinct events |
| P3-13 | Announced season appears, then vanishes before confirmation | No event |
| P3-14 | Renewal during a season; revival; withdrawn date | Recorded, and each alerts [D26-1]; the withdrawn date only after its second check |
| P3-15 | Missing `seasons` array | Incomplete; last good data kept |
| P3-16 | Seasons vanish from a valid response | Applied only after a second agreeing fetch |
| P3-17 | Year-numbered seasons, specials, late episodes of a new season | Same result as the app's fixtures |
| P3-18 | One 404; 404s during an outage; 404 while still in the index | Not invalid |
| P3-19 | Two definitive 404s ≥ 24 h apart | `invalid`; data kept; reprojected |
| P3-20 | Merge to another ID | Nothing applied; reported |
| P3-21 | 24-hour outage | Breaker opens; nothing parks; catches up on recovery |
| P3-22 | 429 with `Retry-After` | Honored |
| P3-23 | Crash after the call, before the commit | Lease expires; repeated; one event |
| P3-24 | Two workers classify the same snapshot | One commits; the other reloads |
| P3-25 | TVMaze stale for 48 h, or only a MotN snapshot | Show isn't `active` |
| P3-26 | No IMDb ID; MotN 404; two shows, one match | Availability unknown; season monitoring unaffected |
| P3-27 | "Stranger Things 5"; number missing on TVMaze; specials; renumbered revival; two seasons in one year; split season; numbered by year | Correct season, or unmatched. Never a wrong one |
| P3-28 | Season offer without a first-episode offer | No event |
| P3-29 | Offer weeks before the premiere | Held |
| P3-30 | Later episode on the same service | No event |
| P3-31 | Link, price or quality change | No event |
| P3-32 | Four stores on release day | One event listing four |
| P3-33 | Add-on after standalone; rent after buy | New option |
| P3-34 | One negative, then a sighting | Nothing |
| P3-35 | Two real negatives (§4.5) 23 h apart; 24 h apart | Pending; removed, no push |
| P3-36 | Return after pending; after confirmed absence | Nothing; `season_returned` |
| P3-37 | Failed, partial or unmatched response | Never a negative |
| P3-38 | Three shows lose a listed service, then: it returns; the owner confirms; 14 days pass with fresh negatives; 14 days pass with "can't tell" | No events; removed; removed; unconfirmed |
| P3-88 | Third pending negative arrives in the same run as the first show's second negative (R2) | Freeze first, no removal recorded |
| P3-89 | One show, service ID gone from the list, new ID appears; at the same time an unrelated service adds the season | Removal and new-ID offer held; the unrelated offer alerts |
| P3-90 | Held offer with no owner answer for 7 days | Announced |
| P3-91 | Return after a recorded mass removal | `season_returned`, alerted |
| P3-39 | Change of country | Current baseline; no events |
| P3-40 | Old seasons arrive on a new service | Recorded; no alert [D26-2] |
| P3-41 | Budget short | Intervals stretch; fair order; never past the limit |
| P3-42 | Burst of new shows | Baselines ≤ half the day's allowance |
| P3-43 | Provisional reserve empty | Those shows wait; others continue |
| P3-44 | Header higher; header lower with the same reset time | Raised in both databases; logged, calls continue |
| P3-45 | `quota-correct`, then more calls, then a restore to before the correction | Corrected count plus the later calls |
| P3-51 | `quota-correct` with MotN on, open reservations, an old period, upwards, or below the header | Refused, nothing changed |
| P3-52 | `quota-correct` sent twice with one request ID | Applied once |
| P3-53 | Crash before step 3; between 3 and 4; a restore between 3 and 4 | Nothing changed; resolver finishes; count too high, never too low |
| P3-54 | `X-Quota-Reset` differs from our period end | Calls stop; alert |
| P3-55 | 136 MB reply; reply cut off midway; reply over a limit | Read within memory limits; failure, never a negative |
| P3-96 | Damage in a part we don't use; UTF-8 split across chunks; properties in another order; a 20 MB field; repeated keys; data after the end (R4) | Refused; read; read; refused; refused; refused |
| P3-97 | Close titles at 79 and 80; 24 and 25 ahead; "Part 1" against "Part 2"; two equal entries; offer on every episode but episode 1 not identified (R1) | Fixed results; the last three unknown |
| P3-98 | Match corrected after `season_available` was created; after a silent record; removal and return after a correction (R6) | No second event; one event; normal `season_returned` |
| P3-99 | Provider Worker down, or on an older schema version | Dispatch continues; the provider Worker doesn't run |
| P3-56 | Season without a first-episode offer; season announced only on TVMaze; air year 0; placeholder episode title | Held; no conflict; ignored; ignored |
| P3-46 | MotN down or off | TVMaze unaffected |
| P3-47 | Oversized response | Rejected safely; not a negative |
| P3-48 | Restore of the main database | As Phase 1 guarantees: snapshots, events and deliveries written after the **actual** restore point are lost. The next checks find differences that still exist, so their alerts may repeat. Changes that came and went in between can't be recovered. The event epoch rises, so apps catch up |
| P3-57 | Unchanged show checked for 7 days, no version change (F1) | `last_validated_at` moves each time; stays `active`; `revision` unchanged; no events |
| P3-58 | Checks fail for 49 hours | `last_checked_at` moves; show becomes `provider_stale` |
| P3-59 | Lower version once; again after 65 min with the same content; again with different content | Pending; applied as a correction; pending restarts |
| P3-60 | Calendar transition with no provider change, also while a lower version is pending | Status and event recorded; version and validation time unchanged |
| P3-61 | Season 4 still airing when season 5 premieres; `nextepisode` is episode 2 (F2) | Direct lookup finds the right time |
| P3-62 | Episode and season dates disagree | Checked again, then date only |
| P3-63 | Checks fail during the two-hour window, with data 3 hours old; 30 hours old | Alert from stored data; nothing until a check succeeds. The same with the breaker already open, and with the show in backoff |
| P3-64 | Known time, runner late until after the premiere; date only, runner at 12:01, 14:00 and 23:59 UTC, then the next day | Now airing instead; premiere alert each time; now airing |
| P3-65 | Time moves on the same day, before and after the alert was sent | Alert follows the new time; nothing more |
| P3-66 | Recipient's premiere alert failed, expired, was never created, or has an unknown outcome | Now airing sent. For an unknown outcome: one extra submission, then sent if still unknown (#27) |
| P3-67 | Send at noon UTC to New Zealand; at 14:00 UTC to Australia; no saved country | Absolute date |
| P3-68 | MotN list reordered; first entry is a special (F3) | Episode 1 found by title, or unknown |
| P3-86 | Season number agrees but air years don't (La Casa de Papel); "Season 2026/27"; generic "Episode 1" with nothing else | Unmatched |
| P3-87 | Named season with no number (Survivor, "The Final Season", "Flux") | Matched only by a unique episode 1 title and overlapping years |
| P3-69 | A match changes | New mapping version, silent baseline, logged |
| P3-70 | Offer at season level only; at episode level only | Held; unknown |
| P3-73 | **Monitored for months, season 5 premieres and first appears in MotN already on Netflix** (F4) | **`season_available`, alerted** |
| P3-74 | Same, matched three weeks late | Alerted |
| P3-75 | Season that premiered before monitoring appears after a match correction | Silent baseline |
| P3-76 | Country missing for the season only; for the whole show; everywhere (F5) | Negative; can't tell, then `unconfirmed`; the same. No extra lookup |
| P3-71 | Call 30 minutes before and after the reset; old-period header arrives in the new period (F6) | No call; ignored |
| P3-72 | Two runs at once with one unit left | One call |
| P3-92 | Handover with 60 provisional units used; with no record; old key still accepted (R3) | 60 carried over; 80 assumed; stops before activation |
| P3-93 | Turning MotN on, or reserving, during an unfinished correction | Refused |
| P3-94 | Journal has the higher count and the main write failed | Next reservation raises it first, or refuses |
| P3-95 | Each quota header missing, malformed, or changed (§4.6 table) | As in the table |
| P3-77 | Backend without a key or activation; handover with a call in progress; a second caller on the account | No call; wait covers it; count rises and an alert is raised |
| P3-78 | Provisional limit above the plan; 80 provisional units used with 720 others | Refused; no more calls of either kind |
| P3-81 | Season in a country last seen before a gap; user joined during the gap (F7) | Marker, not push |
| P3-100 | Past season's date corrected, removed, or a missing old season added; date corrected for the season now airing (A1) | Recorded, no alert |
| P3-101 | Show added 8 hours after a date-only premiere, before the fallback is due (A3) | Marker, no push |
| P3-102 | Date learned 3 days after the premiere; user monitoring since before; user who joined after it was learned | Now airing sent; marker |
| P3-103 | Date first learned, or moved to today, at 15:00 UTC on the premiere day, no time (N1) | Date alert only, at once |
| P3-104 | Date moved to today one hour before airtime; moved into the past (S2) | Date alert only, no premiere alert, now airing only if that wasn't accepted; now airing |
| P3-105 | `nextepisode` supplied the date, then moves to episode 2 (S4) | No withdrawal |
| P3-106 | Two seasons announced in one check | Two events, one push (#27) |
| P3-107 | Season in MotN for the US since January; first offer in Japan, not listed there before, in March; a follower since December and one since February (B1) | `season_available` in Japan; both alerted |
| P3-108 | Ten new followers in a country MotN doesn't list for the show | One lookup |
| P3-109 | New quota period on the active backend, no owner action (B2) | 60 minutes after the reset one call is made, count from zero. The rest follow once its reply confirms the reset date; otherwise calls stop |
| P3-110 | 200 shows arrive at once; one has a premiere before its first lookup (S1) | Looked up early; alerted if the user followed it before the premiere |
| P3-112 | Premiere postponed 40 minutes before its alert is due; the same with TVMaze down (N2) | Caught by the last check, date change instead; accepted limit |
| P3-113 | Known offer missing from one reply, back in the next (N3) | No event |
| P3-114 | MotN moved to a backend that watched TVMaze for three months without it (N5) | Seasons from those months are baselines, no alerts |
| P3-115 | Premiere pulled at airtime, future date entered two days later | Date-change alert |
| P3-116 | Offer seen 20 hours, and 3 weeks, before the premiere; the season is then released | Kept; one `season_available` after release |
| P3-117 | Match corrected after a silent record: season from before the baseline; user whose country changed since; newest season otherwise eligible | No alert; marker; one alert |
| P3-118 | Season level lacks the offer, episode 1 still lists it, twice, 24 hours apart | Uncertain, no removal |
| P3-119 | Handover import interrupted between the journal and the main database; first reply of a period without a valid reset header | MotN stays off; no second call |
| P3-120 | `tvmaze_enabled` off, or a snapshot older than 48 hours | No show is reported as `active` |
| P3-111 | Migration with existing Watchlist rows; row with a null time | Times set; null never pushes |
| P3-82 | Show added one hour before its premiere alert | Alerted |
| P3-83 | Last association paused after the work was claimed; after the request started | No call, unit returned; call finishes, nobody notified |
| P3-84 | Invalid show saved only as paused | No weekly recheck |
| P3-85 | Snapshot over 1 MB (F9) | Not written; last good data kept; reported |
| P3-79 | 5,000 shows due at once, with a full index and calendar work | Every kind of work progresses; within limits |
| P3-80 | Provider run hangs or exceeds its CPU limit | Dispatch still runs every minute |
| P3-49 | CPU, memory, 429 rate, D1 rows | H, within limits and the $5–10 budget |
| P3-50 | Quota headers and cost per call, including failures | L |

## 8. Interactions with later phases

| Phase | What #26 hands over | What that phase must do |
|---|---|---|
| #27 | Events with `alert`, `newsSince`, the premiere instant and grouped offers | Push only under the §2.2 rule. Decide `season_airing` for each recipient (§3.6), with the state names and collapse ID given there, and follow §3.6 for expiry and wording. Replace the placeholder fan-out handler. Set the seven-day premiere reminder from `season_scheduled`. Recheck that an event is still true before sending. |
| #27 | Current state, freshness, and work requests | Serve reconcile from it, and use `requestWork` for `refreshPending` |
| #28 | `provider_stale`, "unknown" availability, new alert types | Keep local monitoring for any show that isn't `active`. Word unknown, unconfirmed and unavailable differently. Credit TVMaze and MotN. `/current` promises readiness for up to 72 hours while a show goes stale after 48, so check the show states at least daily. Readiness must also account for provider switches being off and for stale data before the app stops monitoring locally. Local alerts stay as they are until cutover, so the new alerts and timing arrive with server pushes. |
| #29 | `detection_log`, control reads, budget forecast | Measure lag, misses and false alerts. Run MotN on one backend at a time. Observe one real quota rollover. |

## 9. Checks needed before the design is final

| ID | Check | Needs |
|---|---|---|
| V-1 | **Done Dec 30** by the owner, 4 units used. Results in §1, §4.2, §4.3 and §4.7. | — |
| V-2 | **Done Dec 30, except merges.** IMDb coverage (§4.1), stamps without a time (§1), `Cache-Control: max-age=3600`, JSON 404. The daily index had 309 entries and the full one 92,305 (726 kB compressed); one show's time differed between them again. No merged show was available to test. | — |
| V-3 | **Done Dec 30.** Free plan; resets at 00:00 UTC on January 1. Still to see: the reset date after that one. | A look at the dashboard after the reset |
| V-4 | **Done Dec 30** by the owner, 9 units used, 47 of 1,000 in total. Results in §4.2 and §4.5. The Worker's own reader must pass the same samples | — |
| V-5 | **Button found Dec 30:** the dashboard has "Reset API Key". Not yet proven that the old key stops working at once | One request with the old key at the first reset, expected to be refused |

## 10. Known limits
- In November, standalone Apple TV offers stopped at season 1, episode 6 for all four Apple shows sampled. On December 30, *Ted Lasso* had them for every episode in all 53 countries [O]. The other three weren't rechecked, so an Apple alert could still be late, or name only an add-on.
- Changes that appear and disappear between checks aren't seen.
- Six hours is a target for season changes the index reports, not a promise. MotN has no such target.

## 11. Fresh Claude review of Draft 3

A separate Claude reviewer with no part in the design checked Draft 3 against the code, the #18 decisions and a sample of 63 TVMaze shows. All findings were accepted.

| Finding | Resolution |
|---|---|
| A1 Edits to old seasons would alert | Only seasons still ahead alert (§3.3) |
| A2 No time window for a date-only premiere alert | 12:00 to 24:00 UTC (§3.6) |
| A3 Stale "now airing" for people who add the show later | Counted from the start of the season (§2.2) |
| A4 An outage would block premiere alerts | Calendar work needs no request (§2.4, §3.1) |
| B1 No rule for a first arrival in a country MotN didn't list | "No offer shown" is tracked separately from proof of absence (§4.3) |
| B2 Calls would stop every month | Activation lasts until a handover (§4.6) |
| S1 Slow first lookups could silence a new season | Ordered by premiere, and judged by when monitoring began (§4.3, §4.6) |
| S2 Dates moved close to the premiere | Same table as new dates (§3.6) |
| S3 Vanished seasons treated two ways | One outcome (§2.2a) |
| S4 Source of season events undefined | Season rows, not derived status (§3.3) |
| Minor: null times, double renewals, 72 against 48 hours | §2.2, §3.3, §8 |

**Re-check of Draft 4.** The reviewer confirmed the fixes and found five gaps they had opened, plus a minor one. All are fixed:

| Finding | Resolution |
|---|---|
| N1 A premiere learned of after noon alerted nobody that day | Exception for date alerts on the day (§3.3) |
| N2 No last check before an alert | Best-effort check 10 minutes before (§3.1) |
| N3 One missing reply could cause a false availability alert | Only a first-ever offer counts as news (§4.3) |
| N4 A new quota period waited for its own first reply | One call goes first and must confirm the date (§4.6) |
| N5 A backend move could release old alerts | Only premieres after activation count (§4.3) |
| Minor: late postponements were silent | They alert (§3.3) |

## 12. ChatGPT's approval of Draft 4 (December 30)

| Clarification | Where |
|---|---|
| Early offers are kept and judged again at release | §4.3, P3-116 |
| Baseline and regional rules apply before a corrected match can alert | §4.4 (R6), P3-117 |
| Season and episode 1 disagree: uncertain, not negative | §4.5, P3-118 |
| Handover counts journaled before activation; first reply after a reset needs a valid header | §4.6, P3-119 |
| #27: collapse IDs can't guarantee a single visible alert | §3.6 |
| #28: readiness accounts for provider switches and stale data | §3.5, §8, P3-120 |

The implementation and its test results still need independent review before #26 is accepted.

## 13. Implementation notes for Phase 3a
- Migration `0007` holds the TVMaze part only. The MotN tables get their own migration in 3b.
- `index_reported` in `detection_log` stays empty until the next index poll settles it, so a control read isn't counted as a miss too early.
- An index that can't be read is retried every 30 minutes with an alert.
- An unexpected error in one show backs that show off and doesn't end the run.
- The shared status cases are in `Server/test/fixtures/next-season-cases.json`. The Swift tests don't read them yet.
- The watchdog also alerts if `tvmaze_enabled` is on and the provider Worker has never written a heartbeat, 6 minutes after the switch.

**Rows added after ChatGPT's code review (December 30)**

| # | Case | Expected |
|---|---|---|
| P3-121 | First-episode lookup fails, is unreadable or times out | Other changes applied; validation time stays if the stored time is still used; no alert from it after 24 hours; asked again in 30 minutes |
| P3-122 | Delayed run with a premiere alert due | One check first. Postponed: date change only. No usable answer: alert from stored data |
| P3-123 | Marked ended while TVMaze lists another episode | No `series_ended` until none is listed |
| P3-124 | Already marked ended at the baseline | Told once after an unfinished last season; never if it was over already |
| P3-125 | Provider Worker never started | Alert, unless it is off, in maintenance or just switched on |

**Rows added after ChatGPT's second code review (December 30)**

| # | Case | Expected |
|---|---|---|
| P3-126 | Last check before an alert missed, although TVMaze was asked under 30 minutes ago; or any check overdue | Checked first, if TVMaze is available |
| P3-127 | Date known only from episode 1, its time has passed, and episode 1 is no longer listed or has no date | Not airing; withdrawn after the second check. A season already announced as airing keeps its date |
| P3-128 | Between two requests for one show, the run's time ends or its last follower leaves | Starts over in the next run; no further request and the work is removed |

## 14. Implementation notes for Phase 3b

**Where the code differs from the design, or fills a gap**
- MotN shows have their own table, `motn_shows`, instead of `work_items`: the order of lookups depends on each show's interval and premieres, which a queue can't express.
- **A period's first call may be tried five times if no reply comes at all, then once a day,** with an alert. Without the daily try, an outage at the reset would have switched MotN off for the month.
- Every offer is held until the premiere has started, not only those more than 24 hours early.
- Routine lookups may use 80% of a day's share, and new shows at most half. The rest stays free for releases.
- During an outage MotN is probed at most every 2 hours, since a probe may cost a unit. A failure moves on to another show next time, so one failing show can't block the rest.
- Removals are decided once per run, after all replies, by the one runner.
- **A second freeze needs a new incident.** After a freeze ran out or was confirmed, only shows on which the service was seen again since then count towards another one. Shows that merely report the old loss late don't (ChatGPT's code review).
- A rename nobody decides on holds a show's offers for 7 days once. Services more than 35 days on MotN's list are never suspected.
- A backend that gets the account back treats what came out in its absence as a new baseline, like a new backend (N5, P3-114).
- Repeated keys are refused anywhere in a reply and in the services list. The splitter counts the colons outside strings and compares them with the keys `JSON.parse` returns.
- **A call counts as unread until its reply's figures are recorded.** The mark is set in the step that starts the call. If MotN's higher count can't be written to the journal, the main database keeps it as unsaved and no call is made until the journal has it. If neither database could be written, or the Worker died, the next call waits an hour. Only a reply with a valid count for the current period then ends the wait; otherwise it starts again, with an alert. A valid count is recorded before anything else in a reply is judged, so a stop can't lose it.
- **Nothing beside a stop can prevent it.** For each reply: record the count, judge it and record a stop (tried up to three times), end the unread mark, and only then write alerts and statistics, each on its own and caught. If charging the unit fails, the reply is still judged and the sweeper charges the unit later. If a stop can't be written at all, the reply counts as unread. A stop's alert that failed is made up for by the next run.
- **After a restore MotN stays off until the owner confirms its usage.** Unsaved counts, the unread mark and stops exist only in the main database. So runbook step 6 (`step6-motn.sql`) ends the activation, keeps its old time in `restored_activation` and raises `motn_waits_after_restore`. Reservations and switching on are refused. `motn-handover.sh restored <backend> <used>` activates again with the dashboard's figure; the highest of that, the restored count and the checkpoint counts. The old activation time returns, so seasons released meanwhile still alert. The first call goes alone until it confirms the reset date. An aborted runbook that restored nothing skips this.
- The step that starts a call also checks demand, the switch, the activation and whether the show still has an attested follower. If any changed, the unit is given back.
- The first air year must be known on both sides. If TVMaze has none, no unit is spent. A match recorded by the owner with MotN's own ID needs no year.
- An extra services list counts against the day's share. Without one, a new service beside a loss waits, and the show is asked again after a day.
- A new follower brings a lookup forward as routine work, so many new followers can't displace a release.

**Rows added after the independent code review (December 31)**

| # | Case | Expected |
|---|---|---|
| P3-129 | MotN always fails on one show | The others are looked up; that show less and less often; alert |
| P3-130 | No answer to any of a period's first five calls | Alert, one call a day, normal again after the first answer |
| P3-131 | Offer there at the baseline, TVMaze adds or corrects to an old date later | Silent; an offer that came after the baseline alerts |
| P3-132 | A wrongly matched season alerted as season 5; the real season 5 comes later, or in the same reply as the correction | Its own alert |
| P3-133 | Provisional share used up | No TVMaze requests for those shows either |
| P3-134 | Short TVMaze failure right at a release | Tried again after 30 minutes, no unit spent |
| P3-135 | Followed again right after an answer | No new lookup |
| P3-136 | Restore with more than five quota checkpoints | Step 6 works |

**Rows added after ChatGPT's code review of Phase 3b (December 31)**

| # | Case | Expected |
|---|---|---|
| P3-137 | MotN reports a higher count and the journal can't be written | Run ends, alert, no call until the count is in the journal |
| P3-138 | Neither database can be written after a call, or the Worker dies | No call for an hour |
| P3-139 | Last follower leaves, MotN is switched off or stopped, or provisional and attested followers change right before a call | No call, unit given back |
| P3-140 | A different MotN season replaces a wrong match, and the wrong one disappears | The real season alerts; the wrong one isn't announced again if it turns up under its own number |
| P3-141 | First air year missing on either side | Availability unknown; no unit spent if TVMaze's is missing |
| P3-142 | New service beside a loss, the day's share is used up | No extra call; the offer waits a day |
| P3-143 | After a freeze: other shows report the same loss late; a service comes back and is lost again within 30 days | No freeze; a new freeze |
| P3-144 | Repeated key in a season, episode, offer or the services list | Reply refused |
| P3-145 | TVMaze has no first year yet, then adds one | Asked about within a day |
| P3-146 | A reply kills the Worker every time | That show waits longer each time, the others are looked up, alert |
| P3-147 | The reply after an unread one has no count, no answer, or no valid reset date | Alert, wait another hour. A valid count restores normal operation |
| P3-148 | A reply that stops MotN also has a higher count for this period | Count saved in both databases, then stopped |
| P3-149 | TVMaze marks the show invalid right before the call | No call, unit given back |
| P3-150 | Any one write beside a stop fails: count, missing-header count, unexplained-use counter, alert, resolving an alert, end of the unread mark, charging the unit | The stop is recorded, and nothing more is called |
| P3-151 | Writing the stop fails twice; or every time | Recorded at the third try; the reply counts as unread and no call is made |
| P3-152 | Restore after a higher count that only the lost database had | MotN stays off whatever the switch says, until the owner enters the dashboard's figure |
| P3-153 | Restore to before an automatic stop | Same |
| P3-154 | Every show becomes invalid right before the services list is fetched | No call, unit given back |
