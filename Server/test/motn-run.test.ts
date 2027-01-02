// MotN runner against a real local D1 and a fake MotN (#26 §7).

import { describe, expect, it } from "vitest";
import { getFlags } from "../src/config";
import { openContext } from "../src/db/guarded";
import { watchdog } from "../src/ops";
import { readAllowance } from "../src/motn/quota";
import { runMotn } from "../src/motn/run";
import { settleExpired } from "../src/quota";
import { CRON_MOTN, providerScheduled } from "../src/provider";
import type { ShowSnapshot } from "../src/tvmaze/seasons";
import { count, db, failingOn, faulty, journal, setFlag, setMaintenance, useFreshDatabases } from "./helpers";
import { activate, bucket, FakeMotn, owner, state, switchMotn, type FakeSeason } from "./motn-world";
import { FakeApns, fanOut, pushOn, run as push } from "./push-world";
import { seedAssociations, seedInstallation, seedToken } from "./world";

useFreshDatabases();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const yearOf = (date: string) => Number(date.slice(0, 4));

/** TVMaze's stored data for a show, and its episode list. */
async function tvmaze(motn: FakeMotn, id: number, seasons: Record<number, string>, imdb: string | null = `tt000000${id}`) {
  const snapshot: ShowSnapshot = {
    name: `Show ${id}`, status: "Running", broadcaster: null, imdb, firstEpisodes: {}, nextEpisode: null, derived: { kind: "returning" },
    seasons: Object.entries(seasons).map(([n, premiereDate]) => ({ number: Number(n), premiereDate, endDate: null })),
  };
  await db().prepare(
    `INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, snapshot_hash, revision, observed_at, last_good_at,
       last_checked_at, last_validated_at, write_seq)
     VALUES (?1, 'tvmaze', '', 1, ?2, 'h', 1, 0, 0, 0, ?3, 1)
     ON CONFLICT DO UPDATE SET snapshot_json = excluded.snapshot_json, revision = revision + 1`,
  ).bind(id, JSON.stringify(snapshot), Date.now()).run();
  motn.episodes.set(id, Object.entries(seasons).map(([n, date]) => [Number(n), 1, `Opening ${id}-${n}`, date]));
}
const season = (id: number, n: number, date: string, offers: FakeSeason["offers"]): FakeSeason => ({ title: `Season ${n}`, year: yearOf(date), offers, episodes: [`Opening ${id}-${n}`] });
/** The same show at MotN. */
function streaming(motn: FakeMotn, id: number, seasons: Record<number, [string, FakeSeason["offers"]]>, extra: object = {}) {
  const imdb = `tt000000${id}`;
  motn.shows.set(imdb, { id: `m${id}`, imdb, year: yearOf(Object.values(seasons)[0]![0]), seasons: Object.entries(seasons).map(([n, [date, offers]]) => season(id, Number(n), date, offers)), ...extra });
}
const NETFLIX: FakeSeason["offers"] = { us: [["netflix"]] };
const OLD = "2020-03-01";

/** Shows with one old season on Netflix in the US, one follower each, MotN on. */
async function setup(ids: number[] = [1], country = "US", status = "active") {
  const motn = new FakeMotn();
  const device = await seedInstallation({ status });
  if (status === "provisional") {
    await setFlag("provisional_enabled", "1");
    await db().prepare(`UPDATE installations SET provisional_expires_at = 9e15`).run();
  }
  await seedAssociations(device.installationId, ids);
  await db().prepare(`UPDATE watchlist_associations SET eligible = 1, monitored_since = 1`).run();
  await db().prepare(`UPDATE installations SET country = ?`).bind(country).run();
  for (const id of ids) {
    await tvmaze(motn, id, { 1: OLD });
    streaming(motn, id, { 1: [OLD, NETFLIX] });
  }
  expect(await activate()).toBe("done");
  return motn;
}
const run = async (motn: FakeMotn, key: string | undefined = "key", database = db()) =>
  runMotn({ db: database, journal: journal() }, await openContext(database), await getFlags(db()), key, motn.deps);
/** Lets time pass: everything stored moves into the past. */
async function later(ms: number) {
  await db().batch([
    db().prepare(`UPDATE motn_shows SET asked_at = asked_at - ?1, first_asked_at = first_asked_at - ?1, backoff_until = backoff_until - ?1, planned_at = 0`).bind(ms),
    db().prepare(`UPDATE quota_reservations SET created_at = created_at - ?1`).bind(ms),
    db().prepare(`UPDATE provider_state SET open_until = open_until - ?1, activated_at = activated_at - ?1`).bind(ms),
    db().prepare(`UPDATE motn_services SET first_seen_at = first_seen_at - ?1, last_seen_at = last_seen_at - ?1`).bind(ms),
    db().prepare(`UPDATE motn_presence SET negative_since = negative_since - ?1, removal_ready_at = removal_ready_at - ?1, last_seen_at = last_seen_at - ?1`).bind(ms),
    db().prepare(`UPDATE motn_freezes SET started_at = started_at - ?1, ends_at = ends_at - ?1`).bind(ms),
  ]);
  const { results } = await db().prepare(`SELECT show_id, snapshot_json, classifier_json FROM provider_snapshots WHERE provider = 'motn'`)
    .all<{ show_id: number; snapshot_json: string; classifier_json: string }>();
  const shift = (json: string) => json.replace(/\b1\d{12}\b/g, (t) => String(Number(t) - ms));
  for (const r of results) {
    await db().prepare(`UPDATE provider_snapshots SET snapshot_json = ?, classifier_json = ? WHERE provider = 'motn' AND show_id = ?`)
      .bind(shift(r.snapshot_json), shift(r.classifier_json), r.show_id).run();
  }
}
const runAll = async (motn: FakeMotn, times = 3) => { for (let i = 0; i < times; i++) { await run(motn); await db().prepare(`UPDATE quota_reservations SET created_at = 0`).run(); await db().prepare(`UPDATE motn_shows SET first_asked_at = 0`).run(); } };
const events = async () => (await db().prepare(`SELECT kind, show_id, country, payload_json FROM events ORDER BY seq`).all<{ kind: string; show_id: number; country: string; payload_json: string }>())
  .results.map((e) => `${e.kind} ${e.show_id} ${e.country} ${JSON.parse(e.payload_json).alert ? "alert" : "quiet"}`);
