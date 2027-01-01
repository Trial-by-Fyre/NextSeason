// POST /v1/reconcile (#27 §8): P4-2, P4-7, P4-51 to P4-64, P4-79, P4-80, P4-87, P4-94.

import { describe, expect, it } from "vitest";
import { projectInstallation } from "../src/projection";
import { EVENTS, STATES } from "../src/reconcile";
import { Client, watchlist, type Device } from "./api";
import { count, db, journal, setFlag, useFreshDatabases } from "./helpers";
import { dateIn, DAY, event, follower, HOUR, MINUTE, setOffers, setShow } from "./push-world";
import { seedInstallation, seedShows } from "./world";

useFreshDatabases();

type Show = Record<string, any>;
interface Ask { stateVersion?: string; tvmazeId: number; after?: number | null; availabilityAfter?: number | null; wantState?: boolean; stateAck?: string }
const c = new Client();
const post = (device: Device, body: object) => c.call("POST", "/v1/reconcile", { device, body });
async function ask(device: Device, shows: Ask[], change: object = {}) {
  const r = await post(device, { epoch: 1, country: "US", shows, ...change });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { epoch: number; watchlistRevision: number; country: string | null; upTo: number; cursorReset?: true; shows: Show[] };
}
const one = async (device: Device, show: Partial<Ask> = {}, change: object = {}) =>
  (await ask(device, [{ tvmazeId: 1, after: 0, availabilityAfter: 0, ...show }], change)).shows[0]!;
const seqs = (show: Show) => show.events.map((e: { seq: number }) => e.seq);
const sql = (text: string, ...params: unknown[]) => db().prepare(text).bind(...params).run();
const validated = (ms: number, provider = "tvmaze") =>
  sql(`UPDATE provider_snapshots SET last_validated_at = ?, last_checked_at = ? WHERE provider = ?`, Date.now() - ms, Date.now() - ms, provider);
const flag = () => count(`SELECT needs_fresh_state FROM watchlist_associations`);
/** Many events at once, straight into the table. */
const fill = (shows: number, each: number, country: string | null = null) => sql(
  `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
   INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard)
   SELECT 'f' || COALESCE(?3, '') || i || ':' || lower(hex(randomblob(8))), 1 + i % ?2, 'season_scheduled', ?3, '{"season":1,"alert":false}', 0, 'g' FROM n`,
  shows * each, shows, country);

describe("request", () => {
  it("refuses wrong types, duplicates and more than 200 shows", async () => {
    const d = await follower([1]);
    const show = { tvmazeId: 1, after: 0, availabilityAfter: 0 };
    for (const body of [
      {}, { epoch: "1", country: "US", shows: [] }, { epoch: 1, country: "us", shows: [] }, { epoch: 1, country: "US" },
      { epoch: 1, country: "US", shows: [{ ...show, after: -1 }] }, { epoch: 1, country: "US", shows: [{ ...show, after: "3" }] },
      { epoch: 1, country: "US", shows: [{ ...show, wantState: 1 }] }, { epoch: 1, country: "US", shows: [{ ...show, tvmazeId: 0 }] },
      { epoch: 1, country: "US", shows: [show, show] }, { epoch: 1, country: "US", shows: [null] }, { epoch: 1, country: "US", upTo: 1.5, shows: [] },
      { epoch: 1, country: "US", shows: Array.from({ length: 201 }, (_, i) => ({ ...show, tvmazeId: i + 1 })) },
    ]) expect((await post(d, body)).status, JSON.stringify(body).slice(0, 90)).toBe(400);
    expect((await ask(d, [])).shows).toEqual([]);
  });

  it("fits 200 shows with long cursors and acks in the body limit", async () => {
    const d = await follower([1]);
    const r = await ask(d, Array.from({ length: 200 }, (_, i) => ({
      tvmazeId: 90_000_000 + i, after: 999_999_999, availabilityAfter: 999_999_999, wantState: false,
      stateAck: `1.${"a".repeat(32)}.123456.1767225600000`,
    })));
    expect(r.shows.every((s) => s.status === "not_monitored")).toBe(true);
  });
});

