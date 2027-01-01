// One MotN run (#26 §4): plan, the services list, at most three lookups, then
// the removals that all of them together allow. One runner, one lookup at a time.

import { Breaker, acquireRunner, releaseRunner } from "../breaker";
import type { Flags } from "../config";
import { guardedBatch, readAll, type WriteContext } from "../db/guarded";
import { NOW_MS } from "../db/sql";
import { isWanted, LIVE, normalSql, wantedSql } from "../demand";
import { recordObservation, type SemanticChange } from "../events";
import { errorCode, log } from "../log";
import { quietly, raiseAlert, resolveAlert } from "../ops";
import { BOUNDARY_BLACKOUT_MS, commit, markDispatched, monthlyPeriod, motnPolicy, release, reserve, UNCONFIRMED_TRIES, type Period } from "../quota";
import { fetchEpisodes, type Fetcher } from "../tvmaze/client";
import { DAY, HOUR, premiereOf, startOf, type ShowSnapshot } from "../tvmaze/seasons";
import { checkpointStatement, readCheckpoint } from "../work";
import {
  classify, listed, presence, serviceOf, settle, type Alias, type Confirmed, type MotnSnapshot, type MotnState, type ServiceList, type Stored,
} from "./classify";
import { fetchServices, fetchShow, type MotnResult, type MotnShow } from "./client";
import { tvSeasons } from "./match";
import { MAX_STRETCH, planShow, type Plan } from "./plan";
import { applyHeaders, readAllowance, START_BLACKOUT_MS, STOPPED } from "./quota";

const PROVIDER = "motn";
/** No new lookup starts after this; one may take over a minute. */
const RUN_MS = 3 * 60_000;
const RUNNER_LEASE_MS = 8 * 60_000;
const LOOKUPS_PER_RUN = 3;
const STALE_MS = 48 * HOUR;
const LIST_EVERY = 7 * DAY;
const FREEZE_MS = 14 * DAY;
const PROBE_EVERY = 2 * HOUR;
/** Episode lists asked of TVMaze in one run, which also serves the main poller. */
const EPISODE_LISTS_PER_RUN = 6;
const TVMAZE_RETRY = HOUR / 2;
/** Shows planned again, or settled, in one run: D1 allows 1,000 queries. */
const PLANS_PER_RUN = 100;
const SETTLED_PER_RUN = 50;

export interface MotnDeps { fetcher: Fetcher; now: () => number }
export const defaultMotnDeps: MotnDeps = { fetcher: (url, init) => fetch(url, init), now: () => Date.now() };

export interface MotnSummary {
  requests: number; lookups: number; events: number; removed: number;
  skipped?: "busy" | "no_key" | "not_active" | "blackout" | "outage";
}

interface ShowRow {
  show_id: number; lookup_id: string | null; motn_id: string | null; status: string; interval_ms: number; premiere_at: number | null;
  due_at: number | null; asked_at: number | null; attempts: number; unanswered: number; backoff_until: number | null; validated: number | null;
  newest_follower: number | null; normal: number | null;
}
interface Loaded { tv: ShowSnapshot; revision: number; stored: Stored | null; seq: number | null; validated: number | null; demand: Set<string>; monitoredSince: number | null; provisional: boolean }

export async function runMotn(
  dbs: { db: D1Database; journal: D1Database }, ctx: WriteContext, flags: Flags, key: string | undefined, deps: MotnDeps = defaultMotnDeps,
): Promise<MotnSummary> {
  const nothing = { requests: 0, lookups: 0, events: 0, removed: 0 };
  if (!key) {
    await raiseAlert(dbs.db, ctx, "motn_key_missing", "warning");
    return { ...nothing, skipped: "no_key" };
  }
  if (!(await acquireRunner(dbs.db, ctx, PROVIDER, RUNNER_LEASE_MS))) return { ...nothing, skipped: "busy" };
  try {
    const state = await dbs.db.prepare(`SELECT activated_at, stopped_reason FROM provider_state WHERE provider = '${PROVIDER}'`)
      .first<{ activated_at: number | null; stopped_reason: string | null }>();
    // The alert may have failed when the calls were stopped.
    if (state?.activated_at && state.stopped_reason) await alertOnce(dbs.db, ctx, STOPPED(state.stopped_reason), "critical");
    if (!state?.activated_at || state.stopped_reason) return { ...nothing, skipped: "not_active" };
    return await new Run(dbs, ctx, flags, key, deps, state.activated_at, await Breaker.load(dbs.db, ctx, PROVIDER)).execute();
  } finally {
    await releaseRunner(dbs.db, ctx, PROVIDER);
  }
}

/** Somebody wants the show and TVMaze has it. `wantedSql` alone also lets
 *  invalid shows through, for TVMaze's weekly recheck. */
const askableSql = (showId: string) =>
  `(EXISTS (SELECT 1 FROM shows v WHERE v.id = ${showId} AND v.validation = 'valid') AND ${wantedSql(showId)})`;

