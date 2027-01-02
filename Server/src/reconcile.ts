// POST /v1/reconcile (spec §7.1, #27 §8): what the app missed, and the current
// state of its shows. Position is kept by the app alone, so any request can be
// repeated. Works with push off and changes no delivery.

import { guardedBatch, readBatch } from "./db/guarded";
import { monitoringId } from "./current";
import { DETAIL_KIND } from "./demand";
import { parseJson } from "./http/body";
import { requireAuth, type RequestContext } from "./http/context";
import { badRequest, json, unavailable } from "./http/errors";
import { readJournalFlagsUncached } from "./journal";
import { NOW_MS } from "./db/sql";
import { diedSince } from "./push/outcome";
import { commit, installationGuard } from "./security/live";
import { PRIORITY } from "./tvmaze/classify";
import { DAY, HOUR, premiereOf, type ShowSnapshot } from "./tvmaze/seasons";
import { workRequest } from "./work";

const KB = 1024;
const MAX_SHOWS = 200;
/** One page of one stream. */
const PAGE_EVENTS = 100;
const MAX_EVENTS = 500;
const MAX_STATES = 50;
const MAX_RESULTS = 50;
/** Far more than an answer ever needs, and little enough for the response's limit. */
const MAX_NAMES = 100;
/** A show's events and state together stay well under the response's limit, so
 *  the first show always fits and every request moves on. */
const PAGE_BYTES = 256 * KB;
const STATE_BYTES = 512 * KB;
/** 1 MB with room for the other fields and 200 `deferred` entries. */
const RESPONSE_BYTES = 1024 * KB - 32 * KB;
/** A larger event is sent without its long lists. */
const EVENT_BYTES = 64 * KB;
/** What the database hands over at most, beyond the last row. */
const READ_BYTES = 1536 * KB;
const READ_EVENTS = MAX_EVENTS + 2 * (PAGE_EVENTS + 1);

const FRESH_SEASONS = 48 * HOUR;
/** MotN is asked weekly for a quiet show (#26 §4.6): two rounds. */
const FRESH_AVAILABILITY = 14 * DAY;
const RETRY_REFRESH = 30 * 60_000;

// ------------------------------------------------------------- request

interface Asked { id: number; after: number | null; availabilityAfter: number | null; wantState: boolean; version: string | null; ack: Ack | null }
interface Ack { epoch: number; monitoringId: string; revision: number; validatedAt: number }

const whole = (v: unknown, least: number): v is number => Number.isSafeInteger(v) && (v as number) >= least;

function optional(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null;
  if (!whole(value, 0)) throw badRequest(name);
  return value;
}

/** One that can't be read proves nothing; the state is simply sent again. */
function parseAck(value: unknown): Ack | null {
  const m = typeof value === "string" ? value.match(/^(\d{1,15})\.([0-9a-f]{32})\.(\d{1,15})\.(\d{1,15})$/) : null;
  return m && { epoch: Number(m[1]), monitoringId: m[2]!, revision: Number(m[3]), validatedAt: Number(m[4]) };
}

function parseRequest(body: Record<string, unknown>) {
  if (!whole(body.epoch, 0)) throw badRequest("epoch");
  const country = body.country ?? null;
  if (country !== null && (typeof country !== "string" || !/^[A-Z]{2}$/.test(country))) throw badRequest("country");
  if (!Array.isArray(body.shows) || body.shows.length > MAX_SHOWS) throw badRequest("shows");
  const shows = body.shows.map((raw: unknown): Asked => {
    if (raw === null || typeof raw !== "object") throw badRequest("shows");
    const s = raw as Record<string, unknown>;
    if (!whole(s.tvmazeId, 1)) throw badRequest("tvmazeId");
    if (s.wantState !== undefined && typeof s.wantState !== "boolean") throw badRequest("wantState");
    return {
      id: s.tvmazeId, after: optional(s.after, "after"), availabilityAfter: optional(s.availabilityAfter, "availabilityAfter"),
      wantState: s.wantState === true, version: typeof s.stateVersion === "string" ? s.stateVersion.slice(0, 40) : null, ack: parseAck(s.stateAck),
    };
  });
  if (new Set(shows.map((s) => s.id)).size !== shows.length) throw badRequest("duplicate show");
  const results = body.alertResults ?? [];
  if (!Array.isArray(results) || results.length > MAX_RESULTS || !results.every((seq) => whole(seq, 1))) throw badRequest("alertResults");
  return { epoch: body.epoch, country, upTo: optional(body.upTo, "upTo"), shows, results: [...new Set(results as number[])] };
}