describe("statuses and streams", () => {
  it("P4-51: without cursors, sends the state and no old events", async () => {
    await setShow(1, [[1, "2024-01-01"], [2, dateIn(30 * DAY), Date.now() + 30 * DAY]]);
    const d = await follower([1]);
    await event(1, "season_scheduled");
    const last = await event(1, "season_available", { offers: [] }, { country: "US" });
    const show = await one(d, { after: null, availabilityAfter: null });
    expect(show).toMatchObject({ status: "ok", events: [], nextAfter: last, nextAvailabilityAfter: last, more: false });
    expect(show.state).toMatchObject({ name: "The Show", status: "Running" });
    expect(show.state.seasons.list).toMatchObject([{ number: 1, premiereDate: "2024-01-01", premiereAt: null }, { number: 2 }]);
    expect(show.cursorReset).toBeUndefined();
    expect(seqs(await one(d, { after: last, availabilityAfter: last }))).toEqual([]);
  });

  it("P4-2, P4-7, P4-61: returns every kind in order, alert or not, with push off, and only documented fields", async () => {
    await setShow(1, [[2, "2027-03-01"]]);
    const d = await follower([1], { token: null });
    const a = await event(1, "season_date_changed", { alert: false, previousDate: "2027-02-01", premiereDate: "2027-03-01", broadcaster: { id: 1 }, secret: 1 });
    const b = await event(1, "season_available", { offers: [{ service: "netflix", type: "subscription" }], previousCheckAt: 5 }, { country: "US" });
    await event(1, "season_available", { offers: [] }, { country: "JP" });
    const x = await event(1, "from_the_future", { odd: 1 });
    const show = await one(d);
    expect(seqs(show)).toEqual([a, b, x]);
    expect(show.events[0]).toEqual({
      seq: a, stream: "seasons", kind: "season_date_changed", season: 2, country: null, detectedAt: expect.any(String), newsSince: expect.any(String),
      alert: false, premiereDate: "2027-03-01", premiereAt: null, previousDate: "2027-02-01", replacesPremiere: false,
    });
    expect(show.events[1]).toMatchObject({ stream: "availability", country: "US", offers: [{ service: "netflix", type: "subscription" }] });
    expect(JSON.stringify(show)).not.toMatch(/secret|odd|broadcaster|previousCheckAt/);
    expect(show.state).toBeUndefined();
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(0);
  });

  it("P4-58, P4-56: another installation's show and an unknown one look the same; paused ones send nothing", async () => {
    await setShow(1, [[2, null]]);
    await setShow(2, [[2, null]]);
    await follower([2]);
    const d = await follower([1, 3]);
    await event(1, "season_announced");
    await sql(`UPDATE watchlist_associations SET state = 'paused' WHERE show_id = 1`);
    await sql(`UPDATE watchlist_associations SET eligible = 0 WHERE show_id = 3`);
    const { shows } = await ask(d, [1, 2, 3, 4].map((tvmazeId) => ({ tvmazeId, after: 0, availabilityAfter: 0 })));
    expect(shows).toEqual([
      { tvmazeId: 1, status: "inactive" }, { tvmazeId: 2, status: "not_monitored" }, { tvmazeId: 3, status: "inactive" }, { tvmazeId: 4, status: "not_monitored" },
    ]);
    await sql(`UPDATE watchlist_associations SET state = 'active', needs_fresh_state = 1 WHERE show_id = 1`);
    const back = await one(d);
    expect(back.events.length).toBe(1);
    expect(back.state).toBeDefined();
  });

  it("P4-64: an old cursor can't bring events from before the show was added or the country changed", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    await event(1, "season_announced");
    const added = await event(1, "season_available", { offers: [] }, { country: "US" });
    await sql(`UPDATE watchlist_associations SET baseline_seq = ?`, added);
    const a = await event(1, "season_scheduled");
    const moved = await event(1, "season_available", { offers: [] }, { country: "US" });
    await sql(`UPDATE installations SET country_baseline_seq = ?`, moved);
    const b = await event(1, "season_returned", { offers: [] }, { country: "US" });
    const show = await one(d);
    expect(seqs(show)).toEqual([a, b]);
    // What the old cursor asked for isn't sent, so the state stands in for it, once.
    expect(show.state).toBeDefined();
    expect((await one(d, { after: added, availabilityAfter: moved })).state).toBeUndefined();
    expect((await one(d, { after: added, availabilityAfter: moved - 1 })).state).toBeDefined();
  });

  it("P4-59: a changed country ignores the old country's cursor and sends the new one's state", async () => {
    await setShow(1, [[2, "2024-01-01"]]);
    await setOffers(1, 2, { US: ["netflix|subscription|"], GB: ["sky|subscription|"] });
    await setFlag("motn_enabled", "1");
    const d = await follower([1], { country: "GB" });
    await event(1, "season_available", { offers: [] }, { country: "GB" });
    const top = await event(1, "season_scheduled");
    const r = await ask(d, [{ tvmazeId: 1, after: 0, availabilityAfter: 1 }], { country: "US" });
    expect(r.country).toBe("GB");
    expect(seqs(r.shows[0]!)).toEqual([top]);
    expect(r.shows[0]).toMatchObject({ nextAvailabilityAfter: top });
    expect(r.shows[0]!.state.availability.seasons).toEqual([{ number: 2, offers: [{ service: "sky", type: "subscription" }] }]);
  });

  it("has no availability stream before the country is known", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    await sql(`UPDATE installations SET country = NULL`);
    const a = await event(1, "season_announced");
    await event(1, "season_available", { offers: [] }, { country: "US" });
    const show = await one(d, { availabilityAfter: null }, { country: null });
    expect(seqs(show)).toEqual([a]);
    expect(show.nextAvailabilityAfter).toBeNull();
    expect(show.state).toBeUndefined();
  });
});