const snapshot = async (id = 1) => JSON.parse((await db().prepare(`SELECT snapshot_json AS s FROM provider_snapshots WHERE provider = 'motn' AND show_id = ?`).bind(id).first<{ s: string }>())!.s);
const show = (id = 1) => db().prepare(`SELECT * FROM motn_shows WHERE show_id = ?`).bind(id).first<Record<string, any>>();
const alerts = async () => (await db().prepare(`SELECT key FROM alerts WHERE state = 'open' ORDER BY key`).all<{ key: string }>()).results.map((r) => r.key);

describe("a run", () => {
  it("fetches the services once and a show once, keeps every country, and is silent at first", async () => {
    const motn = await setup();
    await run(motn);
    expect(motn.calls).toEqual(["/v4/countries", "/v4/shows/tt0000001"]);
    expect(await snapshot()).toEqual({ motnId: "m1", seasons: { 1: { title: "Season 1", offers: { US: ["netflix|subscription|"] } } } });
    expect([await events(), (await show())!.status, (await bucket())!.used]).toEqual([[], "ok", 2]);
    await run(motn);
    expect(motn.calls).toHaveLength(2);
    expect(await count(`SELECT COUNT(*) FROM quota_reservations WHERE state = 'committed'`)).toBe(2);
  });

  it("a released season reaches the phone with MotN's service names (#27)", async () => {
    const motn = await setup();
    await pushOn();
    await seedToken((await db().prepare(`SELECT id FROM installations`).first<{ id: string }>())!.id);
    await db().prepare(`UPDATE installations SET country_changed_at = 0`).run();
    motn.names = { netflix: "Netflix", apple: "Apple TV" };
    await run(motn);
    const checked = await count(`SELECT last_validated_at FROM provider_snapshots WHERE provider = 'motn'`);
    await later(3 * DAY);
    await tvmaze(motn, 1, { 1: OLD, 2: day(-1) });
    streaming(motn, 1, { 1: [OLD, NETFLIX], 2: [day(-1), { us: [["netflix"], ["apple", "buy"]] }] });
    await run(motn);
    const event = JSON.parse((await db().prepare(`SELECT payload_json AS p FROM events`).first<{ p: string }>())!.p) as { previousCheckAt: number };
    expect(event.previousCheckAt).toBe(checked);
    await fanOut();
    const apns = new FakeApns();
    await push(apns);
    expect(apns.texts).toEqual(["Season 2 is now available: Apple TV (buy), Netflix (subscription)."]);
    expect(apns.sent[0]!.headers.get("apns-collapse-id")).toMatch(/^av\.[0-9a-f]{32}$/);
  });

  it("a season released while the show is followed alerts once, also if two runs overlap (P3-73, P3-24)", async () => {
    const motn = await setup();
    await run(motn);
    await later(3 * DAY);
    await tvmaze(motn, 1, { 1: OLD, 2: day(-1) });
    streaming(motn, 1, { 1: [OLD, NETFLIX], 2: [day(-1), { us: [["netflix"], ["apple", "buy"]], jp: [["netflix"]] }] });
    const two = await Promise.all([run(motn), run(motn)]);
    expect(two.map((r) => r.skipped).filter(Boolean)).toEqual(["busy"]);
    expect(await events()).toEqual(["season_available 1 US alert"]); // nobody is in Japan
    expect(await count(`SELECT COUNT(*) FROM outbox`)).toBe(1);
    expect((await snapshot()).seasons[2].offers.JP).toEqual(["netflix|subscription|"]);
    await later(DAY);
    await run(motn);
    expect(await events()).toHaveLength(1);
  });

  it("a new season's release is looked up at once, before routine work (P3-116)", async () => {
    const motn = await setup([1, 2, 3, 4]);
    await runAll(motn, 2);
    await later(2 * DAY);
    motn.calls = [];
    await tvmaze(motn, 3, { 1: OLD, 2: day(-1) });
    await run(motn);
    expect(motn.lookups[0]).toBe("tt0000003");
  });

  it("new followers of a known show cost nothing, also in a country MotN doesn't list (P3-108, P3-39)", async () => {
    const motn = await setup();
    await run(motn);
    for (let i = 0; i < 10; i++) await seedAssociations((await seedInstallation()).installationId, [1]);
    await db().prepare(`UPDATE watchlist_associations SET eligible = 1`).run();
    await db().prepare(`UPDATE installations SET country = 'JP'`).run();
    await run(motn);
    expect(motn.lookups).toHaveLength(1);
    expect(await events()).toEqual([]);
  });

  it("nobody follows it any more, before the call or during it (P3-2, P3-83)", async () => {
    const motn = await setup();
    const stop = () => db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run();
    motn.onCall = async (path) => { if (path.includes("shows")) await stop(); };
    await run(motn);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots WHERE provider = 'motn'`)).toBe(1);
    await later(9 * DAY);
    motn.calls = [];
    await run(motn);
    expect(motn.lookups).toEqual([]);
    expect(await count(`SELECT COUNT(*) FROM motn_shows`) + await count(`SELECT COUNT(*) FROM motn_presence`)).toBe(0);
  });

  /** Runs `change` right before the step that starts the next call. */
  function beforeCall(change: () => Promise<unknown>): D1Database {
    let armed = false;
    return new Proxy(db(), { get(obj, prop) {
      const v = Reflect.get(obj, prop);
      if (prop === "prepare") return (sql: string) => {
        if (sql.includes("SET state = 'dispatched'")) armed = true;
        return obj.prepare(sql);
      };
      if (prop === "batch") return async (statements: D1PreparedStatement[]) => {
        if (armed) await change();
        armed = false;
        return obj.batch(statements);
      };
      return typeof v === "function" ? v.bind(obj) : v;
    } }) as D1Database;
  }
  const known = () => db().prepare(`INSERT INTO motn_services (country, service, first_seen_at, last_seen_at) VALUES ('US', 'netflix', ?1, ?1)`).bind(Date.now()).run();

  it("demand, the switch and the kind of follower are checked in the step that starts a call (§2.1)", async () => {
    const changes: [string, string, "active" | "provisional"][] = [
      ["the last follower leaves", `UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`, "active"],
      ["TVMaze no longer has the show", `UPDATE shows SET validation = 'invalid'`, "active"],
      ["MotN is switched off", `UPDATE config SET value = '0' WHERE key = 'motn_enabled'`, "active"],
      ["calls were stopped", `UPDATE provider_state SET stopped_reason = 'key_refused' WHERE provider = 'motn'`, "active"],
      ["only a provisional follower is left", `UPDATE installations SET status = 'provisional', provisional_expires_at = 9e15`, "active"],
      ["a provisional follower was attested", `UPDATE installations SET status = 'active', provisional_expires_at = NULL`, "provisional"],
    ];
    const motn = await setup([1], "US", "active");
    await setFlag("provisional_enabled", "1");
    await known();
    for (const [name, sql, status] of changes) {
      await db().batch([
        db().prepare(`UPDATE installations SET status = ?1, provisional_expires_at = CASE WHEN ?1 = 'provisional' THEN 9e15 END`).bind(status),
        db().prepare(`UPDATE watchlist_associations SET eligible = 1, effective_monitoring = 1`),
        db().prepare(`UPDATE shows SET validation = 'valid'`),
        db().prepare(`UPDATE config SET value = '1' WHERE key = 'motn_enabled'`),
        db().prepare(`UPDATE provider_state SET stopped_reason = NULL WHERE provider = 'motn'`),
      ]);
      await run(motn, "key", beforeCall(() => db().prepare(sql).run()));
      expect([name, motn.calls, await bucket()]).toMatchObject([name, [], { used: 0, reserved: 0, provisional_used: 0, reading_since: null }]);
    }
  });

  it("the services list isn't fetched if every show becomes invalid just before the call", async () => {
    const motn = await setup([1, 2]); // no known services, so the list comes first
    await run(motn, "key", beforeCall(() => db().prepare(`UPDATE shows SET validation = 'invalid'`).run()));
    expect(motn.calls).toEqual([]);
    expect(await bucket()).toMatchObject({ used: 0, reserved: 0, reading_since: null });
    await db().prepare(`UPDATE shows SET validation = 'valid' WHERE id = 2`).run();
    await run(motn);
    expect(motn.calls[0]).toBe("/v4/countries"); // one valid show is enough
  });

  it("if charging the unit fails, the reply is still judged (ChatGPT, 3b review 3, P1)", async () => {
    const motn = await setup([1, 2]);
    motn.headers["x-quota-granted"] = "500";
    const broken = failingOn(db(), /SET state = \?2, settled_at/);
    await run(motn, "key", broken);
    expect(broken.failed).toBeGreaterThan(0);
    expect([motn.calls.length, (await state())!.stopped_reason]).toEqual([1, "granted_lower"]);
    // The sweeper charges the unit later.
    await db().prepare(`UPDATE quota_reservations SET created_at = 0, expires_at = 0`).run();
    await settleExpired(db(), await openContext(db()));
    expect((await bucket())!.used).toBeGreaterThanOrEqual(1);
    expect((await bucket())!.reserved).toBe(0);
  });

  it("a stop's alert that couldn't be written is made up for by the next run, once", async () => {
    const motn = await setup();
    motn.headers["x-quota-granted"] = "500";
    await run(motn, "key", failingOn(db(), /INSERT INTO alerts/));
    expect([(await state())!.stopped_reason, await alerts()]).toEqual(["granted_lower", []]);
    await run(motn);
    await run(motn);
    expect(await alerts()).toEqual(["motn_stopped:granted_lower"]);
    expect(await count(`SELECT count FROM alerts WHERE key = 'motn_stopped:granted_lower'`)).toBe(1);
    expect(motn.calls.length).toBe(1);
  });

  it("nobody follows anything: not even the services list is fetched", async () => {
    const motn = await setup();
    await db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run();
    await run(motn);
    expect(motn.calls).toEqual([]);
  });
});

describe("what MotN can't tell (P3-26, P3-46, P3-37)", () => {
  it("no IMDb ID: never asked. Unknown to MotN, another kind of show or another year: availability unknown, asked again later", async () => {
    const motn = await setup([1, 2, 3, 4]);
    await tvmaze(motn, 1, { 1: OLD }, null);
    motn.shows.delete("tt0000002");
    streaming(motn, 3, { 1: [OLD, NETFLIX] }, { year: 2015 });
    streaming(motn, 4, { 1: [OLD, NETFLIX] }, { type: "movie" });
    await runAll(motn);
    expect(motn.lookups.sort()).toEqual(["tt0000002", "tt0000003", "tt0000004"]);
    expect([(await show(1))!.status, (await show(2))!.status, (await show(3))!.status, (await show(4))!.status]).toEqual(["new", "not_found", "mismatch", "mismatch"]);
    expect((await show(2))!.interval_ms).toBe(30 * DAY);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots WHERE provider = 'motn'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE validation = 'valid'`)).toBe(4); // season monitoring goes on
  });

  it("without a first year from both sides nothing is matched; without TVMaze's, no unit is spent (§4.1)", async () => {
    const motn = await setup([1, 2]);
    motn.episodes.set(1, [[1, 1, "Opening 1-1", null as unknown as string]]);
    Object.assign(motn.shows.get("tt0000002")!, { year: null });
    await runAll(motn, 2);
    expect(motn.lookups).toEqual(["tt0000002"]);
    expect([(await show(1))!.status, (await show(2))!.status]).toEqual(["new", "mismatch"]);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots WHERE provider = 'motn'`)).toBe(0);
    // A date is added: asked about the next day.
    motn.episodes.set(1, [[1, 1, "Opening 1-1", OLD]]);
    await later(DAY + HOUR);
    await runAll(motn, 1);
    expect((await show(1))!.status).toBe("ok");
  });

  it("two TVMaze shows with one MotN show are both held and reported", async () => {
    const motn = await setup([1, 2]);
    motn.shows.get("tt0000002")!.id = "m1";
    await runAll(motn);
    expect([(await show(1))!.status, (await show(2))!.status]).toEqual(["duplicate", "duplicate"]);
    expect((await alerts())[0]).toMatch(/^motn_duplicate:/);
  });

  it("the owner's own show and season matches are used, and kept when TVMaze changes", async () => {
    const motn = await setup();
    await tvmaze(motn, 1, { 1: OLD, 7: OLD }, null);
    motn.shows.set("99", { ...motn.shows.get("tt0000001")!, imdb: "", seasons: [{ ...season(1, 7, OLD, NETFLIX), title: "Season 3" }] });
    expect(await owner("motn_show_matched", "show:1", { lookupId: "99" })).toBe("done");
    await run(motn);
    expect([motn.lookups, Object.keys((await snapshot()).seasons)]).toEqual([["99"], []]);
    expect(await owner("motn_season_matched", "show:1", { title: "Season 3", season: 7 })).toBe("done");
    await later(HOUR);
    await db().prepare(`UPDATE motn_shows SET due_at = ?`).bind(Date.now() - 1).run();
    await run(motn);
    expect(Object.keys((await snapshot()).seasons)).toEqual(["7"]);
    expect(await owner("motn_show_matched", "show:1", { lookupId: "not an id" })).toBe("refused: bad_args");
  });

  it("an unusable reply keeps the last good data, backs that show off and is charged", async () => {
    const motn = await setup([1, 2]);
    await runAll(motn);
    const good = await snapshot(1);
    await later(8 * DAY);
    motn.shows.get("tt0000001")!.seasons[0]!.offers = { usa: [["netflix"]] }; // not a country
    const used = (await bucket())!.used as number;
    await runAll(motn, 1);
    expect(await snapshot(1)).toEqual(good);
    expect(await show(1)).toMatchObject({ attempts: 1, status: "ok" });
    expect((await bucket())!.used).toBe(used + 3); // the list, and both shows
    motn.calls = [];
    await later(5 * HOUR);
    await runAll(motn, 1);
    expect(motn.lookups).not.toContain("tt0000001");
  });

  it("an outage ends the run, opens the breaker after three and is probed every two hours", async () => {
    const motn = await setup([1, 2, 3]);
    motn.status = 503;
    await db().prepare(`INSERT INTO motn_services (country, service, first_seen_at, last_seen_at) VALUES ('US', 'netflix', ?1, ?1)`).bind(Date.now()).run();
    for (let i = 0; i < 5; i++) await runAll(motn, 1);
    expect(motn.calls).toHaveLength(3);
    expect(await count(`SELECT MAX(attempts) FROM motn_shows`)).toBe(0); // not the shows' fault
    motn.status = 200;
    await runAll(motn, 1);
    expect(motn.calls).toHaveLength(3);
    await later(2 * HOUR);
    await runAll(motn, 1);
    expect(motn.calls.length).toBeGreaterThan(3);
  });

  it("no episodes from TVMaze: no unit is spent", async () => {
    const motn = await setup();
    motn.episodes.clear();
    await run(motn);
    expect(motn.lookups).toEqual([]);
    expect(await show()).toMatchObject({ attempts: 0, unanswered: 0 });
    expect((await show())!.backoff_until).toBeGreaterThan(Date.now());
  });

  it("over 1 MB of offers: not written, reported (P3-85)", async () => {
    const motn = await setup();
    const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [String.fromCharCode(97 + Math.floor(i / 26) % 26, 97 + (i % 26)),
      Array.from({ length: 60 }, (_, k): [string] => [`service-with-a-long-name-${k}`])]));
    motn.shows.get("tt0000001")!.seasons[0]!.offers = many;
    await run(motn);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots WHERE provider = 'motn'`)).toBe(0);
    expect(await alerts()).toEqual(["snapshot_refused:1"]);
  });
});

