# TVMaze incremental monitoring investigation

NextSeason · December 7, 2026 · [Issue #18](https://github.com/Trial-by-Fyre/NextSeason/issues/18)

## Executive summary

**Advance to a longitudinal shadow test.** TVMaze's daily update index is small enough to poll centrally, and one embedded detail request supplies the inputs NextSeason already uses to calculate season status. A three-hour index poll could support the six-hour detection target for upstream changes that reliably surface in the index and detail endpoints. A single capture showed a disagreement between index variants and cannot establish coverage or latency. Use the index to select detail fetches, keep a separate path for calendar transitions and pending confirmations, and test daily reconciliation as a recovery measure. Hosting and cadence remain open. This follows the [roadmap decisions in #15](https://github.com/Trial-by-Fyre/NextSeason/issues/15#issuecomment-6988346921) and the [December 7 architecture record](https://github.com/Trial-by-Fyre/NextSeason/issues/18#issuecomment-7497480114). MotN remains the source for regional streaming availability.

## Documented behavior

- `/updates/shows` returns each show's latest update time. The JSON object maps stringified TVMaze IDs to Unix seconds. TVMaze documents rolling day (24-hour), week and month filters. The documented interface has no arbitrary lower bound or event cursor. An entry gives no changed fields, prior values, individual edits or deletion marker.
- TVMaze says that an edit to a direct or indirect child marks the parent show updated. Its examples include episode creation, deletion and edits, as well as episode gallery edits. This covers episode edits such as airdate changes in principle. It also explains why unrelated edits can trigger detail fetches. Season creation, season premiere edits, derived-date changes and show-status edits were not individually observed in this probe. Confirm their propagation and timing against natural changes.
- `/shows/:id` supports embedding. The app requests both `seasons` and `nextepisode` in one call. `/shows/:id/episodes` exposes the standard episode list, excluding specials by default. A season's episodes can be fetched separately when premiere evidence needs checking.
- TVMaze documents up to an hour for site edits to reach the API cache and at least 20 calls per 10 seconds per IP under normal conditions. Temporary stricter limits and 429 responses are possible. Pace requests, back off on 429s, and reuse or close connections. Bypassing the app's cache leaves TVMaze's caching in effect. Carry forward TVMaze's attribution and ShareAlike requirements. [Show updates](https://www.tvmaze.com/api#show-updates) · [Embedding](https://www.tvmaze.com/api#embedding) · [Episodes](https://www.tvmaze.com/api#show-episode-list) · [Caching, rate limits and licensing](https://www.tvmaze.com/api#caching)

## Live observations

Public GETs only, sampled around 3:09 p.m. Pacific on December 7. Counts and sizes are from decoded JSON bodies. Compressed transfer sizes and cache response headers were outside the capture.

| Index | Entries | Decoded bytes |
| --- | ---: | ---: |
| `/updates/shows?since=day` | 501 | 9,433 |
| `/updates/shows` | 91,907 | 1,735,774 |

| TVMaze show | Episode or season evidence in one detail response | Daily index vs. detail `updated` |
| --- | --- | --- |
| The Simpsons (83, US) | S38 airing, next S38E11 dated Dec 13 | Same, `1796605411` |
| I'm a Celebrity, Get Me Out of Here! (849, UK) | S26 airing, next entry Dec 9 with a null episode number | Same, `1796683325` |
| Murdoch Mysteries (593, Canada) | Running, between listed broadcasts at capture. S20 lists Oct 5–Nov 23, with no next-episode embed | Same, `1796630679` |
| Ted Lasso (44458) | Returning with an undated S5 row | Absent from day, full index and detail both `1795732732` |
| Father Brown (3156, UK) | Running with latest listed S13 ended Jan 9 and no later season or next episode in this response | Absent from day, full index and detail both `1767982842` |
| Modern Family (80, US) | Ended, S11 end Apr 8, 2020 | Absent from day, full index and detail both `1788868742` |
| Then Came Bronson (17178, US) | Ended, final season date Apr 1, 1970 | Same, `1796684409`. Full index returned `1629620231` |

The daily fragment `{"593":1796630679,"17178":1796684409}` shows the response shape. The older full-index value for *Then Came Bronson* shows that variants can disagree at capture. The cause, duration and prevalence are unknown. Its daily timestamp is much newer than its finale, and the response exposes no reason for the edit. Presence in the index is therefore insufficient to establish a meaningful season change, even for a long-ended show.

`/seasons/200751/episodes` returned eight *Murdoch Mysteries* S20 episodes in a separate 6,178-byte response. The first and last episode airdates matched the season dates. The two episode records had `airdate` and `airstamp` but no `updated` field, so their airing times cannot measure edit-to-index latency. The sampled show details in the table ranged from 1.6 to 24.1 kB decoded. The sample confirms useful fields and current ID matching. It cannot establish which edit caused a timestamp to change, or how consistently future changes will surface.

To reproduce, use a descriptive User-Agent and make requests sequentially. Save both index bodies and the matching detail bodies to compare timestamps within the same capture. For a latency study, also save HTTP response headers and record request times.

```sh
agent='NextSeason-TVmaze-investigation/1.0'
base='https://api.tvmaze.com'
curl -fsS --compressed -A "$agent" "$base/updates/shows?since=day" -o day.json
curl -fsS --compressed -A "$agent" "$base/updates/shows" -o all.json
for id in 83 849 593 44458 3156 80 17178; do
  curl -fsS --compressed -A "$agent" \
    "$base/shows/$id?embed%5B%5D=seasons&embed%5B%5D=nextepisode" -o "show-$id.json"
  sleep 1
done
curl -fsS --compressed -A "$agent" "$base/seasons/200751/episodes" -o season-200751.json
wc -c day.json all.json
jq 'length' day.json all.json
jq -s '.[1] as $s | [$s.id, .[0][($s.id|tostring)], $s.updated, $s._embedded]' day.json show-593.json
```

## Existing NextSeason behavior

- **Identity.** [SearchViewModel](../../NextSeason/Features/Search/SearchViewModel.swift) filters guest TheTVDB hits through the bundled SQLite mapping. Resolution prefers the mapped TVMaze ID and falls back to TVMaze's TheTVDB-ID lookup when there is no mapping in an attempted resolve or the mapped show returns 404. If resolution fails, the normal flow cannot save a TheTVDB-only Watchlist entry. [TrackedShow](../../NextSeason/Models/Domain/TrackedShow.swift) and its [SwiftData entity](../../NextSeason/Persistence/TrackedShowEntity.swift) use TVMaze's show ID. A previously saved ID that returns 404 is kept and marked stale. The app has no TheTVDB monitoring fallback. [Mapping guide](../../Scripts/README.md#show-id-mapping)
- **Comparison.** [TVMazeClient](../../NextSeason/Services/TVMazeClient.swift) already decodes the index and fetches embedded detail. [NextSeasonCalculator](../../NextSeason/Services/NextSeasonCalculator.swift) uses show status, numbered seasons and UTC premiere/end days, with next episode season, number and airdate as fallback evidence. It ignores season zero and uses episode 1 for premiere evidence from the next-episode pointer. [StatusChangeDetector](../../NextSeason/Services/StatusChangeDetector.swift) compares derived states and includes season and premiere date in signatures where applicable. New airing states, scheduled changes and some returning or ended transitions qualify. Date-backed changes can notify immediately while softer changes need a second observation. The pure calculation, comparison rules and existing test fixtures are candidates for parity checks. The local delivery state is tied to `TrackedShow` and should remain separate from a durable backend event record and APNs submission.
- **Refresh.** [WatchlistRefreshService](../../NextSeason/Services/WatchlistRefreshService.swift) already compares index timestamps to saved `sourceUpdatedAt`, selects wider windows after gaps, and advances coverage with a one-hour overlap only after checking saved rows. It also fetches selected calendar-sensitive, pending and catch-up rows without a newer index timestamp. It skips paused rows, rejects older details, retains state on transient failure and marks a 404 stale. The app's DTO mapping collapses missing embedded seasons to an empty array. For backend alerts, distinguish incomplete evidence from a verified empty list before replacing a baseline. [DTO mapping](../../NextSeason/Models/Mapping/ShowData+Domain.swift)

## Candidate design and recovery

1. Poll the daily index every three hours and intersect IDs with the distinct tracked-show set. Compare with each show's last applied provider timestamp. Baseline new tracked shows from fresh details without generating historical alerts. Store the run time and the newest observed index timestamp per matched show. Fetch one embedded detail per work item. If details trail the index, leave the work pending and retry after cache propagation. If equal timestamps carry different detail on reconciliation, compare normalized evidence and treat suspicious regressions as corrections to verify.
2. Keep a last known good snapshot with show status, numbered season IDs and premiere/end dates, next-episode evidence, a derived status/signature, provider timestamp, last successful observation and health. Keep pending confirmation and retry work durable. Re-evaluate stored date-backed state at calendar boundaries even if the index is quiet, and schedule independent confirmation reads for soft changes. Persist an accepted transition and its deduplication key atomically with the baseline update, then hand the durable event to notification processing.
3. Spread daily full reconciliation across the day, bypassing index selection. Coalesce a reconciliation fetch with index-triggered work when one fresh detail satisfies both. Preserve the known state on timeout, 429, partial payload, missing index entry or 404. Recheck a missing record and investigate provider merges or identity remapping before changing its coverage status. Keep failures visible, use bounded retries with backoff and jitter, and alert on stale coverage or queue age.
4. Overlap rolling windows and retain pending work when runs fail. When the day window no longer covers a gap, try week/month or the full index for hints and prioritize direct reconciliation. Keep coverage progress from advancing past unrecorded work. An index and later snapshot can recover current state, while intermediate edits that change and revert between observations may be unrecoverable.

A healthy three-hour schedule gives up to three hours of polling wait from API visibility. If one separately cached response trails the other by roughly the documented cache hour, that leaves roughly two hours for queueing, fetches and durable recording under the six-hour target. This is a planning budget. Cache skew, a missed run, an index miss or a confirmation read can consume it. Site-to-API publication lag and APNs delivery are separate measurements. Daily reconciliation alone can take about a day plus retry time to uncover a missed signal.

## Request volume and storage

Illustrative 1,000-user cases assume two active tracked shows per user in the first two rows and four in the last, with the indicated fraction of all Watchlist slots representing distinct shows. Daily requests are `8 index polls + N reconciliation fetches + p × N changed-show detail fetches`. Here `p` is the number of timestamp-triggered reads per show per day, illustrated with at most one per changed show. Repeated edits, confirmation reads, baselines, retries and recovery add traffic. Coalescing can reduce it. The sample does not establish `p` for actual Watchlists.

| Tracking slots × distinct share | Shows | No changes day / 30 days | 5% changed day / 30 days | 20% changed day / 30 days | 50% changed day / 30 days |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2,000 × 30% | 600 | 608 / 18,240 | 638 / 19,140 | 728 / 21,840 | 908 / 27,240 |
| 2,000 × 75% | 1,500 | 1,508 / 45,240 | 1,583 / 47,490 | 1,808 / 54,240 | 2,258 / 67,740 |
| 4,000 × 75% | 3,000 | 3,008 / 90,240 | 3,158 / 94,740 | 3,608 / 108,240 | 4,508 / 135,240 |

At the 3,000-show, 20% case the average is roughly 2.5 calls/minute. A concentrated burst is the concern. At one detail call per second, a 3,000-show sweep would take 50 minutes before retries. Spread reconciliation and give changed shows priority within a shared per-egress request budget. Eight daily-index polls at the sampled size would transfer about 75 kB of decoded JSON per day. Store matched IDs only. An illustrative 1–5 kB normalized snapshot per show is 0.6–15 MB across these cases, before database overhead, Watchlist links and event history. Measure serializations and event retention separately.

## Open questions and recommendation

- **Validate before adoption.** In a bounded shadow run with no user pushes, independently poll detail for a small control set across natural announcements, premiere-date changes, episode additions and corrections, finales and show-status changes. Preserve observation times, provider timestamps, response headers and normalized diffs. Compare control reads with the candidate schedule. Measure detection lag from first observed API visibility with the control sampling interval stated. Record discrepancies across index variants, candidate reads per tracked show, false alert candidates, time-only transitions and missed index signals. Exercise 404, outages, cache skew and equal timestamps in replay fixtures. A small sample may need to run longer to see rare changes.
- **TheTVDB follow-up.** Keep its existing search role. Evaluate it separately as corroboration or coverage for gaps in TVMaze. Verify how its `/updates` reports series, seasons and episodes and how child updates resolve to their parent. Check window/replay and deletion coverage, stable cross-provider IDs and season ordering, disagreement handling, and whether NextSeason's license and API limits permit centralized polling, caching and notification use. The current app has no TheTVDB-only Watchlist path. [TheTVDB API](https://thetvdb.github.io/v4-api/#/Updates/updates) · [API licensing](https://thetvdb.com/api-information)

The update index merits further testing as the primary **fetch trigger** for TVMaze metadata. Decide adoption after measuring missed signals and detection lag alongside independent detail reads. Keep daily reconciliation and the three-hour poll as candidates pending that evidence.

Recorded by Codex.