async function alertOnce(db: D1Database, ctx: WriteContext, key: string, severity: "warning" | "critical"): Promise<void> {
  const open = await db.prepare(`SELECT 1 AS o FROM alerts WHERE key = ? AND state = 'open'`).bind(key).first();
  if (!open) await raiseAlert(db, ctx, key, severity);
}

/** A call wasn't made, or nothing more may be asked in this run. */
type Refused = { refused: "stop" | "skip" };

class Run {
  private readonly summary: MotnSummary = { requests: 0, lookups: 0, events: 0, removed: 0 };
  private readonly started: number;
  private readonly db: D1Database;
  private readonly period: Period;
  private services: ServiceList = { fetchedAt: null, seen: new Map() };
  private aliases: Alias[] = [];

  constructor(
    private dbs: { db: D1Database; journal: D1Database }, private ctx: WriteContext, private flags: Flags,
    private key: string, private deps: MotnDeps, private activatedAt: number, private breaker: Breaker,
  ) {
    this.db = dbs.db;
    this.started = deps.now();
    this.period = monthlyPeriod(this.started, flags.motnCycleAnchorDay);
  }

  async execute(): Promise<MotnSummary> {
    await this.sync();
    this.services = await this.loadServices();
    this.aliases = (await readAll<{ country: string; old_service: string; new_service: string; approved: number }>(this.ctx,
      this.db.prepare(`SELECT country, old_service, new_service, approved FROM motn_aliases`)))
      .map((a) => ({ country: a.country, old: a.old_service, new: a.new_service, approved: a.approved === 1 }));
    if (this.started < this.period.startsAt + START_BLACKOUT_MS || this.started >= this.period.endsAt - BOUNDARY_BLACKOUT_MS) this.summary.skipped = "blackout";
    else if (!this.breaker.allows(this.started)) this.summary.skipped = "outage";
    else await this.ask();
    await this.settleRemovals();
    return this.summary;
  }

  // ------------------------------------------------------------- planning
  /** Keeps one row per show somebody follows, with its next useful moment. */
  private async sync(): Promise<void> {
    const { db, ctx } = this;
    const lookup = `COALESCE((SELECT lookup_id FROM motn_show_matches m WHERE m.show_id = p.show_id), json_extract(p.snapshot_json, '$.imdb'))`;
    const recent = `CASE WHEN o.last_validated_at > ${NOW_MS} - ${DAY} THEN o.last_validated_at END`;
    await guardedBatch(db, ctx, (g) => [
      db.prepare(`DELETE FROM motn_shows WHERE NOT ${wantedSql("motn_shows.show_id")} AND ${g.where}`),
      db.prepare(`DELETE FROM motn_presence WHERE show_id NOT IN (SELECT show_id FROM motn_shows) AND ${g.where}`),
      db.prepare(
        // A show that comes back within a day starts from its last answer.
        `INSERT INTO motn_shows (show_id, interval_ms, planned_at, lookup_id, status, motn_id, asked_at, first_asked_at)
         SELECT p.show_id, ${DAY}, 0, ${lookup}, CASE WHEN o.show_id IS NULL THEN 'new' ELSE 'ok' END,
                json_extract(o.snapshot_json, '$.motnId'), ${recent}, ${recent}
           FROM provider_snapshots p
           LEFT JOIN provider_snapshots o ON o.show_id = p.show_id AND o.provider = '${PROVIDER}' AND o.scope = ''
          WHERE p.provider = 'tvmaze' AND p.scope = '' AND ${wantedSql("p.show_id")} AND ${g.where}
         ON CONFLICT (show_id) DO NOTHING`,
      ),
      // Another ID means another show: ask about it like a new one.
      db.prepare(
        `UPDATE motn_shows SET lookup_id = n.id, status = 'new', motn_id = NULL, attempts = 0, unanswered = 0, backoff_until = NULL, asked_at = NULL
          FROM (SELECT p.show_id, ${lookup} AS id FROM provider_snapshots p WHERE p.provider = 'tvmaze' AND p.scope = '') AS n
          WHERE n.show_id = motn_shows.show_id AND motn_shows.lookup_id IS NOT n.id AND ${g.where}`,
      ),
    ]);
    const stale = await readAll<{ show_id: number; status: string; asked_at: number | null }>(ctx, db.prepare(
      `SELECT m.show_id, m.status, m.asked_at FROM motn_shows m JOIN provider_snapshots p
          ON p.show_id = m.show_id AND p.provider = 'tvmaze' AND p.scope = ''
        WHERE m.tv_revision IS NOT p.revision OR m.planned_at < ?1
        ORDER BY m.tv_revision IS p.revision, m.planned_at LIMIT ${PLANS_PER_RUN}`,
    ).bind(this.started - DAY));
    for (const row of stale) {
      const loaded = await this.load(row.show_id);
      if (!loaded) continue;
      const plan = planShow(loaded.tv, loaded.stored, row.status === "ok" || row.status === "new", loaded.demand, row.asked_at, this.started);
      await guardedBatch(db, ctx, (g) => [db.prepare(
        // An owner action's request to look again stays.
        `UPDATE motn_shows SET interval_ms = ?2, premiere_at = ?3, tv_revision = ?4, planned_at = ?5,
           due_at = CASE WHEN due_at > COALESCE(asked_at, 0) AND due_at <= ?5 THEN due_at ELSE ?6 END WHERE show_id = ?1 AND ${g.where}`,
      ).bind(row.show_id, plan.interval, plan.premiereAt, loaded.revision, this.started, plan.dueAt)]);
    }
  }