// ------------------------------------------------------------- reading

interface Head { current_revision: number; country: string | null; epoch: number; top: number }
interface ShowRow {
  ord: number; associated: number; pending: number; ok: number; refresh: number; version: string; season_fresh: number; offers_fresh: number; reset: number; gap: number; needs_state: number;
  season_from: number | null; season_end: number; offers_from: number | null; offers_end: number;
  monitoring_id: string | null; effective_monitoring: number;
}
interface EventRow {
  ord: number; seq: number; kind: string; country: string | null; detected_at: number;
  payload: string; oversized: number; picked: number;
}
interface StateRow {
  ord: number; tv: string | null; revision: number | null; validated_at: number | null;
  offers: string | null; offers_validated_at: number | null;
}

const bytes = (column: string) => `length(CAST(${column} AS BLOB))`;

/**
 * The asked shows with where each stream starts and ends. `?1` installation,
 * `?2` [[id, after, availabilityAfter, wantState, stateVersion], …], `?3` the
 * country that the app's availability cursors are for, `?4` upTo, `?5` MotN is on,
 * `?6` TVMaze is on.
 * A null start means no cursor: state instead of events.
 * State is also sent when the app's is of another version: a first answer from
 * a provider and some corrections change the state without an event, and data
 * gets old and is checked again. And when a
 * cursor is older than the show's baseline, whose older events are not sent.
 */
const SHOWS = `
  inst AS MATERIALIZED (
    SELECT id, country, country_baseline_seq, COALESCE(projection_due_at <= ${NOW_MS}, 0) AS due, f.floor, MAX(f.floor, COALESCE((SELECT MAX(seq) FROM events), 0)) AS top
      FROM installations, (SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key = 'events_floor'), 0) AS floor) f
     WHERE id = ?1),
  asked AS (
    SELECT j.key AS ord, json_extract(j.value, '$[0]') AS show_id, json_extract(j.value, '$[1]') AS after,
           CASE WHEN i.country IS ?3 THEN json_extract(j.value, '$[2]') END AS offers_after,
           json_extract(j.value, '$[3]') AS want, json_extract(j.value, '$[4]') AS has_version, i.*, MIN(i.top, COALESCE(?4, i.top)) AS until
      FROM inst i, json_each(?2) j),
  placed AS (
    SELECT q.*, a.show_id IS NOT NULL AS associated, COALESCE(a.state = 'active' AND a.eligible = 1, 0) AS ok,
           -- Synced a moment ago: the projection hasn't decided yet.
           COALESCE(a.state = 'active' AND a.eligible = 0 AND q.due, 0) AS pending,
           COALESCE(t.revision, 0) AS season_revision, COALESCE(m.revision, 0) AS offers_revision,
           -- Checked lately, and since the show's present monitoring began.
           COALESCE(?6 AND a.effective_monitoring = 1 AND t.last_validated_at >= MAX(a.monitored_since, ${NOW_MS} - ${FRESH_SEASONS}), 0) AS season_fresh,
           COALESCE(?5 AND a.effective_monitoring = 1 AND m.last_validated_at >= MAX(a.monitored_since, ${NOW_MS} - ${FRESH_AVAILABILITY}), 0) AS offers_fresh,
           COALESCE(q.after < a.baseline_seq, 0) OR COALESCE(q.offers_after < MAX(a.baseline_seq, COALESCE(q.country_baseline_seq, 0)), 0) AS behind,
           t.last_checked_at AS checked_at, a.needs_fresh_state, a.monitored_since, a.monitoring_id, a.effective_monitoring,
           COALESCE(q.after > q.top, 0) OR COALESCE(q.offers_after > q.top, 0) AS reset,
           MAX(q.after, a.baseline_seq) AS season_cursor,
           CASE WHEN q.country IS NOT NULL THEN MAX(q.offers_after, a.baseline_seq, COALESCE(q.country_baseline_seq, 0)) END AS offers_cursor
      FROM asked q LEFT JOIN watchlist_associations a ON a.installation_id = q.id AND a.show_id = q.show_id
      LEFT JOIN provider_snapshots t ON t.show_id = q.show_id AND t.provider = 'tvmaze' AND t.scope = ''
      LEFT JOIN provider_snapshots m ON m.show_id = q.show_id AND m.provider = 'motn' AND m.scope = ''),
  ranged AS (
    SELECT *, season_revision || CASE WHEN ?6 THEN '.' || season_fresh ELSE '.off' END ||
              CASE WHEN ?5 THEN '.' || offers_revision || '.' || offers_fresh ELSE '.off' END AS version,
           CASE WHEN reset = 0 THEN season_cursor END AS season_from, MAX(until, COALESCE(season_cursor, 0)) AS season_end,
           CASE WHEN reset = 0 THEN offers_cursor END AS offers_from, MAX(until, COALESCE(offers_cursor, 0)) AS offers_end,
           reset = 0 AND (COALESCE(season_cursor < floor, 0) OR COALESCE(offers_cursor < floor, 0)) AS gap
      FROM placed),
  shown AS MATERIALIZED (
    SELECT *, COALESCE(want OR needs_fresh_state OR gap OR behind OR COALESCE(has_version <> version, 0) OR season_from IS NULL OR (country IS NOT NULL AND offers_from IS NULL), 0) AS needs_state
      FROM ranged)`;