describe("epochs and gaps", () => {
  it("P4-60, P4-87: a wrong epoch or an impossible cursor resets: state only, no old events", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    const top = await event(1, "season_announced");
    const wrong = await ask(d, [{ tvmazeId: 1, after: 0, availabilityAfter: 0 }], { epoch: 7, upTo: 0 });
    expect(wrong).toMatchObject({ epoch: 1, upTo: top, cursorReset: true });
    for (const show of [wrong.shows[0]!, await one(d, { after: top + 1 }), await one(d, { availabilityAfter: top + 1 })]) {
      expect(show).toMatchObject({ cursorReset: true, events: [], nextAfter: top, nextAvailabilityAfter: top });
      expect(show.state).toBeDefined();
    }
  });

  it("P4-60: below the events floor says gap, with state and what is left", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    await event(1, "season_announced");
    const b = await event(1, "season_scheduled");
    await sql(`DELETE FROM events WHERE seq < ?`, b);
    await sql(`INSERT INTO config (key, value) VALUES ('events_floor', ?)`, String(b - 1));
    const show = await one(d);
    expect(show).toMatchObject({ gap: true });
    expect(seqs(show)).toEqual([b]);
    expect(show.state).toBeDefined();
    expect((await one(d, { after: b, availabilityAfter: b })).gap).toBeUndefined();
  });

  it("answers 503 while the main database isn't at the journal's epoch", async () => {
    const d = await follower([1]);
    await journal().prepare(`UPDATE flags SET event_epoch = 2`).run();
    expect((await post(d, { epoch: 2, country: "US", shows: [] })).status).toBe(503);
  });
});

