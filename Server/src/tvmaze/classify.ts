// Turns TVMaze responses and the passing of time into semantic events (#26
// §3.2, §3.3, §3.6). Pure: no I/O and no clock, so every timing rule is tested
// with fixed times.
//
// `state.told` is what followers have effectively been told. Hard changes
// (dates) update it at once. Soft changes (no date) need a second check at
// least 65 minutes later, because two reads inside TVMaze's 60-minute cache are
// the same answer.

import type { SemanticChange } from "../events";
import type { ShowDetail } from "./client";
import {
  DAY, dayStart, deriveStatus, endOf, HOUR, latestStarted, lookupSeasons, normalize, noon, premiereOf, reliesOnFirstEpisode, startOf,
  type Lookups, type Premiere, type ShowSnapshot,
} from "./seasons";

export const CONFIRM_AFTER = 65 * 60_000;
const SOFT_RECHECK = 3 * HOUR;
const LATE_LIMIT = 14 * DAY;
/** Stored data may decide a premiere alert only if validated this recently. */
export const FRESH_FOR = DAY;
const LAST_CHECK = 10 * 60_000;
/** After a first-episode lookup without an answer. */
const LOOKUP_RETRY = 30 * 60_000;

interface Told { date: string | null; at: number | null }
interface Pending { since: number; newsSince: number }

export interface ClassifierState {
  told: { seasons: Record<string, Told>; ended: boolean };
  /** Per season and date: which calendar alerts exist, or were replaced. */
  calendar: Record<string, {
    date: string; premiering: boolean; airing: boolean;
    /** Dates this same premiere had before a small correction. #27 needs them to
     *  find a recipient's earlier premiere alert. */
    earlierDates?: string[];
  }>;
  occurrences: Record<string, number>;
  pending: Record<string, Pending>;
  /** A suspicious response waiting for a second one that agrees. */
  hold?: { kind: "older_version" | "seasons_missing"; fingerprint: string; since: number };
  /** Season and episode dates that disagree, once checked again. */
  mismatch?: { key: string; since: number };
}

export interface Stored {
  snapshot: ShowSnapshot;
  state: ClassifierState;
  version: number;
  lastValidatedAt: number;
}

export type WorkReason = "new" | "index" | "reconcile" | "premiere" | "confirm" | "control";
export const PRIORITY: Record<WorkReason, number> = { confirm: 3, premiere: 3, index: 2, new: 1, control: 1, reconcile: 0 };
export interface NextCheck { dueAt: number; reason: WorkReason }

export type Classified =
  | { mode: "held"; errorCode: string; state: ClassifierState; next: NextCheck }
  | {
      mode: "observed" | "correction"; snapshot: ShowSnapshot; state: ClassifierState;
      /** False if a premiere still relies on a first episode that this check
       *  asked for and got no answer about. The rest is applied, but the row's
       *  validation time must not move. */
      validated: boolean;
      changes: SemanticChange[]; next: NextCheck; calendarAt: number;
    };

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Known time: two hours before. Date only: noon UTC that day (D26-3). */
export const alertDue = (p: Premiere) => (p.at !== null ? p.at - 2 * HOUR : noon(p.date));
/** How late the premiere alert may still be created. */
export const alertClose = (p: Premiere) => (p.at !== null ? p.at : dayStart(p.date) + DAY);
/** The per-person fallback. With only a date it waits a day, so it is never due
 *  together with the premiere alert. */
export const airingDue = (p: Premiere) => (p.at !== null ? p.at : noon(p.date) + DAY);

/** Collects events and gives each its key. The occurrence number keeps a date
 *  that moves A → B → A from losing its last alert (event_key is unique). */
class Changes {
  readonly list: SemanticChange[] = [];
  constructor(private showId: number, private snapshot: ShowSnapshot, private state: ClassifierState) {}