const inStream = (stream: "season" | "offers") =>
  `e.show_id = s.show_id AND e.country ${stream === "season" ? "IS NULL" : "= s.country"}
   AND e.seq > s.${stream}_from AND e.seq <= s.${stream}_end`;
/** CROSS JOIN keeps SQLite from reading the whole events table instead. */
const page = (stream: "season" | "offers") =>
  `SELECT s.ord, x.seq, ${bytes("x.payload_json")} AS size FROM shown s CROSS JOIN events x
       ON x.seq IN (SELECT e.seq FROM events e WHERE ${inStream(stream)} ORDER BY e.seq LIMIT ${PAGE_EVENTS + 1})
    WHERE s.ok = 1`;

/** Exported for the test of their query plans. */
export const EVENTS = `WITH ${SHOWS},
  picked AS (SELECT * FROM (${page("season")} UNION ALL ${page("offers")}) ORDER BY ord, seq LIMIT ${READ_EVENTS}),
  sized AS (SELECT ord, seq, size, COUNT(*) OVER () AS picked,
                   SUM(MIN(size, ${EVENT_BYTES})) OVER (ORDER BY ord, seq) - MIN(size, ${EVENT_BYTES}) AS before FROM picked)
  SELECT z.ord, z.seq, z.picked, e.kind, e.country, e.detected_at, z.size > ${EVENT_BYTES} AS oversized,
         CASE WHEN z.size > ${EVENT_BYTES} THEN json_remove(e.payload_json, '$.offers', '$.earlierDates') ELSE e.payload_json END AS payload
    FROM sized z CROSS JOIN events e ON e.seq = z.seq WHERE z.before < ${READ_BYTES} ORDER BY z.ord, z.seq`;

/** Only on this page: a long history must not be read for it. */
const oversizedIn = (stream: "season" | "offers") =>
  `EXISTS (SELECT 1 FROM (SELECT e.payload_json AS payload FROM events e WHERE ${inStream(stream)} ORDER BY e.seq LIMIT ${PAGE_EVENTS})
            WHERE ${bytes("payload")} > ${EVENT_BYTES})`;