describe("state", () => {
  it("P4-57, P4-62: says when seasons are stale, and brings the check forward once in 30 minutes", async () => {
    await setFlag("tvmaze_enabled", "1");
    await setShow(1, [[2, null]]);
    const d = await follower([1], { since: Date.now() - DAY });
    await sql(`INSERT INTO work_items (id, kind, show_id, scope, due_at, state, created_at) VALUES ('w', 'tvmaze_detail', 1, '', ?, 'idle', 0)`, Date.now() + DAY);
    const due = () => count(`SELECT due_at FROM work_items WHERE id = 'w'`);

    await validated(20 * MINUTE);
    await sql(`UPDATE watchlist_associations SET monitored_since = ?`, Date.now() - 10 * MINUTE);
    const soon = await one(d, { wantState: true });
    expect(soon.state.seasons).toMatchObject({ fresh: false, refreshPending: true });
    expect(soon.stateAck).toBeUndefined();
    await c.settle();
    expect(await due()).toBeGreaterThan(Date.now());

    await validated(49 * HOUR);
    await one(d, { wantState: true });
    await c.settle();
    expect(await due()).toBeLessThanOrEqual(Date.now());

    // 4C-G2: the app has this state already, from when the check was too recent.
    await validated(49 * HOUR);
    await sql(`UPDATE provider_snapshots SET last_checked_at = ?`, Date.now() - 20 * MINUTE);
    await sql(`UPDATE work_items SET due_at = ?`, Date.now() + DAY);
    const { stateVersion } = await one(d, { wantState: true });
    await c.settle();
    expect(await due()).toBeGreaterThan(Date.now());
    await sql(`UPDATE provider_snapshots SET last_checked_at = ?`, Date.now() - 31 * MINUTE);
    for (const [held, change] of [[true, "backoff_until = 9e15"], [false, "backoff_until = NULL"]] as const) {
      await sql(`UPDATE work_items SET due_at = ?, ${change}`, Date.now() + DAY);
      expect((await one(d, { stateVersion })).state).toBeUndefined();
      await c.settle();
      expect(await due() > Date.now()).toBe(held);
    }
    await sql(`UPDATE work_items SET due_at = ?`, Date.now() + DAY);
    await sql(`UPDATE watchlist_associations SET eligible = 0`);
    await one(d, { stateVersion });
    await sql(`UPDATE watchlist_associations SET eligible = 1`);
    await setFlag("tvmaze_enabled", "0");
    await one(d, { stateVersion });
    await c.settle();
    expect(await due()).toBeGreaterThan(Date.now());
    expect((await one(d, { wantState: true })).state.seasons).toMatchObject({ fresh: false, refreshPending: false });
  });

  it("P4-62: availability is off, unknown or known, and unconfirmed offers are marked", async () => {
    await setShow(1, [[1, "2024-01-01"], [2, "2025-01-01"]]);
    const d = await follower([1]);
    const availability = async () => (await one(d, { wantState: true })).state.availability;
    await setOffers(1, 2, { US: ["netflix|subscription|", "prime|addon|hbo", "hulu|subscription|"], JP: ["unext|subscription|"] });
    expect(await availability()).toMatchObject({ status: "off", seasons: [] });
    await setFlag("motn_enabled", "1");
    await validated(HOUR, "motn");
    await sql(`UPDATE provider_snapshots SET snapshot_json = json_set(snapshot_json, '$.seasons."2".stale',
      json('{"US":{"prime|addon|hbo":{"seen":0,"state":"unconfirmed"},"hulu|subscription|":{"seen":0,"state":"pending"}}}')) WHERE provider = 'motn'`);
    const seen = new Date(0).toISOString();
    expect(await availability()).toEqual({
      status: "known", fresh: true, validatedAt: expect.any(String), seasons: [{
        number: 2, offers: [
          { service: "netflix", type: "subscription" }, { service: "prime", type: "addon", addon: "hbo", lastSeenAt: seen, unconfirmed: true },
          { service: "hulu", type: "subscription", lastSeenAt: seen },
        ],
      }],
    });
    await setOffers(1, 2, { JP: ["unext|subscription|"] });
    expect(await availability()).toMatchObject({ status: "unknown", seasons: [] });
    await sql(`DELETE FROM provider_snapshots WHERE provider = 'motn'`);
    expect(await availability()).toMatchObject({ status: "unknown", validatedAt: null, fresh: false });
  });

  it("answers for a show without any data yet", async () => {
    await seedShows([1]);
    const d = await follower([1]);
    expect((await one(d, { after: null })).state).toMatchObject({ name: null, status: null, seasons: { validatedAt: null, fresh: false, list: [] } });
  });
});

