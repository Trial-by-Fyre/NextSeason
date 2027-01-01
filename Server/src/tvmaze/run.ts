// One TVMaze run (#26 §2.3, §3): demand, calendar work from stored data, the
// update index, then show checks at one request a second for up to 90 seconds.

import { Breaker, acquireRunner, releaseRunner } from "../breaker";
import { guardedBatch, readAll, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import { CALENDAR_KIND, DETAIL_KIND, isWanted, syncDemand } from "../demand";
import { recordObservation, snapshotHash, type SemanticChange } from "../events";
import { errorCode, log } from "../log";
import { raiseAlert, resolveAlert } from "../ops";
import { RANDOM_TOKEN } from "../security/sql";
import {
  checkpointStatement, claimWork, completeWork, deferWork, failWork, readCheckpoint, type WorkItem,
} from "../work";
import { fetchDetail, fetchFirstEpisode, fetchIndex, type Failure, type Fetcher, type IndexPeriod, type Result } from "./client";
import {
  classifyCalendar, classifyDetail, lookupsNeeded, PRIORITY, type ClassifierState, type NextCheck, type Stored, type WorkReason,
} from "./classify";
import { DAY, HOUR, type Lookups, type ShowSnapshot } from "./seasons";

const PROVIDER = "tvmaze";
const RUN_MS = 90_000;
/** Longer than a run plus its last requests, so runs never overlap. */
const RUNNER_LEASE_MS = 4 * 60_000;
const PACE_MS = 1000;
const CALENDAR_LIMIT = 200;
const RETRY_AFTER_OUTAGE = 10 * 60_000;
const LAG_RETRY = 65 * 60_000;
const LAG_TRIES = 3;
const CONTROL_SHOWS = 20;
/** A premiere alert is based on a check, or an attempt, at most this old, and
 *  never from before its planned last check. On time, neither needs another. */
const ASKED_WITHIN = 30 * 60_000;
/** Slightly under a day, so a 404 waiting for its daily check isn't a cycle late. */
const FULL_INDEX_EVERY = 23 * HOUR;

export interface RunDeps {
  fetcher: Fetcher;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultDeps: RunDeps = {
  fetcher: (url, init) => fetch(url, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface RunSummary { requests: number; events: number; calendar: number; checked: number; skipped?: "busy" }

interface IndexCheckpoint {
  polledAt: number; controlAt: number; fullAt: number;
  /** After an unusable answer: not before this. polledAt stays, so the next
   *  poll still covers the gap. */
  retryAt?: number;
}
const INDEX_RETRY = 30 * 60_000;

export async function runTvmaze(db: D1Database, ctx: WriteContext, deps: RunDeps = defaultDeps): Promise<RunSummary> {
  if (!(await acquireRunner(db, ctx, PROVIDER, RUNNER_LEASE_MS))) return { requests: 0, events: 0, calendar: 0, checked: 0, skipped: "busy" };
  try {
    return await new Run(db, ctx, deps, await Breaker.load(db, ctx, PROVIDER)).execute();
  } finally {
    await releaseRunner(db, ctx, PROVIDER);
  }
}

class Run {
  private readonly summary: RunSummary = { requests: 0, events: 0, calendar: 0, checked: 0 };
  private readonly started: number;
  private lastRequest = -Infinity;
  private unexpected = 0;
  /** Shows asked about right before their alert, once per run. */
  private readonly askedFirst = new Set<number>();

  constructor(private db: D1Database, private ctx: WriteContext, private deps: RunDeps, private breaker: Breaker) {
    this.started = deps.now();
  }

  private timeLeft() { return this.deps.now() - this.started < RUN_MS; }

  async execute(): Promise<RunSummary> {
    await syncDemand(this.db, this.ctx);
    await this.calendar();
    await this.index();
    for (let turn = 1; this.timeLeft() && this.breaker.allows(this.deps.now()); turn++) {
      // Every fourth turn is kept for routine work, so none of it starves.
      const reserved = turn % 4 === 0;
      let [item] = await claimWork(this.db, this.ctx, DETAIL_KIND, 1, { reserve: reserved });
      if (!item && reserved) [item] = await claimWork(this.db, this.ctx, DETAIL_KIND, 1);
      if (!item) break;
      if (!(await this.isolated(item, () => this.check(item)))) break;
    }
    return this.summary;
  }

  /** One show's unexpected failure backs that show off and never ends the run
   *  for the others. Several in a row mean something wider: the run stops. */
  private async isolated(item: WorkItem, work: () => Promise<unknown>): Promise<boolean> {
    try {
      await work();
      this.unexpected = 0;
      return true;
    } catch (error) {
      log("tvmaze_item_failed", { kind: item.kind, code: errorCode(error) });
      // Throws too if the database itself is failing; then the lease expires.
      const state = await failWork(this.db, this.ctx, item.id, "internal");
      if (state === "parked") await raiseAlert(this.db, this.ctx, `work_parked:${item.kind}`, "warning");
      return ++this.unexpected < 3;
    }
  }

  /** Every request goes through here: pace, breaker and the request count. */
  private async request<T>(call: () => Promise<Result<T>>): Promise<Result<T>> {
    const wait = this.lastRequest + PACE_MS - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
    this.lastRequest = this.deps.now();
    this.summary.requests++;
    const result = await call();
    if (!result.ok && result.scope === "provider") await this.breaker.failure(this.deps.now(), result);
    else await this.breaker.success();
    return result;
  }

  private async load(showId: number): Promise<{ stored: Stored | null; seq: number | null; validation: string; checkedAt: number }> {
    const [row] = await readAll<{
      validation: string; snapshot_json: string | null; classifier_json: string; observed_version: number;
      last_validated_at: number | null; last_checked_at: number | null; write_seq: number | null;
    }>(this.ctx, this.db.prepare(
      `SELECT s.validation, p.snapshot_json, p.classifier_json, p.observed_version, p.last_validated_at, p.last_checked_at, p.write_seq
         FROM shows s LEFT JOIN provider_snapshots p ON p.show_id = s.id AND p.provider = '${PROVIDER}' AND p.scope = ''
        WHERE s.id = ?`,
    ).bind(showId));
    if (!row || row.snapshot_json === null) return { stored: null, seq: null, validation: row?.validation ?? "pending", checkedAt: 0 };
    return {
      validation: row.validation, seq: row.write_seq, checkedAt: row.last_checked_at ?? 0,
      stored: {
        snapshot: JSON.parse(row.snapshot_json) as ShowSnapshot,
        state: JSON.parse(row.classifier_json) as ClassifierState,
        version: row.observed_version, lastValidatedAt: row.last_validated_at ?? 0,
      },
    };
  }

  // ---------------------------------------------------------- calendar
  /** Needs no request, so an outage or a show's backoff never blocks it. Only a
   *  late premiere alert asks TVMaze first, if it can. */
  private async calendar(): Promise<void> {
    for (let done = 0; done < CALENDAR_LIMIT && this.timeLeft(); done++) {
      const [item] = await claimWork(this.db, this.ctx, CALENDAR_KIND, 1);
      if (!item || !(await this.isolated(item, () => this.advance(item)))) return;
    }
  }

  private async advance(item: WorkItem): Promise<void> {
    const { stored, seq, checkedAt } = await this.load(item.show_id);
    const now = this.deps.now();
    if (!stored || !(await isWanted(this.db, item.show_id))) return this.drop(item);
    const result = classifyCalendar(item.show_id, stored, now);
    if (result.lastCheckAt !== null &&
        (await this.askFirst(item.show_id, checkedAt < Math.max(result.lastCheckAt, now - ASKED_WITHIN)))) {
      // An accepted answer has rescheduled this item already, and this does
      // nothing. Otherwise the alert goes out from stored data.
      await deferWork(this.db, this.ctx, item.id, now);
      return;
    }
    if (result.changed) {
      const outcome = await recordObservation(this.db, this.ctx, {
        showId: item.show_id, provider: PROVIDER, observedVersion: stored.version, expectedSeq: seq, mode: "calendar",
        lease: { workItemId: item.id }, snapshot: { ...result.snapshot }, classifier: { ...result.state },
        complete: true, changes: result.changes,
        extra: (condition) => this.detections(condition, item.show_id, result.changes, "calendar", null, null),
      });
      if (!outcome.ok) {
        await deferWork(this.db, this.ctx, item.id, now); // another writer: look again
        return;
      }
      this.summary.events += outcome.newEvents;
    }
    await completeWork(this.db, this.ctx, item.id, result.nextAt);
    this.summary.calendar++;
  }

  /** The last check before an alert (§3.1), when a delayed run `missed` it. Any
   *  other check that is due goes first too. False if there is nothing to wait
   *  for: already asked, an outage or a backoff. */
  private async askFirst(showId: number, missed: boolean): Promise<boolean> {
    if (this.askedFirst.has(showId) || !this.breaker.allows(this.deps.now())) return false;
    this.askedFirst.add(showId);
    const [detail] = await claimWork(this.db, this.ctx, DETAIL_KIND, 1, { showId, evenIfNotDue: missed });
    if (!detail) return false;
    await this.isolated(detail, () => this.check(detail));
    return true;
  }

  private calendarStatement(condition: string, showId: number, dueAt: number): D1PreparedStatement {
    return this.db.prepare(
      `INSERT INTO work_items (id, kind, show_id, scope, due_at, state, created_at)
       SELECT ?1, '${CALENDAR_KIND}', ?2, '', ?3, 'idle', ${NOW_MS} WHERE ${condition}
       ON CONFLICT (kind, show_id, scope) DO UPDATE SET due_at = excluded.due_at,
         state = 'idle', lease_owner = NULL, lease_until = NULL, attempts = 0, backoff_until = NULL`,
    ).bind(crypto.randomUUID(), showId, dueAt);
  }

  private detections(
    condition: string, showId: number, changes: SemanticChange[], reason: string, providerTime: number | null, indexReported: true | null,
  ): D1PreparedStatement[] {
    return changes.map((change) => this.db.prepare(
      `INSERT INTO detection_log (show_id, provider, reason, kind, provider_time, detected_at, index_reported)
       SELECT ?, '${PROVIDER}', ?, ?, ?, ${NOW_MS}, ? WHERE ${condition}`,
    ).bind(showId, reason, change.kind, providerTime, indexReported === null ? null : Number(indexReported)));
  }

  private async drop(item: WorkItem): Promise<void> {
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `DELETE FROM work_items WHERE id = ? AND lease_owner = ? AND ${g.where}`,
    ).bind(item.id, this.ctx.owner)]);
  }

  // ------------------------------------------------------- update index
  private async index(): Promise<void> {
    const now = this.deps.now();
    const saved = await readCheckpoint<IndexCheckpoint>(this.db, "tvmaze_index");
    const last = saved ?? { polledAt: 0, controlAt: now, fullAt: 0 };
    if (now < (last.retryAt ?? 0)) return;
    delete last.retryAt;
    if (now - last.polledAt >= 3 * HOUR && this.breaker.allows(now)) {
      const gap = last.polledAt > 0 ? now - last.polledAt : 0; // 0: never polled, and every baseline is new
      const period: IndexPeriod = gap <= 20 * HOUR ? "day" : gap <= 6 * DAY ? "week" : gap <= 27 * DAY ? "month" : "all";
      const index = await this.request(() => fetchIndex(this.deps.fetcher, period));
      if (index.ok) {
        await this.queueHints(index.value, { ...last, polledAt: now, ...(period === "all" ? { fullAt: now } : {}) });
        if (period === "all") await this.settle404s(index.value);
        Object.assign(last, { polledAt: now }, period === "all" ? { fullAt: now } : {});
        await resolveAlert(this.db, this.ctx, "tvmaze_index_unusable");
      } else return this.indexFailed(index, last);
    } else if (now - last.polledAt >= 1.5 * HOUR && last.controlAt < last.polledAt) {
      await this.controlReads({ ...last, controlAt: now });
      last.controlAt = now;
    }
    // A 404 counts only if the show is also gone from the full index.
    if (now - last.fullAt < FULL_INDEX_EVERY || !this.breaker.allows(this.deps.now())) return;
    const waiting = await this.db.prepare(`SELECT 1 AS w FROM shows WHERE waiting_404_at IS NOT NULL LIMIT 1`).first();
    if (!waiting) return;
    const full = await this.request(() => fetchIndex(this.deps.fetcher, "all"));
    if (!full.ok) return this.indexFailed(full, last);
    await this.settle404s(full.value);
    await guardedBatch(this.db, this.ctx, (g) => [
      checkpointStatement(this.db, g.where, "tvmaze_index", { ...last, fullAt: this.deps.now() }),
    ]);
  }

  /** The breaker handles outages. An answer that can't be read (a format change)
   *  would otherwise quietly leave only daily reconciliation. */
  private async indexFailed(failure: Failure, last: IndexCheckpoint): Promise<void> {
    log("tvmaze_index_failed", { code: failure.code });
    if (failure.scope === "provider") return;
    await raiseAlert(this.db, this.ctx, "tvmaze_index_unusable", "warning");
    await guardedBatch(this.db, this.ctx, (g) => [
      checkpointStatement(this.db, g.where, "tvmaze_index", { ...last, retryAt: this.deps.now() + INDEX_RETRY }),
    ]);
  }

  /** Makes changed shows due and moves the index position, in one batch. */
  private async queueHints(index: Map<number, number>, checkpoint: IndexCheckpoint): Promise<void> {
    const rows = await readAll<{ id: string; show_id: number; version: number | null; wanted_version: number | null; wanted_tries: number }>(
      this.ctx, this.db.prepare(
        `SELECT w.id, w.show_id, p.observed_version AS version, w.wanted_version, w.wanted_tries FROM work_items w
           LEFT JOIN provider_snapshots p ON p.show_id = w.show_id AND p.provider = '${PROVIDER}' AND p.scope = ''
          WHERE w.kind = '${DETAIL_KIND}'`,
      ));
    const hints: { id: string; v: number }[] = [];
    for (const row of rows) {
      const v = index.get(row.show_id);
      if (v === undefined || row.version === null || v <= row.version) continue;
      // Given up on this version already: reconciliation picks it up.
      if (row.wanted_version !== null && v <= row.wanted_version && row.wanted_tries >= LAG_TRIES) continue;
      hints.push({ id: row.id, v });
    }
    const open = await readAll<{ id: number; show_id: number; provider_time: number }>(this.ctx, this.db.prepare(
      `SELECT id, show_id, provider_time FROM detection_log
        WHERE provider = '${PROVIDER}' AND index_reported IS NULL AND provider_time IS NOT NULL LIMIT 200`,
    ));
    await guardedBatch(this.db, this.ctx, (g) => [
      this.db.prepare(
        `UPDATE work_items SET
           wanted_tries = CASE WHEN wanted_version IS h.v THEN wanted_tries ELSE 0 END,
           wanted_version = MAX(COALESCE(wanted_version, 0), h.v),
           due_at = CASE WHEN state = 'leased' THEN due_at ELSE MAX(MIN(due_at, ${NOW_MS}), COALESCE(backoff_until, 0)) END,
           requested_due_at = CASE WHEN state = 'leased' THEN ${NOW_MS} ELSE requested_due_at END,
           reason = CASE WHEN priority > ${PRIORITY.index} THEN reason ELSE 'index' END,
           priority = MAX(priority, ${PRIORITY.index})
          FROM (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.v') AS v FROM json_each(?1)) AS h
         WHERE work_items.id = h.id AND ${g.where}`,
      ).bind(JSON.stringify(hints)),
      // Changes found another way are an index miss only if this poll doesn't
      // report them either.
      ...open.map((row) => this.db.prepare(`UPDATE detection_log SET index_reported = ?1 WHERE id = ?2 AND ${g.where}`)
        .bind(Number((index.get(row.show_id) ?? 0) * 1000 >= row.provider_time), row.id)),
      checkpointStatement(this.db, g.where, "tvmaze_index", checkpoint),
    ]);
  }

  /** Direct reads halfway between index polls, to measure what the index misses. */
  private async controlReads(checkpoint: IndexCheckpoint): Promise<void> {
    await guardedBatch(this.db, this.ctx, (g) => [
      this.db.prepare(
        `UPDATE work_items SET due_at = ${NOW_MS}, priority = MAX(priority, ${PRIORITY.control}), reason = 'control'
          WHERE id IN (SELECT id FROM work_items WHERE kind = '${DETAIL_KIND}' AND state = 'idle' AND due_at > ${NOW_MS}
                         AND COALESCE(backoff_until, 0) <= ${NOW_MS} ORDER BY random() LIMIT ${CONTROL_SHOWS}) AND ${g.where}`,
      ),
      checkpointStatement(this.db, g.where, "tvmaze_index", checkpoint),
    ]);
  }

  // ------------------------------------------------------- show checks
  private async check(item: WorkItem): Promise<void> {
    const { db, ctx, deps } = this;
    const showId = item.show_id;
    if (!(await isWanted(db, showId))) return this.drop(item); // last look before the request
    const detail = await this.request(() => fetchDetail(deps.fetcher, showId));
    const before = await this.load(showId);
    if (!detail.ok) {
      await recordObservation(db, ctx, {
        showId, provider: PROVIDER, observedVersion: 0, expectedSeq: before.seq, complete: false,
        errorCode: detail.code, lease: { workItemId: item.id },
      });
      const now = deps.now();
      if (detail.scope === "provider") {
        await deferWork(db, ctx, item.id, Math.max(now, this.breaker.openUntil ?? 0) + RETRY_AFTER_OUTAGE);
      } else if (detail.code === "not_found") {
        await this.note404(showId);
        await deferWork(db, ctx, item.id, now + (before.validation === "invalid" ? 7 * DAY : DAY + 10 * 60_000));
      } else if (detail.code === "identity") {
        // Merged into another show: nothing is applied, and the server never
        // remaps, because the phone's Watchlist decides (§3.4).
        await raiseAlert(db, ctx, `tvmaze_identity:${showId}`, "warning");
        await deferWork(db, ctx, item.id, now + DAY);
      } else if ((await failWork(db, ctx, item.id, detail.code)) === "parked") {
        await raiseAlert(db, ctx, `work_parked:${DETAIL_KIND}`, "warning");
      }
      return;
    }

    const lookups: Lookups = {};
    for (const season of lookupsNeeded(before.stored, detail.value, deps.now())) {
      if (!this.breaker.allows(deps.now())) break;
      // Demand and time are looked at before every request, not once per show.
      if (!(await isWanted(db, showId))) return this.drop(item);
      if (!this.timeLeft()) {
        await deferWork(db, ctx, item.id, deps.now()); // the next run starts this check over
        return;
      }
      const first = await this.request(() => fetchFirstEpisode(deps.fetcher, showId, season));
      // Without an answer, the first episode already known stays, but isn't
      // called validated.
      if (first.ok) lookups[season] = first.value;
      else log("tvmaze_first_episode_failed", { code: first.code });
    }

    const result = classifyDetail({
      showId, stored: before.stored, detail: detail.value, fingerprint: await snapshotHash({ ...detail.value }),
      lookups, now: deps.now(),
    });
    const version = detail.value.updated;
    const common = {
      showId, provider: PROVIDER, observedVersion: version, expectedSeq: before.seq, complete: true,
      classifier: { ...result.state }, lease: { workItemId: item.id },
    };
    const outcome = result.mode === "held"
      ? await recordObservation(db, ctx, { ...common, mode: "held", errorCode: result.errorCode })
      : await recordObservation(db, ctx, {
          ...common, mode: result.mode, ...(result.validated ? {} : { unverified: "first_episode_unverified" as const }), snapshot: { ...result.snapshot }, changes: result.changes,
          extra: (condition) => [
            this.calendarStatement(condition, showId, result.calendarAt),
            ...this.validated(condition, showId),
            ...this.detections(condition, showId, result.changes, item.reason ?? "reconcile", version * 1000,
              item.wanted_version !== null && item.wanted_version >= version ? true : null),
          ],
        });
    if (!outcome.ok) {
      if (outcome.reason === "conflict") await deferWork(db, ctx, item.id, deps.now());
      return;
    }
    if (!outcome.accepted && result.mode !== "held") {
      // Refused for its size (§2.3): last good data stays.
      await raiseAlert(db, ctx, `snapshot_refused:${showId}`, "warning");
      await failWork(db, ctx, item.id, "snapshot_too_large");
      return;
    }
    this.summary.checked++;
    this.summary.events += outcome.newEvents;
    await this.finish(item, version, result.next);
  }

  private async finish(item: WorkItem, version: number, planned: NextCheck): Promise<void> {
    let next = planned;
    let wantedVersion = item.wanted_version;
    let tries = 0;
    if (wantedVersion !== null && version >= wantedVersion) wantedVersion = null;
    else if (wantedVersion !== null) {
      // Older than the index promised: TVMaze's cache is behind (§3.1).
      tries = item.wanted_tries + 1;
      const retryAt = this.deps.now() + LAG_RETRY;
      if (tries < LAG_TRIES && retryAt < next.dueAt) next = { dueAt: retryAt, reason: "index" };
      else if (tries === LAG_TRIES) log("tvmaze_index_lag", { provider: PROVIDER, attempt: tries });
    }
    await completeWork(this.db, this.ctx, item.id, next.dueAt, undefined, {
      priority: PRIORITY[next.reason], reason: next.reason satisfies WorkReason,
      wantedVersion, wantedTries: tries, claimedVersion: item.wanted_version,
    });
  }

  // ----------------------------------------------- validity (§3.4)
  /** A good answer makes the show valid. If it was invalid, its followers are
   *  projected again. */
  private validated(condition: string, showId: number): D1PreparedStatement[] {
    return [
      this.reproject(`${condition} AND EXISTS (SELECT 1 FROM shows WHERE id = ${showId} AND validation = 'invalid')`, showId),
      this.db.prepare(
        `UPDATE shows SET validation = 'valid', validated_at = ${NOW_MS}, definitive_404s = 0, first_404_at = NULL, waiting_404_at = NULL
          WHERE id = ? AND (validation <> 'valid' OR waiting_404_at IS NOT NULL OR definitive_404s > 0) AND ${condition}`,
      ).bind(showId),
    ];
  }

  private reproject(condition: string, showId: number): D1PreparedStatement {
    return this.db.prepare(
      `UPDATE installations SET projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
        WHERE id IN (SELECT installation_id FROM watchlist_associations WHERE show_id = ? AND eligible = 1) AND ${condition}`,
    ).bind(showId);
  }

  private async note404(showId: number): Promise<void> {
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE shows SET waiting_404_at = ${NOW_MS} WHERE id = ? AND validation <> 'invalid' AND ${g.where}`,
    ).bind(showId)]);
  }

  /** Two definitive 404s at least 24 hours apart make a show invalid. Its last
   *  good data stays and no event is created. */
  private async settle404s(index: Map<number, number>): Promise<void> {
    if (index.size === 0) return; // an empty full index proves nothing
    const waiting = await readAll<{ id: number; first_404_at: number | null }>(this.ctx, this.db.prepare(
      `SELECT id, first_404_at FROM shows WHERE waiting_404_at IS NOT NULL ORDER BY waiting_404_at LIMIT 500`,
    ));
    const now = this.deps.now();
    for (const show of waiting) {
      const listed = index.has(show.id);
      const invalid = !listed && show.first_404_at !== null && now - show.first_404_at >= DAY;
      await guardedBatch(this.db, this.ctx, (g) => [
        this.db.prepare(
          `UPDATE shows SET waiting_404_at = NULL, first_404_at = ?1, definitive_404s = ?2,
             validation = CASE WHEN ?3 = 1 THEN 'invalid' ELSE validation END
            WHERE id = ?4 AND ${g.where}`,
        ).bind(listed ? null : show.first_404_at ?? now, listed ? 0 : invalid ? 2 : 1, invalid ? 1 : 0, show.id),
        ...(invalid ? [this.reproject(g.where, show.id)] : []),
      ]);
    }
  }
}