  private async load(showId: number): Promise<Loaded | null> {
    const rows = await readAll<{ provider: string; snapshot_json: string; classifier_json: string; revision: number; write_seq: number; last_validated_at: number | null }>(
      this.ctx, this.db.prepare(
        `SELECT provider, snapshot_json, classifier_json, revision, write_seq, last_validated_at FROM provider_snapshots WHERE show_id = ? AND scope = ''`,
      ).bind(showId));
    const tv = rows.find((r) => r.provider === "tvmaze");
    if (!tv) return null;
    const own = rows.find((r) => r.provider === PROVIDER);
    const people = await readAll<{ country: string | null; since: number | null; normal: number }>(this.ctx, this.db.prepare(
      `SELECT i.country, MIN(a.monitored_since) AS since, MAX(i.status = 'active') AS normal
         FROM watchlist_associations a JOIN installations i ON i.id = a.installation_id
        WHERE a.show_id = ? AND a.effective_monitoring = 1 AND ${LIVE} GROUP BY i.country`,
    ).bind(showId));
    const since = people.flatMap((p) => (p.since === null ? [] : [p.since]));
    return {
      tv: JSON.parse(tv.snapshot_json) as ShowSnapshot, revision: tv.revision, seq: own?.write_seq ?? null, validated: own?.last_validated_at ?? null,
      stored: own ? { snapshot: JSON.parse(own.snapshot_json) as MotnSnapshot, state: JSON.parse(own.classifier_json) as MotnState } : null,
      demand: new Set(people.flatMap((p) => (p.country ? [p.country] : []))),
      monitoredSince: since.length ? Math.min(...since) : null,
      provisional: !people.some((p) => p.normal === 1),
    };
  }

  // ------------------------------------------------------------ asking
  private async ask(): Promise<void> {
    const now = this.started;
    const rows = await readAll<ShowRow>(this.ctx, this.db.prepare(
      `SELECT m.*, p.last_validated_at AS validated,
              (SELECT MAX(a.monitored_since) FROM watchlist_associations a JOIN installations i ON i.id = a.installation_id
                WHERE a.show_id = m.show_id AND a.effective_monitoring = 1 AND ${LIVE}) AS newest_follower,
              (SELECT MAX(i.status = 'active') FROM watchlist_associations a JOIN installations i ON i.id = a.installation_id
                WHERE a.show_id = m.show_id AND a.effective_monitoring = 1 AND ${LIVE}) AS normal FROM motn_shows m JOIN provider_snapshots p
          ON p.show_id = m.show_id AND p.provider = 'tvmaze' AND p.scope = '' JOIN shows s ON s.id = m.show_id
        WHERE m.lookup_id IS NOT NULL AND s.validation = 'valid'`,
    ));
    if (rows.length === 0) return;
    if (!(await this.refreshServices(LIST_EVERY))) return;
    // Overdue relative to its own interval, so a tight month stretches every
    // interval in proportion.
    const overdue = (r: ShowRow) => (now - r.asked_at!) / r.interval_ms;
    const urgent = (r: ShowRow) => r.due_at !== null && r.due_at <= now && (r.asked_at === null || r.asked_at < r.due_at);
    // Somebody new follows it, and the last answer is over a day old (§2.2).
    const newDemand = (r: ShowRow) => r.status === "ok" && r.newest_follower !== null && r.newest_follower > r.asked_at! && r.asked_at! <= now - DAY;
    const distance = (r: ShowRow) => (r.premiere_at === null ? Infinity : Math.abs(r.premiere_at - now));
    await this.checkCapacity(rows.some((r) => r.asked_at !== null && overdue(r) > MAX_STRETCH(r.interval_ms)));
    const ready = rows.filter((r) => (r.backoff_until ?? 0) <= now && (r.validated ?? 0) >= now - STALE_MS &&
      (r.asked_at === null || urgent(r) || newDemand(r) || overdue(r) >= 1));
    // Moments first, then new shows, then the most overdue.
    const rank = (r: ShowRow) => (r.asked_at !== null && urgent(r) ? 0 : r.asked_at === null ? 1 : 2);
    // After a failure, another show is asked first: that tells an outage from
    // trouble with one show.
    const suspect = (r: ShowRow) => Number(!this.breaker.clean && r.unanswered > 0);
    ready.sort((a, b) => suspect(a) - suspect(b) || rank(a) - rank(b) || (rank(a) === 1 ? distance(a) - distance(b) : rank(a) === 2 ? overdue(b) - overdue(a) : a.due_at! - b.due_at!));

    // Nothing can be matched without TVMaze's episodes.
    if (!(await Breaker.load(this.db, this.ctx, "tvmaze")).allows(now)) return;
    const provisional = await this.db.prepare(
      `SELECT provisional_used + provisional_reserved >= provisional_limit AS spent FROM quota_buckets WHERE provider = '${PROVIDER}' AND period_key = ?`,
    ).bind(this.period.key).first<{ spent: number }>();
    this.provisionalSpent = provisional?.spent === 1;
    let budget = await readAllowance(this.db, this.period, this.flags.motnPlanningLimit, now);
    for (const row of ready) {
      if (this.episodeLists >= EPISODE_LISTS_PER_RUN || this.summary.lookups >= LOOKUPS_PER_RUN || this.deps.now() - this.started >= RUN_MS || budget.urgent <= 0) return;
      if (row.normal !== 1 && this.provisionalSpent) continue;
      const group = rank(row);
      if (group === 0 ? budget.urgent <= 0 : group === 1 ? budget.baselines <= 0 : budget.routine <= 0) continue;
      const before = this.summary.requests;
      if ((await this.isolated(row, () => this.lookup(row))) === "stop") return;
      const spent = this.summary.requests - before;
      budget = { urgent: budget.urgent - spent, routine: budget.routine - spent, baselines: budget.baselines - (group === 1 ? spent : 0) };
    }
  }