describe("state that changes without an event", () => {
  it("sends the first data of a new show, and later silent changes, once each", async () => {
    await seedShows([1]);
    const d = await follower([1]);
    let show = await one(d, { after: null, availabilityAfter: null });
    const next = async () => {
      const r = await one(d, { after: show.nextAfter, availabilityAfter: show.nextAvailabilityAfter, stateVersion: show.stateVersion });
      if (r.state) show = r;
      return r.state;
    };
    expect(show).toMatchObject({ stateVersion: "0.off.off", state: { name: null } });
    expect(await next()).toBeUndefined();
    await setShow(1, [[2, "2025-01-01"]]);
    expect(await next()).toMatchObject({ name: "The Show", availability: { status: "off" } });
    expect(await next()).toBeUndefined();
    await setFlag("motn_enabled", "1");
    expect(await next()).toMatchObject({ availability: { status: "unknown" } });
    // A show that MotN doesn't know isn't sent at every launch.
    expect(await next()).toBeUndefined();
    await setOffers(1, 2, { US: ["netflix|subscription|"] });
    expect(await next()).toMatchObject({ availability: { status: "known" } });
    await sql(`UPDATE provider_snapshots SET revision = revision + 1 WHERE provider = 'motn'`);
    expect(await next()).toBeDefined();
    expect(await next()).toBeUndefined();
  });

  it("says when data has become fresh or old, though its content is the same", async () => {
    await setFlag("motn_enabled", "1");
    await setShow(1, [[2, "2025-01-01"]]);
    await setOffers(1, 2, { US: ["netflix|subscription|"] });
    const d = await follower([1], { since: Date.now() - 30 * DAY });
    await validated(3 * DAY);
    await validated(20 * DAY, "motn");
    let stateVersion: string | undefined;
    const fresh = async () => {
      const { state, ...r } = await one(d, stateVersion ? { stateVersion } : { wantState: true });
      stateVersion = r.stateVersion ?? stateVersion;
      return state && [state.seasons.fresh, state.seasons.refreshPending, state.availability.fresh];
    };
    expect(await fresh()).toEqual([false, false, false]);
    await setFlag("tvmaze_enabled", "1");
    expect(await fresh()).toEqual([false, true, false]);
    await validated(0);
    expect(await fresh()).toEqual([true, false, false]);
    await validated(HOUR, "motn");
    expect(await fresh()).toEqual([true, false, true]);
    expect(await fresh()).toBeUndefined();
    await validated(49 * HOUR);
    expect(await fresh()).toEqual([false, true, true]);
  });

  it("P4-56: paused and resumed through sync and projection: nothing meanwhile, then events and state", async () => {
    await setFlag("tvmaze_enabled", "1");
    await setShow(1, [[2, null]]);
    await validated(0);
    const d = await c.register();
    let revision = 0;
    const sync = async (state: "active" | "paused") => {
      expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(++revision, [1], { state }) })).status).toBe(200);
    };
    await sync("active");
    await c.settle();
    await sql(`UPDATE watchlist_associations SET eligible = 0`);
    await sql(`UPDATE installations SET projection_due_at = 1`);
    expect(await one(d)).toEqual({ tvmazeId: 1, status: "pending" });
    await projectInstallation(c.env, d.installationId);
    await c.settle();
    const first = await one(d, { after: null, availabilityAfter: null });
    expect(first.status).toBe("ok");
    await sync("paused");
    await projectInstallation(c.env, d.installationId);
    await c.settle();
    const missed = await event(1, "season_scheduled");
    const cursors = { after: first.nextAfter, availabilityAfter: first.nextAvailabilityAfter, stateVersion: first.stateVersion };
    expect(await one(d, cursors)).toEqual({ tvmazeId: 1, status: "inactive" });
    await sync("active");
    await projectInstallation(c.env, d.installationId);
    await c.settle();
    const back = await one(d, cursors);
    expect(seqs(back)).toEqual([missed]);
    expect(back.state.seasons).toMatchObject({ fresh: false, refreshPending: true });
  });
});