describe("quota in a run (P3-41 to P3-43, P3-71, P3-77)", () => {
  it("a stop during the run ends it; the reply still counts", async () => {
    const motn = await setup([1, 2]);
    motn.headers = { "x-quota-granted": "100" };
    await run(motn);
    expect([motn.calls.length, (await state())!.stopped_reason]).toEqual([1, "granted_lower"]);
    expect((await run(motn)).skipped).toBe("not_active");
  });

  it("a higher count that can't be saved ends the run and blocks the next ones until it is (ChatGPT, High)", async () => {
    const motn = await setup([1, 2]);
    motn.used = 499;
    let down = false;
    motn.onCall = async () => { down = true; };
    const broken = new Proxy(journal(), { get(obj, prop) {
      const v = Reflect.get(obj, prop);
      if (prop === "batch" || prop === "prepare") return (...a: unknown[]) => { if (down) throw new Error("D1_ERROR: injected"); return (v as (...x: unknown[]) => unknown).apply(obj, a); };
      return typeof v === "function" ? v.bind(obj) : v;
    } }) as D1Database;
    const go = async (j: D1Database) => runMotn({ db: db(), journal: j }, await openContext(db()), await getFlags(db()), "key", motn.deps);
    await go(broken);
    expect([motn.calls.length, (await bucket())!.unsaved_used]).toEqual([1, 500]);
    expect(await alerts()).toContain("quota_count_not_saved:motn");
    await go(broken);
    expect(motn.calls).toHaveLength(1);
    await go(journal());
    expect(motn.calls.length).toBeGreaterThan(1);
    expect(await alerts()).not.toContain("quota_count_not_saved:motn");
    expect((await bucket())!.used).toBeGreaterThanOrEqual(500);
  });

  it("no key: no call and an alert", async () => {
    const motn = await setup();
    expect((await run(motn, "")).skipped).toBe("no_key");
    expect(motn.calls).toEqual([]);
  });

  it("at most three lookups a run, and new shows get at most half the day", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => i + 1);
    const motn = await setup(ids);
    await owner("motn_limits", "provider:motn", { hard: 1000, planning: 180, provisional: 80 });
    await setFlag("motn_planning_limit", "180"); // about 7 a day over the days left, at least
    await run(motn);
    expect(motn.lookups.length).toBeLessThanOrEqual(3);
    for (let i = 0; i < 6; i++) { await run(motn); await db().prepare(`UPDATE quota_reservations SET created_at = created_at - ${HOUR}`).run(); }
    const perDay = Math.floor((180 * 0.9) / ((await import("./motn-world")).period().endsAt - Date.now()) * DAY);
    expect(motn.lookups.length).toBeLessThanOrEqual(Math.max(1, Math.floor(perDay / 2)));
  });

  it("only provisional followers draw on the provisional share; when it is empty others go on (P3-43)", async () => {
    const motn = await setup([1], "US", "provisional");
    await run(motn);
    expect((await bucket())!.provisional_used).toBe(1);
    await seedAssociations((await seedInstallation()).installationId, [2]);
    await db().prepare(`UPDATE watchlist_associations SET eligible = 1`).run();
    await tvmaze(motn, 2, { 1: OLD });
    streaming(motn, 2, { 1: [OLD, NETFLIX] });
    await db().prepare(`UPDATE quota_buckets SET provisional_used = 80, used = MAX(used, 80)`).run();
    await later(8 * DAY);
    motn.calls = [];
    await runAll(motn, 2);
    expect(motn.lookups).toEqual(["tt0000002"]);
  });

  it("no call in the hour before or after the reset", async () => {
    const motn = await setup();
    const { period } = await import("./motn-world");
    for (const at of [period().startsAt + 30 * 60_000, period().endsAt - 30 * 60_000]) {
      motn.deps.now = () => at;
      expect((await run(motn)).skipped).toBe("blackout");
    }
    expect(motn.calls).toEqual([]);
  });

  it("a crash after the call, before the write: charged once, asked again, one event (P3-23)", async () => {
    const motn = await setup();
    await run(motn);
    await later(3 * DAY);
    await tvmaze(motn, 1, { 1: OLD, 2: day(-1) });
    streaming(motn, 1, { 1: [OLD, NETFLIX], 2: [day(-1), NETFLIX] });
    let crash = false;
    motn.onCall = async () => { crash = true; };
    await run(motn, "key", faulty(db(), { fault: () => (crash ? "error" : undefined) })).catch(() => undefined);
    expect(await count(`SELECT COUNT(*) FROM quota_reservations WHERE state = 'dispatched'`)).toBe(1);
    expect(await events()).toEqual([]);
    await db().prepare(`UPDATE provider_state SET lease_owner = NULL`).run();
    // Nobody read that reply's count, so MotN pauses for an hour.
    await db().prepare(`UPDATE motn_shows SET backoff_until = NULL`).run();
    const calls = motn.calls.length;
    await run(motn);
    expect(motn.calls).toHaveLength(calls);
    await db().prepare(`UPDATE quota_buckets SET reading_since = reading_since - ?`).bind(HOUR + 1000).run();
    await db().prepare(`UPDATE motn_shows SET backoff_until = NULL`).run();
    await run(motn);
    expect(await events()).toEqual(["season_available 1 US alert"]);
  });
});