/** MotN's data holds every country, so only the installation's is taken out. */
export const STATES = `WITH ${SHOWS},
  wanted AS (
    SELECT s.ord, s.show_id, s.country FROM shown s
     WHERE s.ok = 1 AND (s.needs_state = 1
        OR ${oversizedIn("season")} OR ${oversizedIn("offers")})
     ORDER BY s.ord LIMIT ${MAX_STATES}),
  state AS MATERIALIZED (
    SELECT w.ord, t.snapshot_json AS tv, t.revision, t.last_validated_at AS validated_at,
           m.last_validated_at AS offers_validated_at,
           (SELECT json_group_object(n.key, json_object('offers', n.value -> ('$.offers.' || w.country), 'stale', n.value -> ('$.stale.' || w.country)))
              FROM json_each(m.snapshot_json, '$.seasons') n WHERE n.value -> ('$.offers.' || w.country) IS NOT NULL) AS offers
      FROM wanted w
      LEFT JOIN provider_snapshots t ON t.show_id = w.show_id AND t.provider = 'tvmaze' AND t.scope = ''
      LEFT JOIN provider_snapshots m ON m.show_id = w.show_id AND m.provider = 'motn' AND m.scope = ''),
  sized AS (SELECT *, SUM(size) OVER (ORDER BY ord) - size AS before
              FROM (SELECT *, COALESCE(${bytes("tv")}, 0) + COALESCE(${bytes("offers")}, 0) AS size FROM state))
  SELECT ord, tv, revision, validated_at, offers, offers_validated_at FROM sized WHERE before < ${READ_BYTES} ORDER BY ord`;

/**
 * Whether the phone still has to announce an event itself (#28 §4.4). `?1`
 * installation, `?2` the seqs. Covered: an alert that Apple accepted named it, or
 * we left it out on purpose. The phone then drops its own alert for good, so this
 * answer never changes again. An unclear try is only waiting. Without evidence,
 * never. Only the installation's own shows and country are looked at.
 * A finished fan-out is deleted after 30 days, so a missing one is done. A dead
 * or parked one may still be replayed; the app waits 72 hours at most.
 */
export const RESULTS = `
  SELECT j.value AS seq,
         CASE WHEN EXISTS (SELECT 1 FROM json_each(d.covered_seqs) WHERE value = j.value)
                OR EXISTS (SELECT 1 FROM json_each(d.skipped_seqs) WHERE value = j.value) THEN 'covered'
              WHEN d.state IN ('pending','submitting') OR (d.state = 'suppressed' AND d.reason = 'superseded') THEN 'waiting'
              WHEN EXISTS (SELECT 1 FROM delivery_attempts a, json_each(a.named_seqs) n
                            WHERE a.delivery_id = d.id AND a.outcome = 'unknown' AND n.value = j.value AND NOT ${diedSince("a.id")}) THEN 'waiting'
              WHEN d.id IS NULL AND EXISTS (SELECT 1 FROM outbox o WHERE o.kind = 'fanout' AND o.ref_key = CAST(e.seq AS TEXT) AND o.state <> 'done') THEN 'waiting'
              ELSE 'not_covered' END AS result
    FROM json_each(?2) j LEFT JOIN events e ON e.seq = j.value
         AND EXISTS (SELECT 1 FROM watchlist_associations w WHERE w.installation_id = ?1 AND w.show_id = e.show_id)
         AND (e.country IS NULL OR e.country = (SELECT country FROM installations WHERE id = ?1))
    LEFT JOIN deliveries d ON d.installation_id = ?1
         AND d.alert_key = COALESCE('g:' || json_extract(e.payload_json, '$.groupKey'), 'e:' || e.seq)
   ORDER BY j.key`;

// ------------------------------------------------------------- wording the answer

const iso = (ms: unknown) => (typeof ms === "number" ? new Date(ms).toISOString() : null);
const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** What each kind has besides the fields all share. Never the raw payload. */
const DETAILS: Record<string, (p: Record<string, unknown>) => Record<string, unknown>> = {
  season_announced: (p) => ({ groupKey: p.groupKey ?? null }),
  season_date_changed: (p) => ({ previousDate: p.previousDate ?? null, replacesPremiere: p.replacesPremiere === true }),
  season_date_withdrawn: (p) => ({ previousDate: p.previousDate ?? null }),
  season_time_changed: (p) => ({ previousAt: iso(p.previousAt) }),
  season_premiering: (p) => ({ expiresAt: iso(p.expiresAt) }),
  season_airing: (p) => ({ startedAt: iso(p.startedAt), earlierDates: p.earlierDates ?? [] }),
  season_available: (p) => ({ offers: p.offers ?? [] }),
  season_new_option: (p) => ({ offers: p.offers ?? [] }),
  season_returned: (p) => ({ offers: p.offers ?? [] }),
  offer_removed: (p) => ({ offers: p.offers ?? [] }),
};