describe("clearing needs_fresh_state (P4-54, P4-55)", () => {
  async function returning() {
    await setFlag("tvmaze_enabled", "1");
    await setShow(1, [[2, null]]);
    await validated(MINUTE);
    const d = await follower([1], { since: Date.now() - HOUR });
    await sql(`UPDATE watchlist_associations SET needs_fresh_state = 1`);
    return d;
  }

  it("keeps the flag until the app returns the answer, and repeats the state until then", async () => {
    const d = await returning();
    const first = await one(d);
    const again = await one(d);
    expect(first.stateAck).toMatch(/^1\.[0-9a-f]{32}\.1\.\d+$/);
    expect(again).toEqual(first);
    expect(await flag()).toBe(1);
    // Newer data doesn't spoil it: what changed since has its own event.
    await sql(`UPDATE provider_snapshots SET revision = revision + 1, last_validated_at = ?`, Date.now());
    const after = await one(d, { stateAck: first.stateAck });
    expect(await flag()).toBe(0);
    expect(after.state).toBeUndefined();
  });

  it("ignores an answer once the show was paused, removed, or the database restored", async () => {
    const d = await returning();
    const { stateAck } = await one(d);
    const expectKept = async (ack: unknown = stateAck) => {
      expect((await one(d, { stateAck: ack as string })).state).toBeDefined();
      expect(await flag()).toBe(1);
    };
    const [epoch, id, revision, at] = (stateAck as string).split(".");
    await expectKept("nonsense");
    await expectKept(`2.${id}.${revision}.${at}`);
    await expectKept(`${epoch}.${"0".repeat(32)}.${revision}.${at}`);
    await expectKept(`${epoch}.${id}.${Number(revision) + 1}.${at}`);
    await expectKept(`${epoch}.${id}.${revision}.${Number(at) + 1}`);
    await expectKept(`${epoch}.${id}.${revision}.${Date.now() - 2 * HOUR}`);
    await sql(`UPDATE watchlist_associations SET monitored_since = ?`, Date.now());
    await expectKept();
    // Paused and resumed, through the real projection.
    await sql(`UPDATE watchlist_associations SET state = 'paused'`);
    await projectInstallation(c.env, d.id);
    await one(d, { stateAck });
    expect(await flag()).toBe(1);
    await sql(`UPDATE watchlist_associations SET state = 'active'`);
    await projectInstallation(c.env, d.id);
    await validated(0);
    await expectKept();
    await one(d, { stateAck: (await one(d)).stateAck });
    expect(await flag()).toBe(0);
  });

  it("another installation can't use the answer", async () => {
    const d = await returning();
    const { stateAck } = await one(d);
    const other = await follower([1], { since: Date.now() - HOUR });
    await one(other, { stateAck });
    expect(await flag()).toBe(1);
  });
});