  add(kind: string, season: number | null, detail: string, alert: boolean, newsSince: number, extra: Record<string, unknown> = {}) {
    const base = `tv:${this.showId}:${season === null ? "show" : `S${season}`}:${kind}:${detail}`;
    const occurrence = (this.state.occurrences[base] ?? 0) + 1;
    this.state.occurrences[base] = occurrence;
    const premiere = season === null ? null : premiereOf(this.snapshot, season);
    this.list.push({
      eventKey: `${base}:${occurrence}`,
      kind,
      payload: {
        alert, newsSince, season,
        premiereDate: premiere?.date ?? null,
        premiereAt: premiere?.at ?? null,
        showName: this.snapshot.name,
        broadcaster: this.snapshot.broadcaster,
        ...extra,
      },
    });
  }
}

function toldPremiere(told: Told | undefined): Premiere | null {
  return told?.date ? { date: told.date, at: told.at } : null;
}

/** The latest season other than `season` that has started, by what was told or
 *  by the new data. Only seasons above it can alert. */
function startedBeside(season: number, snapshot: ShowSnapshot, state: ClassifierState, now: number): number {
  let latest = 0;
  for (const [n, told] of Object.entries(state.told.seasons)) {
    const p = toldPremiere(told);
    if (Number(n) !== season && p && startOf(p) <= now) latest = Math.max(latest, Number(n));
  }
  const others = snapshot.seasons.filter((s) => s.number !== season);
  return Math.max(latest, latestStarted({ seasons: others, firstEpisodes: snapshot.firstEpisodes }, now));
}

function baseline(snapshot: ShowSnapshot, now: number): ClassifierState {
  const state: ClassifierState = {
    // If its last season isn't over yet, "ended" is still news later. A special
    // after the end isn't a season.
    told: {
      seasons: {},
      ended: snapshot.status === "Ended" && snapshot.derived.kind === "ended" && !seasonUnderway(snapshot, now)
        && (snapshot.nextEpisode?.number ?? null) === null,
    },
    calendar: {}, occurrences: {}, pending: {},
  };
  for (const { number } of snapshot.seasons) {
    const p = premiereOf(snapshot, number);
    state.told.seasons[number] = { date: p?.date ?? null, at: p?.at ?? null };
    if (p) state.calendar[number] = { date: p.date, premiering: startOf(p) <= now, airing: startOf(p) <= now };
  }
  noteMismatch(snapshot, state, now);
  return state;
}

/** First episodes to ask TVMaze about before classifying (§3.6). */
export const lookupsNeeded = (stored: Stored | null, detail: ShowDetail, now: number): number[] =>
  lookupSeasons(detail, stored?.snapshot ?? null, now, (n) => stored?.state.calendar[n]?.airing === false);