  private async checkCapacity(over: boolean): Promise<void> {
    if (over) await this.alertOnce("motn_over_capacity");
    else await resolveAlert(this.db, this.ctx, "motn_over_capacity");
  }

  /** Raised once until somebody resolves it, not on every run. */
  private alertOnce(key: string): Promise<void> {
    return alertOnce(this.db, this.ctx, key, "warning");
  }

  /** One show's unexpected failure never ends the run for the others. */
  private async isolated(row: ShowRow, work: () => Promise<"stop" | void>): Promise<"stop" | void> {
    try {
      return await work();
    } catch (error) {
      log("motn_show_failed", { code: errorCode(error) });
      await this.backOff(row, "internal");
      if (this.stopped) return "stop";
    }
  }

  /**
   * The only way to MotN: reserve, mark, call, charge, then read the headers.
   * `onlyIf`, an SQL condition, is checked in the step that starts the call,
   * together with the switch. If it fails, the unit is given back.
   */
  private async call<T>(
    workClass: "normal" | "provisional", onlyIf: string, request: () => Promise<MotnResult<T>>,
    also?: (condition: string) => D1PreparedStatement,
  ): Promise<MotnResult<T> | Refused> {
    const { db, ctx, dbs } = this;
    const policy = motnPolicy(this.flags);
    const reserved = await reserve(dbs, ctx, policy, this.period.key, 1, workClass);
    if (!reserved.ok) {
      log("motn_not_reserved", { reason: reserved.reason });
      if (reserved.reason === "provisional_exhausted") {
        this.provisionalSpent = true;
        return { refused: "skip" };
      }
      if (reserved.reason === "period_unconfirmed") await this.unconfirmed();
      return { refused: "stop" };
    }
    if (!(await markDispatched(db, ctx, reserved.reservationId, this.period, BOUNDARY_BLACKOUT_MS, { policy, onlyIf, also }))) {
      await release(db, ctx, reserved.reservationId);
      return { refused: "skip" }; // if MotN was switched off, the next reservation is refused
    }
    this.summary.requests++;
    const result = await request();
    // If this fails, the sweeper charges the unit. The headers must be read anyway.
    await quietly(() => commit(dbs, ctx, reserved.reservationId));
    if (!(await applyHeaders(dbs, ctx, this.period, policy.hardLimit, result))) this.stopped = true;
    if (!result.ok && result.scope === "provider") {
      // Every probe may cost a unit, so an outage is probed only now and then.
      await this.breaker.failure(this.deps.now(), { code: result.code, retryAfterMs: Math.max(result.retryAfterMs ?? 0, PROBE_EVERY) });
    }
    else await this.breaker.success();
    return result;
  }
  private stopped = false;
  private provisionalSpent = false;
  private episodeLists = 0;

  /** No reply came in any of the period's first calls: only one a day is left. */
  private async unconfirmed(): Promise<void> {
    const row = await this.db.prepare(
      `SELECT COUNT(*) AS tries FROM quota_reservations WHERE provider = '${PROVIDER}' AND period_key = ? AND state <> 'released'`,
    ).bind(this.period.key).first<{ tries: number }>();
    if (row!.tries >= UNCONFIRMED_TRIES) await this.alertOnce("motn_period_unconfirmed");
  }