describe("pages and limits", () => {
  it("P4-52, P4-53: pages without gaps or repeats, and the same request gives the same answer", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    await fill(1, 250);
    await fill(1, 130, "US");
    const got: number[] = [];
    let show: Show = { nextAfter: 0, nextAvailabilityAfter: 0, more: true };
    let pages = 0;
    while (show.more) {
      const cursors = { after: show.nextAfter, availabilityAfter: show.nextAvailabilityAfter };
      show = await one(d, cursors);
      expect(await one(d, cursors)).toEqual(show);
      got.push(...seqs(show));
      pages++;
    }
    expect(pages).toBe(3);
    expect(got.length).toBe(380);
    expect(new Set(got).size).toBe(380);
  });

  it("P4-94: upTo ends the streams, and a cursor beyond it never moves back", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    const a = await event(1, "season_announced");
    const b = await event(1, "season_scheduled");
    const show = await one(d, {}, { upTo: a });
    expect(seqs(show)).toEqual([a]);
    expect(show).toMatchObject({ nextAfter: a, more: false });
    expect(await one(d, { after: b, availabilityAfter: b }, { upTo: a })).toMatchObject({ events: [], nextAfter: b, nextAvailabilityAfter: b });
    expect((await ask(d, [], { upTo: a })).upTo).toBe(a);
    expect((await ask(d, [], { upTo: b + 50 })).upTo).toBe(b);
  });

  it("sends at most 50 states and 500 events, and defers the rest in order", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    for (const id of ids) await setShow(id, [[1, null]]);
    const d = await follower(ids);
    const states = (await ask(d, ids.map((tvmazeId) => ({ tvmazeId })))).shows;
    expect(states.map((s) => s.status)).toEqual([...Array(50).fill("ok"), ...Array(10).fill("deferred")]);
    await fill(60, 11);
    const events = (await ask(d, ids.map((tvmazeId) => ({ tvmazeId, after: 0, availabilityAfter: 0 })))).shows;
    expect(events.filter((s) => s.status === "ok").length).toBe(45);
    expect(events.findIndex((s) => s.status === "deferred")).toBe(45);
  });

  it("P4-63, P4-80: stays under 1 MB, truncates, and still moves on", async () => {
    await setFlag("motn_enabled", "1");
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const id of ids) {
      await setShow(id, [[1, "2020-01-01"]]);
      const offers = Array.from({ length: 220 }, (_, i) => `${"serviceü"}${i}|addon|${"x".repeat(40)}`);
      await sql(`INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, observed_at, last_good_at, last_checked_at, snapshot_hash)
        VALUES (?, 'motn', '', 1, ?, 0, 0, 0, '')`, id, JSON.stringify({ motnId: "m", seasons: Object.fromEntries(
        Array.from({ length: id === 1 ? 50 : 9 }, (_, n) => [n + 1, { title: "S", offers: { US: offers } }])) }));
    }
    const d = await follower(ids);
    for (let i = 0; i < 3; i++) await event(1, "season_available", { offers: Array.from({ length: 2000 }, (_, n) => ({ service: `service${n}`, type: "subscription" })) }, { country: "US" });
    const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

    const big = await one(d);
    expect(big.events.map((e: Show) => [e.truncated, e.offers])).toEqual([[true, []], [true, []], [true, []]]);
    expect(big.state.availability.truncated).toBe(true);
    expect(big.state.seasons).toMatchObject({ list: [{ number: 1 }] });
    expect(big.state.seasons.truncated).toBeUndefined();
    expect(size(big.state)).toBeLessThanOrEqual(512 * 1024);
    expect(big.state.availability.seasons.at(-1).number).toBe(50);

    const left = [...ids];
    const waiting = new Map(ids.map((id) => [id, { tvmazeId: id, wantState: true, after: 0, availabilityAfter: 0 }]));
    let requests = 0;
    while (left.length > 0) {
      const r = await ask(d, left.map((id) => waiting.get(id)!));
      expect(size(r)).toBeLessThanOrEqual(1024 * 1024);
      expect(r.shows[0]!.status).toBe("ok");
      left.splice(0, r.shows.filter((s) => s.status === "ok").length);
      requests++;
    }
    expect(requests).toBeGreaterThan(1);
  });

  it("4C-G1: season data never gives way to offers, and shortened season data can't be confirmed", async () => {
    await setFlag("tvmaze_enabled", "1");
    await setFlag("motn_enabled", "1");
    const all = (n: number): [number, string][] => Array.from({ length: n }, (_, i) => [i + 1, "2020-01-01"]);
    await setShow(1, all(60));
    const offers = Array.from({ length: 1200 }, (_, i) => `service${i}|addon|${"x".repeat(40)}`);
    await sql(`INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, observed_at, last_good_at, last_checked_at, snapshot_hash)
      VALUES (1, 'motn', '', 1, ?, 0, 0, 0, '')`, JSON.stringify({ motnId: "m", seasons: Object.fromEntries(
      Array.from({ length: 20 }, (_, n) => [n + 41, { title: "S", offers: { US: offers } }])) }));
    await validated(0);
    const d = await follower([1], { since: Date.now() - HOUR });
    await sql(`UPDATE watchlist_associations SET needs_fresh_state = 1`);
    const show = await one(d);
    expect(show.state.seasons.list).toHaveLength(60);
    expect(show.state.seasons.truncated).toBeUndefined();
    expect(show.state.availability).toMatchObject({ status: "known", truncated: true });
    expect(show.stateAck).toBeDefined();

    await setShow(1, all(9000));
    await validated(0);
    const cut = await one(d);
    expect(cut.state.seasons).toMatchObject({ fresh: true, truncated: true });
    expect(cut.state.seasons.list.at(-1).number).toBe(9000);
    expect(cut.state.availability).toMatchObject({ status: "known", truncated: true });
    expect(cut.stateAck).toBeUndefined();
    await one(d);
    expect(await flag()).toBe(1);
  });

  it("4C-G3: reads no more for a long history than for one page", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    const reads = async () => {
      const params = [d.id, JSON.stringify([[1, 0, 0, 0, null]]), "US", null, 1, 1];
      const results = await Promise.all([EVENTS, STATES].map((q) => db().prepare(q).bind(...params).all()));
      return results.map((r) => r.meta.rows_read);
    };
    await fill(1, 150, "US");
    await fill(1, 150);
    const short = await reads();
    // Before, between and after the page: its own stream, and countries it doesn't ask for.
    await sql(`DELETE FROM events`);
    await fill(1, 10_000, "JP");
    await fill(1, 10_000);
    await fill(1, 10_000, "US");
    expect(await reads()).toEqual(short);
  });

  it("ends a page of events at 256 KB, with at least one event", async () => {
    await setShow(1, [[2, null]]);
    const d = await follower([1]);
    const offers = Array.from({ length: 1000 }, (_, n) => ({ service: `service${n}`, type: "subscription" }));
    for (let i = 0; i < 40; i++) await event(1, i % 2 ? "season_available" : "season_returned", { offers }, { country: i % 5 ? "US" : undefined });
    const got: number[] = [];
    let show: Show = { nextAfter: 0, nextAvailabilityAfter: 0, more: true };
    while (show.more) {
      show = await one(d, { after: show.nextAfter, availabilityAfter: show.nextAvailabilityAfter });
      expect(JSON.stringify(show).length).toBeLessThan(260 * 1024);
      expect(show.events.length).toBeGreaterThan(0);
      got.push(...seqs(show));
    }
    expect(got).toHaveLength(40);
    expect(new Set(got).size).toBe(40);
  });
});