export function classifyDetail(input: {
  showId: number;
  stored: Stored | null;
  detail: ShowDetail;
  /** Hash of the response, to recognize the same lower version again. */
  fingerprint: string;
  /** Answered lookups only. */
  lookups: Lookups;
  now: number;
}): Classified {
  const { showId, stored, detail, lookups, now } = input;
  const snapshot = normalize(detail, stored?.snapshot ?? null, lookups, now);
  const unanswered = lookupsNeeded(stored, detail, now).filter((n) => lookups[n] === undefined);
  const validated = !unanswered.some((n) => reliesOnFirstEpisode(snapshot, n));
  const planned = (state: ClassifierState): NextCheck => {
    const next = nextCheck(showId, snapshot, state, now);
    return unanswered.length > 0 && now + LOOKUP_RETRY < next.dueAt ? { dueAt: now + LOOKUP_RETRY, reason: "premiere" } : next;
  };
  if (!stored) {
    const state = baseline(snapshot, now);
    return {
      mode: "observed", snapshot, state, validated, changes: [],
      next: planned(state), calendarAt: nextCalendar(snapshot, state, now, true),
    };
  }

  const state = clone(stored.state);
  // Suspicious responses wait for a second one that agrees (§2.2a).
  const missing = stored.snapshot.seasons.map((s) => s.number).filter((n) => !snapshot.seasons.some((s) => s.number === n));
  const suspicious: Pick<NonNullable<ClassifierState["hold"]>, "kind" | "fingerprint"> | null =
    detail.updated < stored.version ? { kind: "older_version", fingerprint: input.fingerprint }
    : missing.length > 0 ? { kind: "seasons_missing", fingerprint: missing.join(",") } : null;
  if (suspicious) {
    const same = state.hold?.kind === suspicious.kind && state.hold.fingerprint === suspicious.fingerprint;
    const since = same ? state.hold!.since : now;
    if (now - since < CONFIRM_AFTER) {
      state.hold = { ...suspicious, since };
      return { mode: "held", errorCode: suspicious.kind, state, next: { dueAt: since + CONFIRM_AFTER, reason: "confirm" } };
    }
  }
  delete state.hold;

  const changes = new Changes(showId, snapshot, state);
  const since = stored.lastValidatedAt;
  const stillPending: Record<string, Pending> = {};
  /** True once the same soft change has been seen again late enough. */
  const confirmed = (key: string): Pending | null => {
    const pending = stored.state.pending[key] ?? { since: now, newsSince: since };
    if (now - pending.since >= CONFIRM_AFTER) return pending;
    stillPending[key] = pending;
    return null;
  };

  const announced: { season: number; newsSince: number; alert: boolean }[] = [];
  for (const { number: n } of snapshot.seasons) {
    const told = state.told.seasons[n];
    const premiere = premiereOf(snapshot, n);
    const ahead = n > startedBeside(n, snapshot, state, now);
    if (!premiere) {
      if (!told) {
        const pending = confirmed(`S${n}:announced`);
        if (pending) {
          announced.push({ season: n, newsSince: pending.newsSince, alert: ahead });
          state.told.seasons[n] = { date: null, at: null };
        }
      } else if (told.date) {
        const pending = confirmed(`S${n}:undated`);
        if (pending) {
          changes.add("season_date_withdrawn", n, told.date, ahead, pending.newsSince, { previousDate: told.date });
          state.told.seasons[n] = { date: null, at: null };
          delete state.calendar[n];
        }
      }
    } else if (told?.date !== premiere.date) {
      dateChange(changes, state, n, premiere, told, ahead, since, now);
      state.told.seasons[n] = { ...premiere };
    } else if (told.at !== premiere.at) {
      if (told.at !== null && premiere.at !== null) {
        changes.add("season_time_changed", n, new Date(premiere.at).toISOString(), false, since, { previousAt: told.at });
      }
      told.at = premiere.at;
    }
  }
  const groupKey = announced.length > 1 ? `tv:${showId}:announced:${now}` : undefined;
  for (const a of announced) {
    changes.add("season_announced", a.season, "", a.alert, a.newsSince, groupKey ? { groupKey } : {});
  }
  for (const n of Object.keys(state.told.seasons)) {
    if (snapshot.seasons.some((s) => s.number === Number(n))) continue;
    changes.add("season_withdrawn", Number(n), "", false, since);
    delete state.told.seasons[n];
    delete state.calendar[n];
  }

  // Follows TVMaze's own status: the derived one turns to "ended" by itself when
  // the last dated season of an ended show starts. Never while TVMaze lists
  // another episode, whatever its date.
  if (snapshot.status !== "Ended") state.told.ended = false;
  else if (!state.told.ended && snapshot.derived.kind === "ended" && snapshot.nextEpisode === null && !seasonUnderway(snapshot, now)) {
    const pending = confirmed("ended");
    if (pending) {
      changes.add("series_ended", null, "", true, pending.newsSince);
      state.told.ended = true;
    }
  }
  state.pending = stillPending;

  noteMismatch(snapshot, state, now);

  return {
    mode: suspicious?.kind === "older_version" ? "correction" : "observed",
    snapshot, state, validated, changes: changes.list, next: planned(state),
    calendarAt: nextCalendar(snapshot, state, now, validated || now - stored.lastValidatedAt <= FRESH_FOR),
  };
}