describe("removals across shows (P3-35, P3-38, P3-88 to P3-91)", () => {
  /** Shows on Netflix; the ones in `lose` then keep only Apple. */
  async function losing(ids: number[], lose: number[]) {
    const motn = await setup(ids);
    await runAll(motn, Math.ceil(ids.length / 3) + 1);
    for (const id of lose) streaming(motn, id, { 1: [OLD, { us: [["apple"]] }] });
    return motn;
  }
  const pass = async (motn: FakeMotn, ids: number[], ms = 8 * DAY) => {
    await later(ms);
    await runAll(motn, Math.ceil(ids.length / 3) + 1);
  };
  const removed = async () => (await events()).filter((e) => e.startsWith("offer_removed"));

  it("one show: removed after the second negative, once the list is newer than the first", async () => {
    const motn = await losing([1, 2, 3], [1]);
    await pass(motn, [1, 2, 3]);
    expect(await removed()).toEqual([]);
    expect((await snapshot()).seasons[1].stale.US["netflix|subscription|"].state).toBe("pending");
    await pass(motn, [1, 2, 3]);
    expect(await removed()).toEqual(["offer_removed 1 US quiet"]);
    expect((await snapshot()).seasons[1].offers.US).toEqual(["apple|subscription|"]);
    streaming(motn, 1, { 1: [OLD, { us: [["apple"], ["netflix"]] }] });
    await pass(motn, [1, 2, 3]);
    expect((await events()).at(-1)).toBe("season_returned 1 US alert");
  });

  it("a list from before the first negative can't confirm", async () => {
    const motn = await losing([1, 2, 3], [1]);
    await pass(motn, [1, 2, 3]);
    motn.services = {}; // no newer list
    await later(8 * DAY);
    await runAll(motn, 2);
    expect(await removed()).toEqual([]);
  });

  it("three shows at once: frozen before the first removal; ends by return, by the owner, or after 14 days with new negatives", async () => {
    const ids = [1, 2, 3, 4, 5];
    // Shows 1 and 2 have their second negative in the run in which show 3 has its first.
    const motn = await losing(ids, [1, 2]);
    await pass(motn, ids);
    streaming(motn, 3, { 1: [OLD, { us: [["apple"]] }] });
    await pass(motn, ids);
    expect(await removed()).toEqual([]);
    expect(await alerts()).toEqual(["motn_freeze:US:netflix"]);

    // One comes back: nothing happened to it.
    streaming(motn, 3, { 1: [OLD, { us: [["apple"], ["netflix"]] }] });
    await pass(motn, ids, 7 * DAY + HOUR);
    expect((await events()).filter((e) => e.includes(" 3 "))).toEqual(["season_new_option 3 US alert"]); // Apple, as for the others
    expect((await snapshot(3)).seasons[1].stale).toBeUndefined();
    expect(await removed()).toEqual([]);
    expect(await owner("motn_freeze_confirmed", "motn-freeze:US:netflix")).toBe("done");
    expect(await alerts()).toEqual([]);
    await runAll(motn, 1);
    expect((await removed()).sort()).toEqual(["offer_removed 1 US quiet", "offer_removed 2 US quiet"]);
    expect(await owner("motn_freeze_confirmed", "motn-freeze:US:netflix")).toBe("refused: no_freeze");
  });

  it("after 14 days a freeze ends: fresh negatives remove, \"can't tell\" stays unconfirmed, and it isn't frozen again", async () => {
    const ids = [1, 2, 3, 4];
    const motn = await losing(ids, [1, 2, 3]);
    await pass(motn, ids);
    expect(await count(`SELECT COUNT(*) FROM motn_freezes`)).toBe(1);
    await pass(motn, ids);
    expect(await removed()).toEqual([]); // two negatives each, 8 days into the freeze
    streaming(motn, 3, { 1: [OLD, {}] }); // the US isn't mentioned at all any more
    await pass(motn, ids);
    await pass(motn, ids);
    expect((await removed()).sort()).toEqual(["offer_removed 1 US quiet", "offer_removed 2 US quiet"]);
    expect((await snapshot(3)).seasons[1].stale.US["netflix|subscription|"].state).toBe("unconfirmed");
    expect(await count(`SELECT COUNT(*) FROM motn_freezes`)).toBe(1);
  });

  it("after a freeze, late news of the same loss starts no second one, but a new loss does", async () => {
    const ids = [1, 2, 3, 4, 5, 6];
    const motn = await losing(ids, [1, 2, 3]);
    await pass(motn, ids);
    expect(await alerts()).toEqual(["motn_freeze:US:netflix"]);
    await pass(motn, ids); // second negatives
    expect(await owner("motn_freeze_confirmed", "motn-freeze:US:netflix")).toBe("done");
    // Shows 4 to 6 lost it in the same incident; nobody has looked since.
    await db().prepare(`UPDATE motn_freezes SET ends_at = ends_at + 1000`).run();
    for (const id of [4, 5, 6]) streaming(motn, id, { 1: [OLD, { us: [["apple"]] }] });
    await db().prepare(`UPDATE motn_shows SET due_at = ?1 WHERE show_id > 3`).bind(Date.now() - 1).run();
    await runAll(motn, 3);
    expect(await count(`SELECT COUNT(*) FROM motn_presence WHERE negative_since IS NOT NULL AND show_id > 3`)).toBe(3);
    expect([await alerts(), await count(`SELECT COUNT(*) FROM motn_freezes`)]).toEqual([[], 1]);

    // It comes back for all of them, and goes again within 30 days: a new incident.
    for (const id of ids) streaming(motn, id, { 1: [OLD, { us: [["apple"], ["netflix"]] }] });
    await pass(motn, ids);
    for (const id of [1, 2, 3]) streaming(motn, id, { 1: [OLD, { us: [["apple"]] }] });
    await pass(motn, ids);
    expect([await alerts(), await count(`SELECT COUNT(*) FROM motn_freezes`)]).toEqual([["motn_freeze:US:netflix"], 2]);
  });

  it("an extra services list stays within the day's share; the new offer waits (ChatGPT, Low)", async () => {
    const motn = await losing([1], []);
    await later(3 * DAY);
    motn.services = { us: ["apple", "hulu", "netflix", "nflx"], jp: ["netflix"] };
    streaming(motn, 1, { 1: [OLD, { us: [["nflx"]] }] });
    await db().prepare(`UPDATE motn_shows SET due_at = ?`).bind(Date.now() - 1).run();
    const { period } = await import("./motn-world");
    // All but one unit of the day is spent.
    for (;;) {
      const n = (await readAllowance(db(), period(), 800, Date.now())).urgent - 1;
      if (n <= 0) break;
      await db().batch([
        ...Array.from({ length: Math.min(n, 100) }, () => db().prepare(
          `INSERT INTO quota_reservations (id, provider, period_key, units, class, state, created_at, expires_at) VALUES (?, 'motn', ?, 1, 'normal', 'committed', ?, 0)`,
        ).bind(crypto.randomUUID(), period().key, Date.now() - 2 * HOUR)),
        db().prepare(`UPDATE quota_buckets SET used = used + ?`).bind(Math.min(n, 100)),
      ]);
    }
    motn.calls = [];
    await run(motn);
    expect(motn.calls).toEqual(["/v4/shows/tt0000001"]);
    expect([await events(), (await alerts()).filter((a) => a.includes("rename"))]).toEqual([[], []]);
    // The next day the list says that both exist: a new option and a real loss.
    await later(DAY + HOUR);
    await run(motn);
    expect(await events()).toEqual(["season_new_option 1 US alert", "offer_removed 1 US quiet"]);
  });

  it("a renamed service: the removal waits, the owner is told, and an alias carries everything over", async () => {
    const motn = await losing([1, 2], []);
    motn.services = { us: ["apple", "hulu", "nflx"], jp: ["netflix"] };
    for (const id of [1, 2]) streaming(motn, id, { 1: [OLD, { us: [["nflx"]] }] });
    await pass(motn, [1, 2]);
    await pass(motn, [1, 2], 2 * DAY);
    expect(await events()).toEqual([]);
    expect(await alerts()).toContain("motn_rename:US:netflix:nflx");
    expect(await owner("motn_alias_decided", "motn-alias:US:netflix", { newService: "nflx", approved: 1 })).toBe("done");
    expect(await alerts()).toEqual([]);
    await runAll(motn, 1);
    expect(await events()).toEqual([]);
    expect((await snapshot()).seasons[1].offers.US).toEqual(["nflx|subscription|"]);
  });
});