function describe(row: EventRow) {
  const p = JSON.parse(row.payload) as Record<string, unknown>;
  return {
    seq: row.seq, stream: row.country === null ? "seasons" : "availability", kind: row.kind,
    season: p.season ?? null, country: row.country, detectedAt: iso(row.detected_at), newsSince: iso(p.newsSince), alert: p.alert === true,
    premiereDate: p.premiereDate ?? null, premiereAt: iso(p.premiereAt),
    ...DETAILS[row.kind]?.(p),
    ...(row.oversized ? { truncated: true } : {}),
  };
}

interface CountryOffers { offers: string[]; stale: Record<string, { seen: number; state: string }> | null }

function offersOf({ offers, stale }: CountryOffers) {
  return offers.map((offer) => {
    const [service, type, addon] = offer.split("|");
    const miss = stale?.[offer];
    return {
      service, type, ...(addon ? { addon } : {}),
      // Missing from the latest replies. Unconfirmed: nobody can say whether it is gone.
      ...(miss ? { lastSeenAt: iso(miss.seen) } : {}), ...(miss?.state === "unconfirmed" ? { unconfirmed: true } : {}),
    };
  });
}

/** The newest seasons within the room, far beyond any show seen so far. What is
 *  left out is unknown to the app, not removed. */
function newestThatFit<T extends { number: number }>(room: { left: number }, all: T[]): { kept: T[]; truncated: boolean } {
  const kept: T[] = [];
  for (const season of all.sort((a, b) => b.number - a.number)) {
    const length = size(season) + 1;
    if (length > room.left) return { kept, truncated: true };
    room.left -= length;
    kept.unshift(season);
  }
  return { kept, truncated: false };
}

function stateOf(show: ShowRow, row: StateRow, rc: RequestContext, epoch: number) {
  const tv = row.tv === null ? null : JSON.parse(row.tv) as ShowSnapshot;
  const byCountry = JSON.parse(row.offers ?? "{}") as Record<string, CountryOffers>;
  const fresh = show.season_fresh === 1;

  // Season data first: offers get only the room it leaves.
  const room = { left: STATE_BYTES - KB };
  const seasons = newestThatFit(room, (tv?.seasons ?? []).map(({ number, endDate }) => {
    const premiere = premiereOf(tv!, number);
    return { number, premiereDate: premiere?.date ?? null, premiereAt: iso(premiere?.at), endDate };
  }));
  const offers = newestThatFit(room, !rc.flags.motnEnabled ? []
    : Object.entries(byCountry).map(([number, listed]) => ({ number: Number(number), offers: offersOf(listed) })));
  return {
    fresh,
    state: {
      name: tv?.name ?? null, status: tv?.status ?? null,
      seasons: {
        validatedAt: iso(row.validated_at), fresh,
        refreshPending: !fresh && rc.flags.tvmazeEnabled && show.effective_monitoring === 1,
        list: seasons.kept, ...(seasons.truncated ? { truncated: true } : {}),
      },
      // A season that isn't listed is unknown, never unavailable (#26 §4.5).
      availability: {
        status: !rc.flags.motnEnabled ? "off" : offers.kept.length > 0 || offers.truncated ? "known" : "unknown",
        validatedAt: iso(row.offers_validated_at),
        fresh: show.offers_fresh === 1,
        seasons: offers.kept, ...(offers.truncated ? { truncated: true } : {}),
      },
    },
    // Seasons that were left out haven't reached the app, so there is nothing to confirm.
    ...(fresh && !seasons.truncated && show.monitoring_id !== null
      ? { stateAck: `${epoch}.${show.monitoring_id}.${row.revision}.${row.validated_at}` } : {}),
  };
}

/** One page: both streams in order of time, each with its own cursor. `cut`: the
 *  database may have held back later rows, of either stream. */