function noteMismatch(snapshot: ShowSnapshot, state: ClassifierState, now: number) {
  const mismatch = dateMismatch(snapshot, now);
  if (mismatch === null) delete state.mismatch;
  else if (state.mismatch?.key !== mismatch) state.mismatch = { key: mismatch, since: now };
}

/** The latest season is still running by its end date, or began in the last 14
 *  days without one. "This series has ended" waits until it is over. */
function seasonUnderway(snapshot: ShowSnapshot, now: number): boolean {
  const latest = latestStarted(snapshot, now);
  const premiere = premiereOf(snapshot, latest);
  if (!premiere) return false;
  const end = endOf(snapshot, latest);
  return end !== null ? now < end : now - startOf(premiere) <= LATE_LIMIT;
}

/** A new or moved date, including moves into the past (§3.3, §3.6). */
function dateChange(
  changes: Changes, state: ClassifierState, n: number, premiere: Premiere, told: Told | undefined,
  ahead: boolean, since: number, now: number,
) {
  const before = toldPremiere(told);
  const start = startOf(premiere);
  const wasStarted = before !== null && startOf(before) <= now;
  let alert = false;
  let airingNow = false;
  let done = false;
  if (!ahead) done = true;
  else if (wasStarted) {
    // People were just told it was premiering, so a postponement is news, to
    // later today included. A small correction for a season on air isn't.
    alert = premiere.date > before.date && now < alertClose(premiere) && now - startOf(before) <= LATE_LIMIT;
  } else if (now < alertClose(premiere)) alert = true;
  else if (now - start <= LATE_LIMIT) airingNow = true;
  else done = true;

  const replacesPremiere = alert && now >= alertDue(premiere);
  changes.add(before ? "season_date_changed" : "season_scheduled", n, premiere.date, alert, since, {
    ...(before ? { previousDate: before.date } : {}),
    ...(replacesPremiere ? { replacesPremiere: true } : {}),
  });
  if (airingNow) changes.add("season_airing", n, premiere.date, true, since, { startedAt: start });

  const old = state.calendar[n];
  state.calendar[n] = wasStarted && start <= now && !alert
    ? {
        date: premiere.date, premiering: true, airing: old?.airing ?? true,
        ...(old ? { earlierDates: [...(old.earlierDates ?? []), old.date] } : {}),
      }
    : { date: premiere.date, premiering: done || airingNow || replacesPremiere, airing: done || airingNow };
}

function dateMismatch(snapshot: ShowSnapshot, now: number): string | null {
  const latest = latestStarted(snapshot, now);
  for (const { number, premiereDate } of snapshot.seasons) {
    const first = snapshot.firstEpisodes[number];
    if (number > latest && premiereDate && first && first.date !== premiereDate) return `S${number}:${premiereDate}:${first.date}`;
  }
  return null;
}

/** Calendar alerts that can still be created, for seasons whose stored date is
 *  the one followers were told. */
function calendarSeasons(snapshot: ShowSnapshot, state: ClassifierState, now: number) {
  const out: { n: number; premiere: Premiere; entry: ClassifierState["calendar"][string] }[] = [];
  for (const [key, entry] of Object.entries(state.calendar)) {
    const n = Number(key);
    const premiere = premiereOf(snapshot, n);
    if (entry.airing || !premiere || premiere.date !== entry.date) continue;
    if (n <= startedBeside(n, snapshot, state, now)) continue;
    out.push({ n, premiere, entry });
  }
  return out;
}

/** Time has passed: premiere alerts, season starts and status changes, from
 *  stored data and without a request (§2.4, §3.6). */