  private async lookup(row: ShowRow): Promise<"stop" | void> {
    const { db, ctx, deps } = this;
    const showId = row.show_id;
    const before = await this.load(showId);
    if (!before || !(await isWanted(db, showId))) return;
    // Seasons can only be matched against TVMaze's episodes, so they come first
    // and no unit is spent without them.
    this.episodeLists++;
    const episodes = await fetchEpisodes(deps.fetcher, showId);
    if (!episodes.ok && episodes.scope === "provider") {
      // TVMaze's trouble, not the show's. Another one is tried in the next run.
      log("motn_show_backoff", { code: episodes.code, attempt: 0 });
      await this.pause(row, TVMAZE_RETRY, row.unanswered);
      return "stop";
    }
    if (!episodes.ok) {
      await this.backOff(row, episodes.code);
      return;
    }
    const seasons = tvSeasons(episodes.value);
    const manual = Object.fromEntries((await readAll<{ title: string; season: number }>(ctx, db.prepare(
      `SELECT title, season FROM motn_season_matches WHERE show_id = ?`).bind(showId))).map((m) => [m.title, m.season]));
    // A unit buys nothing if the match couldn't be proven (§4.1).
    const firstYear = seasons[0]?.years?.[0] ?? null;
    if (row.lookup_id!.startsWith("tt") && firstYear === null) {
      await this.pause(row, DAY, row.unanswered); // TVMaze may add a date any day
      return;
    }
    if (row.unanswered >= 3) await this.alertOnce(`motn_show_failing:${showId}`);
    const clean = this.breaker.clean;
    // Attested or provisional followers only may have changed since the show was read.
    const result = await this.call(before.provisional ? "provisional" : "normal",
      `${askableSql(String(showId))} AND ${before.provisional ? "NOT " : ""}${normalSql(String(showId))}`,
      () => fetchShow(deps.fetcher, this.key, row.lookup_id!, seasons, manual),
      // If the reply kills the Worker, nothing below runs. Then this show waits
      // longer each time and the others get their turn.
      (condition) => db.prepare(
        `UPDATE motn_shows SET unanswered = unanswered + 1, backoff_until = ?2 WHERE show_id = ?1 AND ${condition}`,
      ).bind(showId, deps.now() + Math.min(7 * DAY, PROBE_EVERY * 2 ** Math.min(row.unanswered, 10))));
    if ("refused" in result) return result.refused === "stop" ? "stop" : undefined;
    this.summary.lookups++;
    await guardedBatch(db, ctx, (g) => [db.prepare(
      `UPDATE motn_shows SET first_asked_at = COALESCE(first_asked_at, ?) WHERE show_id = ? AND ${g.where}`,
    ).bind(deps.now(), showId)]);
    if (!result.ok) {
      if (result.scope === "provider") {
        // An outage, or trouble with this show only. Either way the next probe
        // asks about another one. The wait grows past 6 hours only if MotN had just
        // answered for others, so an outage can't put a show off for days.
        const unanswered = row.unanswered + (clean || row.unanswered > 0 ? 1 : 0);
        await this.pause(row, Math.min(clean ? 7 * DAY : 6 * HOUR, PROBE_EVERY * 2 ** Math.max(0, unanswered - 1)), unanswered);
        if (unanswered >= (clean ? 3 : 5)) await this.alertOnce(`motn_show_failing:${showId}`);
        return "stop";
      }
      if (result.scope === "stop") { // the key or the plan, not this show
        await this.pause(row, 0, row.unanswered);
        return "stop";
      }
      if (result.code === "not_found") await this.setStatus(row, before, "not_found", null);
      else await this.backOff(row, result.code);
      return this.stopped ? "stop" : undefined;
    }
    await this.accept(row, result.value, firstYear);
    return this.stopped ? "stop" : undefined;
  }