function pageOf(show: ShowRow, rows: EventRow[], cut: boolean) {
  const events: object[] = [];
  const last = { season: show.season_from, offers: show.offers_from };
  const taken = { season: 0, offers: 0 };
  const more = { season: cut && show.season_from !== null, offers: cut && show.offers_from !== null };
  let used = 0;
  let oversized = false;
  let full = false;
  for (const row of rows) {
    const stream = row.country === null ? "season" : "offers";
    if (full || taken[stream] === PAGE_EVENTS) {
      more[stream] = true;
      continue;
    }
    const event = describe(row);
    const length = size(event) + 1;
    if (events.length > 0 && used + length > PAGE_BYTES) {
      full = true;
      more[stream] = true;
      continue;
    }
    events.push(event);
    used += length;
    taken[stream]++;
    last[stream] = row.seq;
    oversized ||= row.oversized === 1;
  }
  return { events, more, last, oversized };
}

/** Names for the services in the answer. One without a name isn't listed. */
function namesFor(shows: object[], all: { service: string; name: string }[]): Record<string, string> {
  const used = new Set<string>();
  for (const { events = [], state } of shows as { events?: { offers?: { service: string }[] }[]; state?: { availability: { seasons: { offers: { service: string }[] }[] } } }[]) {
    for (const { offers = [] } of [...events, ...(state?.availability.seasons ?? [])]) for (const o of offers) used.add(o.service);
  }
  return Object.fromEntries(all.filter((n) => used.has(n.service)).slice(0, MAX_NAMES).map((n) => [n.service, n.name]));
}

// ------------------------------------------------------------- handler

/** The app's proof that it has saved fresh state. Only data checked since the
 *  show's present monitoring began counts, and only what we could have sent. */
async function applyAcks(rc: RequestContext, id: string, acks: { show: number; ack: Ack }[]): Promise<void> {
  if (acks.length === 0) return;
  await commit(rc, (g) => [rc.env.DB.prepare(
    `UPDATE watchlist_associations SET needs_fresh_state = 0
      WHERE installation_id = ?1 AND needs_fresh_state = 1 AND effective_monitoring = 1
        AND EXISTS (SELECT 1 FROM json_each(?2) j JOIN provider_snapshots p
                       ON p.show_id = watchlist_associations.show_id AND p.provider = 'tvmaze' AND p.scope = ''
                     WHERE json_extract(j.value, '$[0]') = watchlist_associations.show_id
                       AND json_extract(j.value, '$[1]') = watchlist_associations.monitoring_id
                       AND json_extract(j.value, '$[2]') <= p.revision
                       AND json_extract(j.value, '$[3]') BETWEEN watchlist_associations.monitored_since AND p.last_validated_at)
        AND ${g.where}`,
  ).bind(id, JSON.stringify(acks.map(({ show, ack }) => [show, ack.monitoringId, ack.revision, ack.validatedAt])))], installationGuard(rc));
}