it("never reads the whole events or snapshot table", async () => {
  for (const query of [EVENTS, STATES]) {
    const plan = await db().prepare(`EXPLAIN QUERY PLAN ${query}`).bind("x", "[]", "US", null, 1, 1).all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).filter((d) => /^SCAN (e|x|t|m|events|provider_snapshots)\b/.test(d))).toEqual([]);
    expect(plan.results.some((r) => r.detail.includes("INDEX events_stream (show_id=? AND country=? AND seq>? AND seq<?)"))).toBe(true);
  }
});

describe("P4-79: random paging", () => {
  /** What the contract (§8.5) asks of the app, in a few lines. */
  async function appCatchesUp(device: Device, ids: number[], seed: number, during: () => Promise<void>) {
    let state = seed;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    const cursors = new Map<number, Pick<Ask, "after" | "availabilityAfter">>(ids.map((id) => [id, id % 10 ? { after: 0, availabilityAfter: 0 } : { after: null, availabilityAfter: null }]));
    const store: number[] = [];
    const versions = new Map<number, string>();
    let queue = [...ids];
    let upTo: number | undefined;
    let requests = 0;
    while (queue.length > 0) {
      expect(++requests).toBeLessThan(200);
      const batch = queue.slice(0, 200);
      const body = { ...(upTo === undefined ? {} : { upTo }) };
      const shows = batch.map((tvmazeId) => ({ tvmazeId, ...cursors.get(tvmazeId)!, stateVersion: versions.get(tvmazeId) }));
      const r = await ask(device, shows, body);
      if (random() < 0.2) await during();
      if (random() < 0.2) continue; // the response was lost
      upTo ??= r.upTo;
      const front: number[] = [];
      const back: number[] = [];
      for (const s of r.shows) {
        if (s.status === "deferred") front.push(s.tvmazeId);
        else {
          store.push(...seqs(s));
          if (s.state) versions.set(s.tvmazeId, s.stateVersion);
          cursors.set(s.tvmazeId, { after: s.nextAfter, availabilityAfter: s.nextAvailabilityAfter });
          if (s.more) back.push(s.tvmazeId);
        }
      }
      queue = [...front, ...queue.slice(200), ...back];
    }
    return { store, versions, upTo: upTo! };
  }

  it("delivers every event exactly once with 1,000 shows, lost responses and news during paging", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
    const d = await seedInstallation();
    await sql(`UPDATE installations SET country = 'US'`);
    await sql(`INSERT INTO shows (id, validation, created_at, admitted_at) SELECT value, 'valid', 0, 0 FROM json_each(?)`, JSON.stringify(ids));
    await sql(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, monitored_since)
      SELECT ?, value, 'active', 0, value, 0, 1, 1, 1 FROM json_each(?)`, d.installationId, JSON.stringify(ids));
    await fill(1000, 2);
    await fill(300, 1, "US");
    await fill(300, 1, "JP");
    await fill(2, 230);
    await fill(1, 130, "US");
    for (const seed of [1, 7, 42]) {
      await sql(`DELETE FROM counters`);
      const { store, versions, upTo } = await appCatchesUp(d, ids, seed, () => fill(40, 1).then(() => undefined));
      // Shows without a cursor got their state instead of old events.
      expect(versions.size).toBe(100);
      const expected = await count(`SELECT COUNT(*) FROM events WHERE seq <= ? AND country IS NOT 'JP' AND show_id % 10 <> 0`, upTo);
      expect(store.length).toBe(expected);
      expect(new Set(store).size).toBe(expected);
      expect(Math.max(...store)).toBeLessThanOrEqual(upTo);
    }
  }, 60_000);
});