  private async accept(row: ShowRow, reply: MotnShow, firstYear: number | null): Promise<void> {
    const { db, ctx } = this;
    const showId = row.show_id;
    const loaded = await this.load(showId); // again: the reply may have taken a minute
    if (!loaded) return;
    const byImdb = row.lookup_id!.startsWith("tt");
    if (!reply.isSeries || (byImdb && (reply.imdb !== row.lookup_id ||
        firstYear === null || reply.firstAirYear === null || Math.abs(firstYear - reply.firstAirYear) > 1))) {
      await this.setStatus(row, loaded, "mismatch", null);
      return;
    }
    const [twin] = await readAll<{ show_id: number }>(ctx, db.prepare(`SELECT show_id FROM motn_shows WHERE motn_id = ? AND show_id <> ?`).bind(reply.id, showId));
    if (twin) {
      await this.setStatus(row, loaded, "duplicate", reply.id);
      await guardedBatch(db, ctx, (g) => [db.prepare(`UPDATE motn_shows SET status = 'duplicate' WHERE motn_id = ? AND ${g.where}`).bind(reply.id)]);
      await this.alertOnce(`motn_duplicate:${showId}`);
      return;
    }

    const lost = loaded.stored ? presence(loaded.stored).filter((p) =>
      !reply.seasons.some((s) => s.offers[p.country]?.some((o) => serviceOf(o) === p.service))) : [];
    const unknown = lost.some((p) => reply.seasons.some((s) => s.offers[p.country]?.some((o) => !this.services.seen.has(`${p.country}|${serviceOf(o)}`))));
    // Only a new list can tell a renamed service from a new one. It costs a unit
    // of today's share, like any call; without one, new offers wait.
    if (unknown && !this.stopped) await this.refreshServices(HOUR);
    const listOutdated = unknown && this.deps.now() - (this.services.fetchedAt ?? 0) >= HOUR;

    const now = this.deps.now();
    const result = classify({
      showId, tv: loaded.tv, reply, stored: loaded.stored, previousCheckAt: loaded.validated, now, monitoredSince: loaded.monitoredSince, activatedAt: this.activatedAt,
      demand: loaded.demand, services: this.services, aliases: this.aliases, listOutdated,
    });
    const next: Stored = { snapshot: result.snapshot, state: result.state };
    const plan = planShow(loaded.tv, next, true, loaded.demand, now, now);
    const outcome = await recordObservation(db, ctx, {
      showId, provider: PROVIDER, observedVersion: 0, expectedSeq: loaded.seq, complete: true,
      snapshot: { ...result.snapshot }, classifier: { ...result.state }, changes: result.changes,
      extra: (condition) => [
        db.prepare(
          `UPDATE motn_shows SET status = 'ok', motn_id = ?2, asked_at = ?3, attempts = 0, unanswered = 0, backoff_until = NULL,
             interval_ms = ?4, premiere_at = ?5, due_at = ?6, planned_at = ?3 WHERE show_id = ?1 AND ${condition}`,
        ).bind(showId, reply.id, now, plan.interval, plan.premiereAt, plan.dueAt),
        ...this.detections(condition, showId, loaded.tv, result.changes, [
          ...(result.unmatched !== (loaded.stored?.state.unmatched ?? 0) ? ["unmatched_seasons"] : []),
          ...(result.early.some((s) => !loaded.stored?.state.early?.includes(s)) ? ["offer_held"] : []),
          ...result.corrected.map(() => "match_corrected"),
        ]),
        ...this.presenceStatements(condition, showId, next),
      ],
    });
    if (!outcome.ok || !outcome.accepted) {
      // Refused for its size (§4.2), or somebody else wrote: last good data stays.
      if (outcome.ok) await this.alertOnce(`snapshot_refused:${showId}`);
      await this.backOff(row, outcome.ok ? "snapshot_too_large" : outcome.reason);
      return;
    }
    this.summary.events += outcome.newEvents;
    for (const r of result.renames) await this.alertOnce(`motn_rename:${r.country}:${r.old}:${r.new}`);
  }