describe("the provider Worker", () => {
  it("runs MotN on its own schedule, only when switched on, never in maintenance (P3-46, P3-99)", async () => {
    const motn = await setup();
    const go = (cron = CRON_MOTN) => providerScheduled(cron, { BACKEND: "dev", DB: db(), JOURNAL: journal(), MOTN_API_KEY: "k" }, undefined, motn.deps);
    await switchMotn(false);
    await go();
    await switchMotn(true);
    await setMaintenance(true);
    await go();
    await setMaintenance(false);
    expect(motn.calls).toEqual([]);
    await go();
    expect(motn.calls).toHaveLength(2);
    expect(await count(`SELECT provider_calls FROM usage_daily WHERE component = 'cron:motn'`)).toBe(2);
  });

  it("the watchdog notices if it never runs", async () => {
    const ctx = await openContext(db());
    const watch = (motnEnabled: boolean) => watchdog(db(), ctx, { maintenance: false, dispatchEnabled: false, motnEnabled });
    expect([await watch(false), await watch(true)]).toEqual([[], ["motn"]]);
    await db().prepare(`INSERT INTO config_ops (op_id, key, value, at) VALUES ('x', 'motn_enabled', '1', ?)`).bind(Date.now() - 60_000).run();
    expect(await watch(true)).toEqual([]);
  });
});