export async function handleReconcile(rc: RequestContext): Promise<Response> {
  const { installationId } = requireAuth(rc);
  const db = rc.env.DB;
  const request = parseRequest(parseJson(rc));
  const { eventEpoch: epoch } = await readJournalFlagsUncached(rc.env.JOURNAL);
  // Cursors of another epoch mean nothing here: a restore may have given their
  // numbers to other events.
  const known = request.epoch === epoch;
  await applyAcks(rc, installationId, request.shows.flatMap((s) => (s.ack?.epoch === epoch ? [{ show: s.id, ack: s.ack }] : [])));

  const params = [
    installationId,
    JSON.stringify(request.shows.map((s) => [s.id, known ? s.after : null, known ? s.availabilityAfter : null, s.wantState ? 1 : 0, s.version])),
    request.country, known ? request.upTo : null, rc.flags.motnEnabled ? 1 : 0, rc.flags.tvmazeEnabled ? 1 : 0,
  ] as const;
  const [heads, showRows, eventRows, stateRows, results, names] = await readBatch(db, rc.ctx, [
    db.prepare(
      `SELECT current_revision, country, (SELECT CAST(value AS INTEGER) FROM config WHERE key = 'epoch_mirror') AS epoch,
              MAX(COALESCE((SELECT MAX(seq) FROM events), 0), COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key = 'events_floor'), 0)) AS top
         FROM installations WHERE id = ?`,
    ).bind(installationId),
    db.prepare(
      `WITH ${SHOWS} SELECT ord, associated, pending, ok,
              ok = 1 AND ?6 AND effective_monitoring = 1 AND season_fresh = 0 AND COALESCE(checked_at < ${NOW_MS} - ${RETRY_REFRESH}, 0) AS refresh, version, season_fresh, offers_fresh, reset, gap, needs_state, season_from, season_end, offers_from, offers_end,
              monitoring_id, effective_monitoring FROM shown ORDER BY ord`,
    ).bind(...params),
    db.prepare(EVENTS).bind(...params),
    db.prepare(STATES).bind(...params),
    db.prepare(RESULTS).bind(installationId, JSON.stringify(known ? request.results : [])),
    db.prepare(`SELECT service, name FROM motn_services WHERE name IS NOT NULL AND country = (SELECT country FROM installations WHERE id = ?) ORDER BY service`).bind(installationId),
  ]) as unknown as [Head[], ShowRow[], EventRow[], StateRow[], { seq: number; result: string }[], { service: string; name: string }[]];
  const head = heads[0];
  if (!head) return json(401, { error: "unauthenticated" });
  // A restored database that the runbook hasn't finished with.
  if (head.epoch !== epoch) throw unavailable();

  const events = Map.groupBy(eventRows, (e) => e.ord);
  const states = new Map(stateRows.map((s) => [s.ord, s]));
  // The last show whose events the database may have cut off.
  const picked = eventRows[0]?.picked ?? 0;
  const cut = eventRows.length < picked || picked === READ_EVENTS ? eventRows.at(-1)!.ord : Infinity;

  const shows: object[] = [];
  let used = 0;
  let eventCount = 0;
  let stateCount = 0;
  let full = false;
  for (const [ord, { id: tvmazeId }] of request.shows.entries()) {
    const show = showRows[ord]!;
    if (!full && !show.ok) {
      shows.push({ tvmazeId, status: show.pending ? "pending" : show.associated ? "inactive" : "not_monitored" });
      continue;
    }
    // The first show always fits. If its rows were cut off, its page says so.
    const first = used === 0;
    full ||= ord >= cut && !first;
    if (!full) {
      const page = pageOf(show, events.get(ord) ?? [], ord >= cut);
      const wantsState = show.needs_state === 1 || page.oversized;
      const row = states.get(ord);
      const current = wantsState && row ? stateOf(show, row, rc, epoch) : null;
      const answer = {
        tvmazeId, status: "ok", events: page.events,
        nextAfter: show.season_from === null ? head.top : page.more.season ? page.last.season : show.season_end,
        nextAvailabilityAfter: head.country === null ? null
          : show.offers_from === null ? head.top : page.more.offers ? page.last.offers : show.offers_end,
        more: page.more.season || page.more.offers,
        ...(show.reset || !known ? { cursorReset: true } : {}),
        ...(show.gap ? { gap: true } : {}),
        ...(current ? { state: current.state, stateVersion: show.version, ...monitoringId(show), ...(current.stateAck ? { stateAck: current.stateAck } : {}) } : {}),
      };
      const length = size(answer);
      full = !first && ((wantsState && !row) || eventCount + page.events.length > MAX_EVENTS ||
        stateCount + (current ? 1 : 0) > MAX_STATES || used + length > RESPONSE_BYTES);
      if (!full) {
        shows.push(answer);
        used += length;
        eventCount += page.events.length;
        if (current) stateCount++;
        continue;
      }
    }
    shows.push({ tvmazeId, status: "deferred" });
  }

  // Whether or not their state was sent: the app may have it already, from when
  // the last check was too recent to ask for another.
  const refresh = request.shows.filter((_, ord) => showRows[ord]!.refresh === 1).map((s) => s.id);
  if (refresh.length > 0) {
    rc.waitUntil(guardedBatch(db, rc.ctx, (g) => [
      workRequest(db, g, { kind: DETAIL_KIND, showIds: refresh, dueAt: rc.now, priority: PRIORITY.index }),
    ]).catch(() => undefined));
  }
  return json(200, {
    epoch, watchlistRevision: head.current_revision, country: head.country,
    upTo: known && request.upTo !== null ? Math.min(request.upTo, head.top) : head.top,
    ...(known ? {} : { cursorReset: true }),
    alertResults: results, serviceNames: namesFor(shows, names),
    shows,
  });
}