export function classifyCalendar(showId: number, stored: Stored, now: number): {
  changed: boolean; snapshot: ShowSnapshot; state: ClassifierState; changes: SemanticChange[]; nextAt: number;
  /** When the last check before these alerts was planned. Null without alerts. */
  lastCheckAt: number | null;
} {
  const state = clone(stored.state);
  const derived = deriveStatus(stored.snapshot, now);
  const snapshot = { ...stored.snapshot, derived };
  const changes = new Changes(showId, snapshot, state);
  const fresh = now - stored.lastValidatedAt <= FRESH_FOR;
  let lastCheckAt: number | null = null;
  const alerts = (due: number) => { lastCheckAt = Math.max(lastCheckAt ?? 0, due - LAST_CHECK); };
  if (fresh) {
    for (const { n, premiere, entry } of calendarSeasons(snapshot, state, now)) {
      const target = state.calendar[n]!;
      const start = startOf(premiere);
      if (!entry.premiering && now >= alertDue(premiere) && now < alertClose(premiere)) {
        changes.add("season_premiering", n, premiere.date, true, alertDue(premiere), { expiresAt: alertClose(premiere) });
        target.premiering = true;
        alerts(alertDue(premiere));
      }
      if (now >= airingDue(premiere)) {
        if (now - start <= LATE_LIMIT) alerts(airingDue(premiere));
        changes.add("season_airing", n, premiere.date, now - start <= LATE_LIMIT, start, {
          startedAt: start, ...(entry.earlierDates ? { earlierDates: entry.earlierDates } : {}),
        });
        target.premiering = true;
        target.airing = true;
      }
    }
  }
  const changed = changes.list.length > 0 || JSON.stringify(derived) !== JSON.stringify(stored.snapshot.derived);
  return { changed, snapshot, state, changes: changes.list, nextAt: nextCalendar(snapshot, state, now, fresh), lastCheckAt };
}

/** When stored data next needs a look. Moments that already passed are due now,
 *  unless the data is too old to act on: the next good check brings them back. */
export function nextCalendar(snapshot: ShowSnapshot, state: ClassifierState, now: number, fresh: boolean): number {
  let next = now + DAY;
  if (JSON.stringify(deriveStatus(snapshot, now)) !== JSON.stringify(snapshot.derived)) return now;
  const consider = (at: number) => { if (at > now) next = Math.min(next, at); };
  for (const { number } of snapshot.seasons) {
    const p = premiereOf(snapshot, number);
    if (p) consider(startOf(p));
    const end = endOf(snapshot, number);
    if (end !== null) consider(end);
  }
  for (const { premiere, entry } of calendarSeasons(snapshot, state, now)) {
    if (!entry.premiering && now < alertClose(premiere)) {
      if (alertDue(premiere) <= now) { if (fresh) return now; } else consider(alertDue(premiere));
    }
    if (airingDue(premiere) <= now) { if (fresh) return now; } else consider(airingDue(premiere));
  }
  return next;
}

/** When TVMaze should next be asked about this show (§3.1). */
export function nextCheck(showId: number, snapshot: ShowSnapshot, state: ClassifierState, now: number): NextCheck {
  // Daily, slightly early and spread by show, so stored data stays under a day old.
  let best: NextCheck = { dueAt: now + 22 * HOUR + ((showId * 2_654_435_761) % (2 * HOUR)), reason: "reconcile" };
  const consider = (dueAt: number, reason: WorkReason) => {
    if (dueAt > now + 60_000 && dueAt < best.dueAt) best = { dueAt, reason };
  };
  for (const pending of Object.values(state.pending)) {
    consider(Math.max(pending.since + SOFT_RECHECK, now + 2 * 60_000), "confirm");
  }
  if (state.mismatch && now - state.mismatch.since < CONFIRM_AFTER) consider(state.mismatch.since + CONFIRM_AFTER, "confirm");
  const latest = latestStarted(snapshot, now);
  for (const { number } of snapshot.seasons) {
    const p = premiereOf(snapshot, number);
    if (number <= latest || !p) continue;
    const start = startOf(p);
    if (start - now <= 2 * DAY) consider(now + 8 * HOUR, "premiere");
    if (p.at !== null) consider(p.at - 3 * HOUR, "premiere");
    consider(alertDue(p) - LAST_CHECK, "premiere");
    consider(start - LAST_CHECK, "premiere");
  }
  return best;
}