describe("from the independent review", () => {
  const known = () => db().prepare(`INSERT INTO motn_services (country, service, first_seen_at, last_seen_at) VALUES ('US', 'netflix', ?1, ?1)`).bind(Date.now()).run();

  it("one show that MotN always fails on doesn't block the others, and is tried less and less", async () => {
    const motn = await setup([1, 2, 3]);
    await known();
    const { fetcher } = motn.deps;
    motn.deps.fetcher = async (url, init) => {
      const reply = await fetcher(url, init);
      return url.includes("tt0000001") ? new Response("{}", { status: 500 }) : reply;
    };
    for (let i = 0; i < 12; i++) { await runAll(motn, 1); await later(2 * HOUR); }
    expect([(await show(2))!.status, (await show(3))!.status]).toEqual(["ok", "ok"]);
    expect(motn.lookups.filter((l) => l === "tt0000001").length).toBeLessThanOrEqual(5);
    expect(await alerts()).toContain("motn_show_failing:1");
  });

  it("after a failure another show is asked first, even if the failed one may be asked again", async () => {
    const motn = await setup([1, 2]);
    await known();
    motn.status = 503;
    await run(motn);
    const failed = motn.lookups[0];
    await db().batch([db().prepare(`UPDATE motn_shows SET backoff_until = NULL`), db().prepare(`UPDATE quota_reservations SET created_at = 0`)]);
    await run(motn);
    expect(motn.lookups).toHaveLength(2);
    expect(motn.lookups[1]).not.toBe(failed);
  });

  it("a show followed again after two months doesn't look like missing capacity", async () => {
    const motn = await setup();
    await run(motn);
    await db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run();
    await run(motn);
    await db().prepare(`UPDATE provider_snapshots SET last_validated_at = last_validated_at - ? WHERE provider = 'motn'`).bind(60 * DAY).run();
    await db().prepare(`UPDATE watchlist_associations SET eligible = 1, effective_monitoring = 1, monitored_since = ?`).bind(Date.now()).run();
    await db().prepare(`UPDATE quota_reservations SET created_at = 0`).run();
    await run(motn);
    expect([motn.lookups.length, await alerts()]).toEqual([2, []]);
  });

  it("a reply that kills the Worker doesn't block the other shows", async () => {
    const motn = await setup([1, 2, 3]);
    await known();
    for (let i = 0; i < 8; i++) {
      let dead = false;
      motn.onCall = async (path) => { dead = path.includes("tt0000001"); };
      await run(motn, "key", faulty(db(), { fault: () => (dead ? "error" : undefined) })).catch(() => undefined);
      await db().batch([
        db().prepare(`UPDATE provider_state SET lease_owner = NULL`),
        db().prepare(`UPDATE quota_buckets SET reading_since = reading_since - ?`).bind(2 * HOUR),
        db().prepare(`UPDATE quota_reservations SET expires_at = 0 WHERE state = 'dispatched'`),
      ]);
      await settleExpired(db(), await openContext(db())); // the sweeper's job
      await later(2 * HOUR);
    }
    expect([(await show(2))!.status, (await show(3))!.status]).toEqual(["ok", "ok"]);
    expect(motn.lookups.filter((l) => l === "tt0000001").length).toBeLessThanOrEqual(4);
    expect(await alerts()).toContain("motn_show_failing:1");
  });

  it("an outage at the reset: five tries, an alert, then one a day until MotN answers (P3-109)", async () => {
    const motn = await setup([1, 2]);
    await known();
    motn.status = 503;
    const step = async () => { await run(motn); await later(3 * HOUR); await db().prepare(`UPDATE provider_state SET resumed_at = 0`).run(); };
    for (let i = 0; i < 7; i++) await step();
    expect(motn.calls).toHaveLength(5);
    expect(await alerts()).toContain("motn_period_unconfirmed");
    motn.status = 200;
    for (let i = 0; i < 10; i++) await step();
    expect([(await show(1))!.status, (await show(2))!.status]).toEqual(["ok", "ok"]);
    expect(await alerts()).not.toContain("motn_period_unconfirmed");
  });

  /** Counts what is asked of TVMaze. */
  function watchTvmaze(motn: FakeMotn, status = () => 200) {
    const asked: string[] = [];
    const { fetcher } = motn.deps;
    motn.deps.fetcher = async (url, init) => {
      if (!url.includes("tvmaze")) return fetcher(url, init);
      asked.push(url);
      return status() === 200 ? fetcher(url, init) : new Response("{}", { status: status() });
    };
    return asked;
  }

  it("a spent provisional share asks TVMaze nothing (P3-43)", async () => {
    const motn = await setup([1, 2, 3, 4], "US", "provisional");
    await run(motn);
    const asked = watchTvmaze(motn);
    await db().prepare(`UPDATE quota_buckets SET provisional_used = 80, used = MAX(used, 80)`).run();
    await later(8 * DAY);
    await runAll(motn, 1);
    expect(asked).toEqual([]);
  });

  it("a short TVMaze failure at a release delays the lookup by half an hour, not six (§2.4)", async () => {
    const motn = await setup();
    await run(motn);
    await later(3 * DAY);
    await tvmaze(motn, 1, { 1: OLD, 2: day(-1) });
    streaming(motn, 1, { 1: [OLD, NETFLIX], 2: [day(-1), NETFLIX] });
    let status = 503;
    const asked = watchTvmaze(motn, () => status);
    await run(motn);
    expect([asked.length, (await show())!.attempts]).toEqual([1, 0]);
    status = 200;
    await later(HOUR / 2);
    await run(motn);
    expect(await events()).toEqual(["season_available 1 US alert"]);
  });

  it("a new follower brings a lookup forward once the last answer is a day old (P3-108, §2.2)", async () => {
    const motn = await setup();
    await run(motn);
    await later(2 * DAY);
    motn.calls = [];
    await run(motn);
    expect(motn.lookups).toEqual([]);
    for (let i = 0; i < 10; i++) await seedAssociations((await seedInstallation()).installationId, [1]);
    await db().prepare(`UPDATE watchlist_associations SET eligible = 1, monitored_since = COALESCE(monitored_since, ?)`).bind(Date.now() - 1000).run();
    await db().prepare(`UPDATE watchlist_associations SET monitored_since = ? WHERE monitored_since > 1`).bind(Date.now() - 1000).run();
    await runAll(motn, 3);
    expect(motn.lookups).toHaveLength(1);
  });

  it("unfollowing and following again right after an answer costs nothing", async () => {
    const motn = await setup();
    await run(motn);
    for (let i = 0; i < 3; i++) {
      await db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run();
      await run(motn);
      expect(await count(`SELECT COUNT(*) FROM motn_shows`)).toBe(0);
      await db().prepare(`UPDATE watchlist_associations SET eligible = 1, effective_monitoring = 1, monitored_since = ?`).bind(Date.now()).run();
      await run(motn);
    }
    expect(motn.lookups).toHaveLength(1);
    expect(await show()).toMatchObject({ status: "ok", motn_id: "m1", lookup_id: "tt0000001" });
  });

  it("many shows at once: the one with the nearest premiere is looked up first (P3-110)", async () => {
    const motn = await setup(Array.from({ length: 30 }, (_, i) => i + 1));
    await tvmaze(motn, 27, { 1: OLD, 2: day(2) });
    await run(motn);
    expect(motn.lookups[0]).toBe("tt00000027");
  });

  it("a rename decision resolves its alerts, also with long service names and for all countries", async () => {
    await activate();
    const [before, after] = ["b".repeat(80), "a".repeat(80)];
    const open = (key: string) => db().prepare(`INSERT INTO alerts (key, severity, state, first_at, last_at) VALUES (?, 'warning', 'open', 1, 1)`).bind(key).run();
    const keys = [`motn_rename:US:${before}:${after}`, `motn_rename:JP:${before}:x`, `motn_rename:US:${before}2:${after}`, `motn_service_gone:JP:${before}`];
    for (const k of keys) await open(k);
    expect(await owner("motn_alias_decided", `motn-alias:US:${before}`, { newService: after, approved: 1 })).toBe("done");
    expect(await alerts()).toEqual([keys[1], keys[2], keys[3]].sort());
    expect(await owner("motn_alias_decided", `motn-alias:*:${before}`, { newService: "*", approved: 0 })).toBe("done");
    expect(await alerts()).toEqual([keys[2]]);
  });
});