  private async setStatus(row: ShowRow, loaded: Loaded, status: "not_found" | "mismatch" | "duplicate", motnId: string | null): Promise<void> {
    const now = this.deps.now();
    const plan: Plan = planShow(loaded.tv, null, false, loaded.demand, now, now);
    log("motn_unavailable", { status });
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE motn_shows SET status = ?2, motn_id = ?3, asked_at = ?4, attempts = 0, unanswered = 0, backoff_until = NULL, interval_ms = ?5,
         premiere_at = ?6, due_at = NULL, planned_at = ?4 WHERE show_id = ?1 AND ${g.where}`,
    ).bind(row.show_id, status, motnId, now, plan.interval, plan.premiereAt)]);
  }

  /** Waits without calling it the show's own failure. */
  private async pause(row: ShowRow, ms: number, unanswered: number): Promise<void> {
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE motn_shows SET unanswered = ?2, backoff_until = ?3 WHERE show_id = ?1 AND ${g.where}`,
    ).bind(row.show_id, unanswered, this.deps.now() + ms)]);
  }

  /** 6 hours, doubling to a week: every try may cost a unit. */
  private async backOff(row: ShowRow, code: string): Promise<void> {
    const attempts = row.attempts + 1;
    log("motn_show_backoff", { code, attempt: attempts });
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE motn_shows SET attempts = ?2, unanswered = 0, backoff_until = ?3 WHERE show_id = ?1 AND ${g.where}`,
    ).bind(row.show_id, attempts, this.deps.now() + Math.min(7 * DAY, 6 * HOUR * 2 ** (attempts - 1)))]);
    if (attempts >= 3) await this.alertOnce(`motn_show_failing:${row.show_id}`);
  }

  private detections(condition: string, showId: number, tv: ShowSnapshot, changes: SemanticChange[], notes: string[]): D1PreparedStatement[] {
    const premiere = (season: unknown) => {
      const p = typeof season === "number" ? premiereOf(tv, season) : null;
      return p && startOf(p);
    };
    return [...changes.map((c) => ({ kind: c.kind, at: premiere(c.payload.season) })), ...notes.map((kind) => ({ kind, at: null }))]
      .map(({ kind, at }) => this.db.prepare(
        `INSERT INTO detection_log (show_id, provider, reason, kind, provider_time, detected_at) SELECT ?, '${PROVIDER}', 'lookup', ?, ?, ${NOW_MS} WHERE ${condition}`,
      ).bind(showId, kind, at));
  }

  private presenceStatements(condition: string, showId: number, stored: Stored): D1PreparedStatement[] {
    const rows = JSON.stringify(presence(stored).map((p) => [p.country, p.service, p.since, p.ready, p.seen]));
    const field = (i: number) => `json_extract(value, '$[${i}]')`;
    return [
      this.db.prepare(
        `DELETE FROM motn_presence WHERE show_id = ?1 AND ${condition}
           AND country || '|' || service NOT IN (SELECT ${field(0)} || '|' || ${field(1)} FROM json_each(?2))`,
      ).bind(showId, rows),
      this.db.prepare(
        `INSERT INTO motn_presence (country, service, show_id, negative_since, removal_ready_at, last_seen_at)
         SELECT ${field(0)}, ${field(1)}, ?1, ${field(2)}, ${field(3)}, ${field(4)} FROM json_each(?2) WHERE ${condition}
         ON CONFLICT (country, service, show_id) DO UPDATE SET negative_since = excluded.negative_since, removal_ready_at = excluded.removal_ready_at,
             last_seen_at = excluded.last_seen_at
           WHERE negative_since IS NOT excluded.negative_since OR removal_ready_at IS NOT excluded.removal_ready_at`,
      ).bind(showId, rows),
    ];
  }

  // --------------------------------------------------- the services list
  private async loadServices(): Promise<ServiceList> {
    const rows = await readAll<{ country: string; service: string; first_seen_at: number; last_seen_at: number }>(this.ctx,
      this.db.prepare(`SELECT country, service, first_seen_at, last_seen_at FROM motn_services`));
    return {
      fetchedAt: rows.length ? rows.reduce((m, r) => Math.max(m, r.last_seen_at), 0) : null,
      seen: new Map(rows.map((r) => [`${r.country}|${r.service}`, { first: r.first_seen_at, last: r.last_seen_at }])),
    };
  }

  /** Fetches the list if it is older than `maxAge`. False if the run must end. */
  private async refreshServices(maxAge: number): Promise<boolean> {
    const now = this.deps.now();
    if (now - (this.services.fetchedAt ?? 0) < maxAge) return true;
    const waiting = await readCheckpoint<{ retryAt: number }>(this.db, "motn_services");
    if (waiting && now < waiting.retryAt) return true;
    if ((await readAllowance(this.db, this.period, this.flags.motnPlanningLimit, now)).urgent <= 0) return true;
    const result = await this.call("normal", `EXISTS (SELECT 1 FROM motn_shows m WHERE ${askableSql("m.show_id")})`, () => fetchServices(this.deps.fetcher, this.key));
    if ("refused" in result) return false;
    const current = [...this.services.seen.values()].filter((s) => s.last === this.services.fetchedAt).length;
    const rows = result.ok ? Object.entries(result.value).flatMap(([country, list]) => [...new Map(list.map((s) => [s.id, s.name]))].map(([id, name]) => [country, id, name])) : [];
    if (!result.ok || rows.length * 2 < current) {
      // Half the services gone at once is a broken reply, not the market.
      log("motn_services_failed", { code: result.ok ? "too_short" : result.code });
      await guardedBatch(this.db, this.ctx, (g) => [checkpointStatement(this.db, g.where, "motn_services", { retryAt: now + DAY })]);
      return !this.stopped && (result.ok || result.scope === "show");
    }
    await guardedBatch(this.db, this.ctx, (g) => [this.db.prepare(
      `INSERT INTO motn_services (country, service, name, first_seen_at, last_seen_at)
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), ?2, ?2 FROM json_each(?1) WHERE ${g.where}
       ON CONFLICT (country, service) DO UPDATE SET last_seen_at = excluded.last_seen_at, name = COALESCE(excluded.name, name)`,
    ).bind(JSON.stringify(rows), now)]);
    this.services = await this.loadServices();
    return !this.stopped;
  }

  // ---------------------------------------------------------- removals (§4.5)
  /** Counts pending losses across all shows first, then records the removals
   *  that are neither part of a mass loss nor of a renamed service. */
  private async settleRemovals(): Promise<void> {
    const { db, ctx } = this;
    const now = this.deps.now();
    const groups = await readAll<{ country: string; service: string; pending: number; total: number }>(ctx, db.prepare(
      `SELECT country, service, SUM(negative_since IS NOT NULL) AS pending, COUNT(*) AS total FROM motn_presence
        WHERE (country, service) IN (SELECT country, service FROM motn_presence WHERE negative_since IS NOT NULL) GROUP BY country, service`,
    ));
    const freezes = await readAll<{ country: string; service: string; started_at: number; ends_at: number; resolution: string | null }>(ctx, db.prepare(
      `SELECT country, service, started_at, ends_at, resolution FROM motn_freezes`));
    const of = (country: string, service: string) => freezes.filter((f) => f.country === country && f.service === service);
    const active = (f: (typeof freezes)[number]) => f.resolution === null && f.ends_at > now;

    for (const f of freezes.filter(active)) {
      if (groups.some((g) => g.country === f.country && g.service === f.service)) continue;
      await guardedBatch(db, ctx, (g) => [db.prepare(
        `UPDATE motn_freezes SET resolution = 'returned', ends_at = ?4 WHERE country = ?1 AND service = ?2 AND started_at = ?3 AND ${g.where}`,
      ).bind(f.country, f.service, f.started_at, now)]);
      f.resolution = "returned";
      await resolveAlert(db, ctx, `motn_freeze:${f.country}:${f.service}`);
    }
    for (const g of groups) {
      const earlier = of(g.country, g.service);
      if (earlier.some(active) || !listed(this.services, g.country, g.service)) continue;
      // After a freeze ran out or was confirmed, only shows that had the service
      // since then can be part of another incident. The others are late news of
      // the old one.
      const settled = earlier.reduce((m, f) => (f.resolution === "returned" ? m : Math.max(m, f.ends_at)), 0);
      const pending = settled === 0 ? g.pending : (await db.prepare(
        `SELECT COUNT(*) AS n FROM motn_presence WHERE country = ? AND service = ? AND negative_since IS NOT NULL AND last_seen_at > ?`,
      ).bind(g.country, g.service, settled).first<{ n: number }>())!.n;
      if (pending < 3 || pending * 5 < g.total) continue;
      const freeze = { country: g.country, service: g.service, started_at: now, ends_at: now + FREEZE_MS, resolution: null };
      const written = await guardedBatch(db, ctx, (guard) => [db.prepare(
        `INSERT INTO motn_freezes (country, service, started_at, ends_at) SELECT ?1, ?2, ?3, ?4 WHERE ${guard.where}`,
      ).bind(g.country, g.service, now, freeze.ends_at)]);
      if (!written.ok) return;
      freezes.push(freeze);
      await raiseAlert(db, ctx, `motn_freeze:${g.country}:${g.service}`, "warning");
    }

    const gone = new Set<string>();
    const allowed = (c: Confirmed): boolean => {
      const rejected = this.aliases.some((a) => !a.approved && a.old === c.service && ["*", c.country].includes(a.country));
      if (!rejected) {
        if (this.services.fetchedAt === null || this.services.fetchedAt <= c.first) return false;
        if (!listed(this.services, c.country, c.service)) {
          gone.add(`motn_service_gone:${c.country}:${c.service}`);
          return false;
        }
      }
      return of(c.country, c.service).every((f) => !active(f) && (f.resolution !== null || f.ends_at < c.first || c.latest > f.ends_at));
    };
    const ready = await readAll<{ show_id: number; country: string; service: string; first: number; latest: number }>(ctx, db.prepare(
      `SELECT show_id, country, service, negative_since AS first, removal_ready_at AS latest FROM motn_presence
        WHERE removal_ready_at IS NOT NULL ORDER BY removal_ready_at, show_id`));
    // Only shows with something to record are read, so frozen ones can't fill the run.
    for (const showId of [...new Set(ready.filter(allowed).map((r) => r.show_id))].slice(0, SETTLED_PER_RUN)) {
      const loaded = await this.load(showId);
      if (!loaded?.stored) continue;
      const result = settle(showId, loaded.tv, loaded.stored, loaded.demand, allowed);
      if (result.removed === 0) continue;
      const outcome = await recordObservation(db, ctx, {
        showId, provider: PROVIDER, observedVersion: 0, expectedSeq: loaded.seq, complete: true, mode: "calendar",
        snapshot: { ...result.snapshot }, classifier: { ...result.state }, changes: result.changes,
        extra: (condition) => [
          ...this.detections(condition, showId, loaded.tv, result.changes, []),
          ...this.presenceStatements(condition, showId, result),
        ],
      });
      if (!outcome.ok || !outcome.accepted) continue; // the next run tries again
      this.summary.removed += result.removed;
      this.summary.events += outcome.newEvents;
    }
    for (const key of gone) await this.alertOnce(key);
  }
}
