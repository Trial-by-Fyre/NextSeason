// TVMaze runner against a real local D1 and a fake TVMaze (#26 §7).

import { describe, expect, it } from "vitest";
import { getFlags } from "../src/config";
import { openContext } from "../src/db/guarded";
import { projectInstallation } from "../src/projection";
import { CRON_TVMAZE, providerScheduled } from "../src/provider";
import { runTvmaze, type RunDeps } from "../src/tvmaze/run";
import { apiEnv, Client } from "./api";
import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { count, db, faulty, restoreSnapshot, setFlag, setMaintenance, takeSnapshot, useFreshDatabases } from "./helpers";
import { dateText } from "../src/push/text";
import { FakeApns, fanOut, pushOn, run as push } from "./push-world";
import { seedAssociations, seedInstallation, seedShows, seedToken } from "./world";

useFreshDatabases();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; text?: string } | "timeout";

class FakeTVMaze {
  calls: string[] = [];
  shows = new Map<number, Reply>();
  index: Record<string, number> = {};
  full: Record<string, number> = { "999999": 1 };
  down: Reply | null = null;
  clock = Date.now();
  episodes = new Map<string, Reply>();
  onDetail?: (id: number) => Promise<void>;

  show(id: number, seasons: [number, string | null][], updated = 1, extra: object = {}) {
    this.shows.set(id, { body: {
      id, updated, name: `Show ${id}`, status: "Running", ...extra,
      _embedded: { seasons: seasons.map(([number, premiereDate]) => ({ number, premiereDate, endDate: null })) },
    } });
  }
  get details() { return this.calls.filter((c) => c.startsWith("/shows/") && !c.includes("episodebynumber")); }

  deps: RunDeps = {
    now: () => this.clock,
    sleep: async (ms) => { this.clock += ms; },
    fetcher: async (url) => {
      const { pathname, search } = new URL(url);
      this.calls.push(pathname + search);
      const reply: Reply = this.down ?? (pathname === "/updates/shows"
        ? { body: search ? this.index : this.full }
        : pathname.endsWith("episodebynumber") ? this.episodes.get(`${pathname.split("/")[2]}:${new URL(url).searchParams.get("season")}`) ?? { status: 404 }
        : this.shows.get(Number(pathname.split("/")[2])) ?? { status: 404 });
      if (!this.down && /^\/shows\/\d+$/.test(pathname)) await this.onDetail?.(Number(pathname.split("/")[2]));
      if (reply === "timeout") throw new DOMException("t", "TimeoutError");
      return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers ?? {} });
    },
  };
}

async function setup(shows: number[] = [1]) {
  const tv = new FakeTVMaze();
  const device = await seedInstallation();
  await seedAssociations(device.installationId, shows);
  await db().prepare(`UPDATE watchlist_associations SET eligible = 1, monitored_since = 1`).run();
  for (const id of shows) tv.show(id, [[1, "2020-01-01"]]);
  return { tv, id: device.installationId, device };
}
const run = async (tv: FakeTVMaze, database = db()) => runTvmaze(database, await openContext(database), tv.deps);
const dueNow = (kind = "tvmaze_detail") => db().prepare(`UPDATE work_items SET due_at = 0, backoff_until = NULL WHERE kind = ?`).bind(kind).run();
const snapshot = async (id = 1) => (await db().prepare(`SELECT * FROM provider_snapshots WHERE show_id = ?`).bind(id).first<Record<string, any>>())!;
const kinds = async () => (await db().prepare(`SELECT kind FROM events ORDER BY seq`).all<{ kind: string }>()).results.map((r) => r.kind);

describe("demand (§2.1)", () => {
  it("one call per show however many follow it; baseline makes it valid (P3-1, P3-3)", async () => {
    const { tv } = await setup([1]);
    for (let i = 0; i < 5; i++) await seedAssociations((await seedInstallation()).installationId, [1]);
    await db().prepare(`UPDATE watchlist_associations SET eligible = 1`).run();
    await db().prepare(`UPDATE shows SET validation = 'pending'`).run();
    await run(tv);
    expect(tv.details).toHaveLength(1);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE validation = 'valid'`)).toBe(1);
    expect(await kinds()).toEqual([]);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE kind = 'tvmaze_calendar'`)).toBe(1);
    await run(tv);
    expect(tv.details).toHaveLength(1);
  });

  it("no calls for paused, expired-provisional, switched-off or unadmitted shows (P3-2)", async () => {
    const { tv, id } = await setup([1]);
    const quiet = async (sql: string, undo: string) => {
      await db().prepare(sql).run();
      await run(tv);
      expect(tv.details, sql).toHaveLength(0);
      await db().prepare(undo).run();
    };
    await quiet(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`, `UPDATE watchlist_associations SET eligible = 1, effective_monitoring = 1`);
    await quiet(`UPDATE shows SET admitted_at = NULL`, `UPDATE shows SET admitted_at = 0`);
    await setFlag("provisional_enabled", "1");
    await quiet(`UPDATE installations SET status = 'provisional', provisional_expires_at = 5`, `UPDATE installations SET provisional_expires_at = 9999999999999`);
    await setFlag("provisional_enabled", "0");
    await quiet(`UPDATE installations SET status = 'provisional'`, `SELECT 1`);
    await setFlag("provisional_enabled", "1");
    await run(tv);
    expect(tv.details).toHaveLength(1);
    expect(id).toBeTruthy();
  });

  it("the last follower pauses after the work was queued: no call, work removed; during the call: it finishes (P3-83)", async () => {
    const { tv } = await setup([1, 2]);
    tv.onDetail = async () => { await db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run(); };
    await run(tv);
    expect(tv.details).toHaveLength(1);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(1);
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM work_items`)).toBe(0);
  });

  it("someone who began monitoring after the last check makes the show due (§2.2)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    await db().prepare(`UPDATE watchlist_associations SET monitored_since = ?`).bind(Date.now() + 60_000).run();
    await run(tv);
    expect(tv.details).toHaveLength(2);
  });
});

describe("projection columns (§2.2)", () => {
  it("monitored_since starts with monitoring, survives reprojection and clears when it stops", async () => {
    const { installationId } = await seedInstallation();
    await seedAssociations(installationId, [1], 0);
    const state = async () => (await db().prepare(`SELECT effective_monitoring AS e, eligible, monitored_since AS m FROM watchlist_associations`).first<{ e: number; eligible: number; m: number | null }>())!;
    await projectInstallation(apiEnv(), installationId);
    const first = await state();
    expect(first).toMatchObject({ e: 1, eligible: 1 });
    expect(first.m).toBeGreaterThan(Date.now() - 60_000);
    await projectInstallation(apiEnv(), installationId);
    expect((await state()).m).toBe(first.m);
    await db().prepare(`UPDATE shows SET validation = 'invalid'`).run();
    await projectInstallation(apiEnv(), installationId);
    expect(await state()).toEqual({ e: 0, eligible: 1, m: null });
    await db().prepare(`UPDATE watchlist_associations SET state = 'paused'`).run();
    await projectInstallation(apiEnv(), installationId);
    expect(await state()).toEqual({ e: 0, eligible: 0, m: null });
  });

  it("the migration sets both times for existing rows only (P3-111)", async () => {
    await reset();
    await applyD1Migrations(env.DB, env.MAIN_MIGRATIONS.filter((m) => m.name < "0007"));
    const old = async (installationId: string, show: number, effective: number) => {
      await seedShows([show]);
      await db().prepare(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring)
        VALUES (?, ?, 'active', 0, 0, 0, ?)`).bind(installationId, show, effective).run();
    };
    await old((await seedInstallation()).installationId, 1, 1);
    await db().prepare(`UPDATE installations SET country = 'US'`).run();
    await old((await seedInstallation()).installationId, 2, 0);
    await applyD1Migrations(env.DB, env.MAIN_MIGRATIONS);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE eligible = 1 AND monitored_since > 1000000`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE eligible = 0 AND monitored_since IS NULL`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE country_changed_at > 1000000`)).toBe(1);
  });
});

describe("from TVMaze to the phone (#27)", () => {
  it("a date TVMaze reports becomes one alert; a correction of it, a second one", async () => {
    await pushOn();
    const { tv, id } = await setup([1]);
    await seedToken(id);
    await run(tv);
    const apns = new FakeApns();
    for (const inDays of [60, 67, 67]) {
      tv.show(1, [[1, "2020-01-01"], [2, day(inDays)]], 5 + inDays);
      await dueNow();
      await run(tv);
      await fanOut();
      await push(apns);
    }
    const said = (n: number) => dateText(day(n), Date.now());
    expect(apns.texts).toEqual([`Season 2 premieres ${said(60)}.`, `New date: Season 2 now premieres ${said(67)}.`]);
    expect(await count(`SELECT COUNT(*) FROM season_push_history WHERE last_date = '${day(67)}' AND last_certain = 1`)).toBe(1);
  });

  it("a premiere that is due alerts once, and the fallback stays silent", async () => {
    await pushOn();
    const { tv, id } = await setup([1]);
    await seedToken(id);
    const at = Date.now() + 110 * 60_000;
    const date = new Date(at).toISOString().slice(0, 10);
    tv.show(1, [[1, "2020-01-01"], [2, date]]);
    (tv.shows.get(1) as { body: { _embedded: object } }).body._embedded = {
      seasons: [{ number: 1, premiereDate: "2020-01-01", endDate: null }, { number: 2, premiereDate: date, endDate: null }],
      nextepisode: { season: 2, number: 1, airdate: date, airstamp: new Date(at).toISOString(), airtime: "20:00" },
    };
    await run(tv);
    await dueNow("tvmaze_calendar");
    await run(tv);
    await fanOut();
    const apns = new FakeApns();
    await push(apns);
    await push(apns);
    expect(apns.texts).toEqual([`Season 2 premieres ${dateText(date, Date.now())}.`]);
    expect(apns.sent[0]!.headers.get("apns-expiration")).toBe(String(Math.floor(at / 1000)));
  });
});

describe("update index (§3.1)", () => {
  it("a reported change is fetched in the same run and gives one event, logged with its reason (P3-5)", async () => {
    const { tv } = await setup([1, 2]);
    await run(tv);
    tv.clock += 4 * HOUR;
    tv.index = { "1": 5, "2": 1, "77": 9 };
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    await run(tv);
    expect(tv.details).toHaveLength(3);
    expect(await kinds()).toEqual(["season_scheduled"]);
    expect(await count(`SELECT COUNT(*) FROM outbox WHERE kind = 'fanout'`)).toBe(1);
    expect(await db().prepare(`SELECT reason, provider_time, index_reported FROM detection_log`).first())
      .toEqual({ reason: "index", provider_time: 5000, index_reported: 1 });
    expect(await count(`SELECT priority FROM work_items WHERE kind = 'tvmaze_detail' AND show_id = 1`)).toBe(0);
  });

  it("reconciliation finds what the index never reported, logged as a miss once the next poll is silent too (P3-6)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    await dueNow();
    await run(tv);
    const reported = async () => (await db().prepare(`SELECT index_reported AS r FROM detection_log`).first<{ r: number | null }>())!.r;
    expect(await reported()).toBe(null);
    tv.clock += 3 * HOUR;
    await run(tv);
    expect(await reported()).toBe(0);
  });

  it("a change found by a control read isn't a miss if the next poll reports it (§6)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.clock += 3 * HOUR;
    await run(tv); // the poll that control reads follow
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    tv.calls = [];
    tv.clock += 1.6 * HOUR;
    await run(tv);
    expect(tv.details).toHaveLength(1);
    expect(await db().prepare(`SELECT reason, index_reported FROM detection_log`).first()).toEqual({ reason: "control", index_reported: null });
    await run(tv);
    expect(tv.details).toHaveLength(1); // once per poll
    tv.index = { "1": 5 };
    tv.clock += 1.5 * HOUR;
    await run(tv);
    expect(await count(`SELECT index_reported FROM detection_log`)).toBe(1);
  });

  it("an index that can't be read is retried every 30 minutes, with an alert", async () => {
    const { tv } = await setup([1]);
    tv.index = { "1": "soon" as never };
    for (let i = 0; i < 20; i++) {
      await run(tv);
      tv.clock += 2 * 60_000;
    }
    expect(tv.calls.filter((c) => c.startsWith("/updates"))).toHaveLength(2);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'tvmaze_index_unusable' AND state = 'open'`)).toBe(1);
    tv.index = {};
    tv.clock += HOUR;
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE state = 'open'`)).toBe(0);
  });

  it("detail older than the index: three tries 65 minutes apart, no false event (P3-7)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.index = { "1": 9 };
    tv.clock += 3 * HOUR;
    await run(tv);
    const due = await count(`SELECT due_at FROM work_items WHERE kind = 'tvmaze_detail'`);
    expect(due - tv.clock).toBeGreaterThan(64 * 60_000);
    expect(due - tv.clock).toBeLessThanOrEqual(65 * 60_000);
    for (let i = 0; i < 6; i++) {
      tv.clock += 3 * HOUR + 1;
      await run(tv);
    }
    // One per index poll until the third try; then only reconciliation is left.
    expect(tv.details).toHaveLength(4);
    expect(await count(`SELECT wanted_tries FROM work_items WHERE kind = 'tvmaze_detail'`)).toBe(3);
    expect(await kinds()).toEqual([]);
  });

  it.each([[2, "week"], [10, "month"], [40, null]])("after %i days without a poll it uses %s (P3-8)", async (days, period) => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.clock += days * DAY;
    await run(tv);
    expect(tv.calls.filter((c) => c.startsWith("/updates")).at(-1)).toBe(period ? `/updates/shows?since=${period}` : "/updates/shows");
  });
});

describe("outages (§2.4)", () => {
  it("three failures open the breaker, nothing parks or counts, and a probe closes it (P3-21, P3-58)", async () => {
    const { tv } = await setup([1, 2, 3, 4, 5, 6]);
    await run(tv);
    const good = (await snapshot()).last_validated_at;
    await dueNow();
    tv.calls = [];
    tv.down = { status: 503 };
    await run(tv);
    expect(tv.calls).toHaveLength(3);
    await run(tv);
    expect(tv.calls).toHaveLength(3); // still open
    for (let i = 0; i < 12; i++) {
      await dueNow();
      tv.clock += 31 * 60_000;
      await run(tv);
    }
    expect(tv.calls).toHaveLength(15); // one probe each
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE state <> 'idle' OR attempts > 0`)).toBe(0);
    expect((await snapshot()).last_validated_at).toBe(good);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'provider_outage:tvmaze' AND severity = 'warning'`)).toBe(1);
    tv.down = null;
    tv.clock += 31 * 60_000;
    await dueNow();
    tv.calls = [];
    await run(tv);
    expect(tv.details).toHaveLength(6);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE state = 'open'`)).toBe(0);
  });

  it("a 429 stops the run at once and Retry-After is honored (P3-22)", async () => {
    const { tv } = await setup([1, 2, 3]);
    tv.down = { status: 429, headers: { "retry-after": "600" } };
    await run(tv);
    expect(tv.calls).toHaveLength(1);
    tv.down = null;
    tv.clock += 599_000;
    await run(tv);
    expect(tv.calls).toHaveLength(1);
    tv.clock += 2000;
    await run(tv);
    expect(tv.details.length).toBeGreaterThan(0);
  });

  it("a premiere alert goes out from stored data with the breaker open and the show in backoff (P3-63)", async () => {
    const { tv } = await setup([1]);
    const at = new Date(Date.now() + HOUR);
    tv.show(1, [[1, "2020-01-01"], [2, null]], 1);
    const body = (tv.shows.get(1) as { body: any }).body;
    body._embedded.nextepisode = { season: 2, number: 1, airdate: at.toISOString().slice(0, 10), airtime: "20:00", airstamp: at.toISOString() };
    tv.clock -= 3 * HOUR;
    await run(tv);
    tv.clock += 3 * HOUR;
    await db().prepare(`UPDATE provider_state SET open_level = 3, failures = 9, open_until = 9999999999999`).run();
    await db().prepare(`UPDATE work_items SET backoff_until = 9999999999999, due_at = 9999999999999, attempts = 3 WHERE kind = 'tvmaze_detail'`).run();
    await dueNow("tvmaze_calendar");
    tv.calls = [];
    await run(tv);
    expect(tv.calls).toEqual([]);
    expect(await kinds()).toEqual(["season_premiering"]);
    const row = await snapshot();
    expect([row.observed_version, row.last_validated_at < Date.now() + 1]).toEqual([1, true]);
  });

  it("a bad answer for one show backs that show off and leaves the others alone (P3-15, P3-47)", async () => {
    const { tv } = await setup([1, 2]);
    await run(tv);
    tv.shows.set(1, { body: { id: 1, updated: 2, name: "x", status: "Running", _embedded: {} } });
    tv.shows.set(2, { text: "x", headers: { "content-length": "9000000" } });
    await dueNow();
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE attempts = 1 AND kind = 'tvmaze_detail'`)).toBe(2);
    expect((await snapshot(1)).last_error_code).toBe("incomplete");
    expect((await snapshot(2)).last_error_code).toBe("too_large");
    expect(JSON.parse((await snapshot(1)).snapshot_json).seasons).toHaveLength(1);
    expect(await count(`SELECT failures FROM provider_state`)).toBe(0);
  });
});

describe("crashes and competing runs", () => {
  it("a crash before the commit repeats safely with one event (P3-23)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    await dueNow();
    let armed = false;
    tv.onDetail = async () => { armed = true; };
    const crashing = faulty(db(), { beforeBatch: () => { if (armed) throw new Error("crash"); } });
    await expect(run(tv, crashing)).rejects.toThrow("crash");
    expect(await kinds()).toEqual([]);
    tv.onDetail = undefined;
    // Both leases run out: the runner's after 4 minutes, the item's after 5.
    await db().prepare(`UPDATE provider_state SET lease_until = 0`).run();
    await db().prepare(`UPDATE work_items SET lease_until = 0`).run();
    await run(tv);
    expect(await kinds()).toEqual(["season_scheduled"]);
  });

  it("a show whose stored data can't be read doesn't stop the others", async () => {
    const { tv } = await setup([1, 2, 3]);
    await run(tv);
    await db().prepare(`UPDATE provider_snapshots SET snapshot_json = '{}' WHERE show_id = 1`).run();
    await dueNow();
    await dueNow("tvmaze_calendar");
    tv.calls = [];
    await run(tv);
    expect(tv.details).toHaveLength(3);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE show_id = 1 AND last_error_code = 'internal' AND state = 'idle'`)).toBe(2);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE show_id <> 1 AND attempts > 0`)).toBe(0);
  });

  it("another writer's change in between: nothing is overwritten and the show is checked again (P3-24)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    await dueNow();
    let meddled = false;
    const racing = faulty(db(), { beforeBatch: async (_i, s) => {
      if (tv.details.length < 2 || meddled || s.length < 6) return;
      meddled = true;
      await db().prepare(`UPDATE provider_snapshots SET write_seq = write_seq + 1`).run();
    } });
    tv.calls = ["/shows/1"];
    await run(tv, racing);
    expect(meddled).toBe(true);
    expect(await kinds()).toEqual([]);
    expect((await snapshot()).revision).toBe(1);
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_scheduled"]);
  });

  it("an oversized snapshot is refused, reported and backed off (P3-85)", async () => {
    const { tv } = await setup([1]);
    tv.show(1, [[1, "2020-01-01"]], 1, { name: "x".repeat(1_100_000) });
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'snapshot_refused:1'`)).toBe(1);
    expect(await count(`SELECT attempts FROM work_items WHERE kind = 'tvmaze_detail'`)).toBe(1);
  });

  it("after a restore, a difference that still exists is found again (P3-48)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    const point = await takeSnapshot(db());
    tv.show(1, [[1, "2020-01-01"], [2, day(60)]], 5);
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_scheduled"]);
    await restoreSnapshot(db(), point);
    expect(await kinds()).toEqual([]);
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_scheduled"]);
  });

  it("only one run at a time", async () => {
    const { tv } = await setup([1]);
    let second: unknown;
    tv.onDetail = async () => { second = await run(tv); };
    await run(tv);
    expect(second).toMatchObject({ skipped: "busy" });
    expect(await count(`SELECT COUNT(*) FROM provider_state WHERE lease_owner IS NOT NULL`)).toBe(0);
  });
});

describe("first episodes (§3.6)", () => {
  it("the runner asks for the first episode's time when the next episode isn't it (P3-61)", async () => {
    const { tv } = await setup([1]);
    const at = new Date(Date.now() + 5 * DAY);
    const date = at.toISOString().slice(0, 10);
    tv.show(1, [[1, "2020-01-01"], [2, date]]);
    tv.episodes.set("1:2", { body: { season: 2, number: 1, airdate: date, airtime: "20:00", airstamp: at.toISOString() } });
    await run(tv);
    expect(tv.calls).toContain("/shows/1/episodebynumber?season=2&number=1");
    expect(JSON.parse((await snapshot()).snapshot_json).firstEpisodes).toEqual({ 2: { date, at: at.getTime() } });
  });
});

describe("a first-episode lookup without an answer (§3.6)", () => {
  const hoursAgo = (h: number) => Date.now() - h * HOUR;
  const episode = (at: Date) => ({ body: { season: 2, number: 1, airdate: at.toISOString().slice(0, 10), airtime: "20:00", airstamp: at.toISOString() } });
  const age = (h: number) => db().prepare(`UPDATE provider_snapshots SET last_validated_at = ?1, last_checked_at = ?1`).bind(hoursAgo(h)).run();
  const premiere = new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR);
  const date = premiere.toISOString().slice(0, 10);

  it.each([["is unreadable", { body: {} }], ["fails", { status: 500 }], ["times out", "timeout"]] as [string, Reply][])(
    "%s: the old time isn't called fresh, so it can't alert after 24 hours (P3-121)", async (_name, reply) => {
      const { tv } = await setup([1]);
      tv.show(1, [[1, "2020-01-01"], [2, date]]);
      tv.episodes.set("1:2", episode(premiere));
      tv.clock -= 25 * HOUR;
      await run(tv);
      tv.clock += 25 * HOUR;
      await age(25);
      const old = (await snapshot()).last_validated_at;
      tv.episodes.set("1:2", reply);
      await dueNow();
      await dueNow("tvmaze_calendar");
      await run(tv);
      await dueNow("tvmaze_calendar");
      await run(tv);
      const row = await snapshot();
      expect(JSON.parse(row.snapshot_json).firstEpisodes[2].at).toBe(premiere.getTime());
      expect(row.last_validated_at).toBe(old);
      expect(row.last_checked_at).toBeGreaterThan(old);
      expect(row.last_error_code).toBe("first_episode_unverified");
      expect(await kinds()).toEqual([]);
      // Asked again soon, not a day later.
      expect(await count(`SELECT due_at FROM work_items WHERE kind = 'tvmaze_detail'`)).toBeLessThan(tv.clock + 31 * 60_000);
      tv.episodes.set("1:2", episode(premiere));
      tv.clock += 31 * 60_000;
      await dueNow();
      await run(tv);
      expect((await snapshot()).last_validated_at).toBeGreaterThan(old);
      expect((await snapshot()).last_error_code).toBe(null);
    });

  it("what the show's own answer says is still applied, and counts as validated when no old time is used (P3-121)", async () => {
    const { tv } = await setup([1]);
    tv.show(1, [[1, "2020-01-01"], [2, day(5)]]);
    tv.episodes.set("1:2", episode(new Date(Date.now() + 5 * DAY)));
    await run(tv);
    await age(25);
    tv.show(1, [[1, "2020-01-01"], [2, day(6)]], 2);
    tv.episodes.set("1:2", { body: {} });
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_date_changed"]);
    expect((await snapshot()).last_validated_at).toBeGreaterThan(hoursAgo(1));
  });
});

describe("a run that comes late (§2.4, §3.6)", () => {
  /** Season 2 premieres in an hour by default, so its alert is an hour overdue,
   *  and TVMaze was last asked `hours` ago. */
  async function late(hours: number, shows = [1], premieresIn = HOUR) {
    const { tv } = await setup(shows);
    const at = new Date(Date.now() + premieresIn);
    const air = (id: number, when: Date, updated: number) => {
      tv.show(id, [[1, "2020-01-01"], [2, null]], updated);
      (tv.shows.get(id) as { body: any }).body._embedded.nextepisode =
        { season: 2, number: 1, airdate: when.toISOString().slice(0, 10), airtime: "20:00", airstamp: when.toISOString() };
    };
    for (const id of shows) air(id, at, 1);
    tv.clock -= 3 * HOUR;
    for (const _ of shows) {
      await run(tv);
      // By the database's clock its next check is overdue already: let the others go first.
      await db().prepare(`UPDATE work_items SET due_at = 9999999999999 WHERE show_id IN (SELECT show_id FROM provider_snapshots)`).run();
    }
    tv.clock += 3 * HOUR;
    await db().prepare(`UPDATE provider_snapshots SET last_validated_at = ?1, last_checked_at = ?1`).bind(Date.now() - hours * HOUR).run();
    await dueNow("tvmaze_calendar");
    tv.calls = [];
    // One clock with the database, as in production.
    tv.clock = Date.now();
    tv.deps.sleep = async () => {};
    return { tv, air };
  }

  it("asks TVMaze before a premiere alert, so a postponement is caught (P3-122)", async () => {
    const { tv, air } = await late(3);
    air(1, new Date(Date.now() + 30 * DAY), 2);
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_date_changed"]);
    expect(tv.details).toHaveLength(1);
  });

  it("asks even when no check was due, and alerts in the same run if nothing changed (P3-122)", async () => {
    const { tv } = await late(3, [1, 2]);
    await db().prepare(`UPDATE work_items SET due_at = 9999999999999 WHERE kind = 'tvmaze_detail'`).run();
    await run(tv);
    expect(tv.details).toHaveLength(2);
    expect(await kinds()).toEqual(["season_premiering", "season_premiering"]);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE state = 'leased'`)).toBe(0);
  });

  it.each([["fails", { status: 500 }], ["is unreadable", { body: {} }]] as [string, Reply][])(
    "if that check %s, the alert still goes out from stored data (P3-122)", async (_name, reply) => {
      const { tv } = await late(3);
      tv.shows.set(1, reply);
      await run(tv);
      expect(await kinds()).toEqual(["season_premiering"]);
      expect(tv.details).toHaveLength(1);
    });

  it("asks if only the last check was missed, however recent the one before (P3-126)", async () => {
    // The alert was due a minute ago; TVMaze was last asked 26 minutes ago,
    // before the last check planned 10 minutes ahead of the alert.
    const { tv, air } = await late(26 / 60, [1], 2 * HOUR - 60_000);
    air(1, new Date(Date.now() + 30 * DAY), 2);
    await db().prepare(`UPDATE work_items SET due_at = 9999999999999 WHERE kind = 'tvmaze_detail'`).run();
    await run(tv);
    expect(await kinds()).toEqual(["season_date_changed"]);
  });

  it("any overdue check goes first, even minutes after the last attempt (P3-126)", async () => {
    const { tv, air } = await late(5 / 60, [1], 2 * HOUR - 60_000);
    air(1, new Date(Date.now() + 30 * DAY), 2);
    await dueNow();
    await run(tv);
    expect(await kinds()).toEqual(["season_date_changed"]);
  });

  it("doesn't ask again right after a check (P3-122)", async () => {
    const { tv } = await late(0.2);
    await db().prepare(`UPDATE work_items SET due_at = 9999999999999 WHERE kind = 'tvmaze_detail'`).run();
    await run(tv);
    expect(tv.details).toEqual([]);
    expect(await kinds()).toEqual(["season_premiering"]);
  });
});

describe("extra requests for one show (§2.3)", () => {
  async function twoLookups() {
    const { tv } = await setup([1]);
    tv.show(1, [[1, "2020-01-01"], [2, day(3)], [3, day(5)]]);
    for (const [season, offset] of [[2, 3], [3, 5]] as const) {
      tv.episodes.set(`1:${season}`, { body: { season, number: 1, airdate: day(offset), airtime: "20:00", airstamp: `${day(offset)}T20:00:00Z` } });
    }
    const fetcher = tv.deps.fetcher;
    const lookups = () => tv.calls.filter((c) => c.includes("episodebynumber"));
    /** Runs `then` after the first lookup's answer. */
    const afterFirst = (then: () => Promise<unknown>) => {
      tv.deps.fetcher = async (url, init) => {
        const reply = await fetcher(url, init);
        if (url.includes("episodebynumber") && lookups().length === 1) await then();
        return reply;
      };
    };
    return { tv, lookups, afterFirst };
  }

  it("the run's time is up: the check starts over in the next run (P3-128)", async () => {
    const { tv, lookups, afterFirst } = await twoLookups();
    afterFirst(async () => { tv.clock += 90_000; });
    await run(tv);
    expect(lookups()).toHaveLength(1);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE state = 'idle' AND attempts = 0`)).toBe(1);
    await dueNow();
    await run(tv);
    expect(lookups()).toHaveLength(3);
    expect(Object.keys(JSON.parse((await snapshot()).snapshot_json).firstEpisodes)).toEqual(["2", "3"]);
  });

  it("nobody follows the show any more: no further request, and its work is removed (P3-128)", async () => {
    const { tv, lookups, afterFirst } = await twoLookups();
    afterFirst(() => db().prepare(`UPDATE watchlist_associations SET eligible = 0, effective_monitoring = 0`).run());
    await run(tv);
    expect(lookups()).toHaveLength(1);
    expect(await count(`SELECT COUNT(*) FROM work_items`)).toBe(0);
  });
});

describe("missing and merged shows (§3.4)", () => {
  it("one 404, or a 404 still in the index, isn't invalid (P3-18)", async () => {
    const { tv } = await setup([1]);
    await run(tv);
    tv.shows.delete(1);
    await dueNow();
    await run(tv);
    await run(tv); // the next run asks the full index
    expect(tv.calls.at(-1)).toBe("/updates/shows");
    expect(await count(`SELECT definitive_404s FROM shows`)).toBe(1);
    // Again within the day: no second full index, and it can't count twice.
    for (const hours of [1, 22.5]) {
      tv.clock += hours * HOUR;
      await dueNow();
      await run(tv);
      await run(tv);
    }
    expect(tv.calls.filter((c) => c === "/updates/shows")).toHaveLength(2);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE validation = 'valid' AND definitive_404s = 1`)).toBe(1);
    tv.full = { "1": 1 };
    tv.clock += 25 * HOUR;
    await dueNow();
    await run(tv);
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE validation = 'valid' AND definitive_404s = 0 AND first_404_at IS NULL`)).toBe(1);
  });

  it("two definitive 404s a day apart: invalid, data kept, reprojected, weekly recheck, recovery (P3-19, P3-84)", async () => {
    const { tv, id } = await setup([1]);
    await run(tv);
    tv.shows.delete(1);
    for (let i = 0; i < 2; i++) {
      await dueNow();
      await run(tv);
      await run(tv);
      tv.clock += 25 * HOUR;
    }
    expect(await count(`SELECT COUNT(*) FROM shows WHERE validation = 'invalid'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(1);
    expect(await kinds()).toEqual([]);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE projection_due_at IS NOT NULL`)).toBe(1);
    await projectInstallation(apiEnv(), id);
    await dueNow();
    tv.calls = [];
    await run(tv);
    expect(tv.details).toHaveLength(1);
    expect(await count(`SELECT due_at FROM work_items WHERE kind = 'tvmaze_detail'`)).toBeGreaterThan(tv.clock + 6 * DAY);
    // Back again: valid and monitored once more.
    tv.show(1, [[1, "2020-01-01"]], 3);
    await dueNow();
    await run(tv);
    await projectInstallation(apiEnv(), id);
    expect(await count(`SELECT effective_monitoring FROM watchlist_associations`)).toBe(1);
    // Invalid and only paused: nobody would monitor it.
    await db().prepare(`UPDATE shows SET validation = 'invalid'`).run();
    await db().prepare(`UPDATE watchlist_associations SET state = 'paused'`).run();
    await projectInstallation(apiEnv(), id);
    await dueNow();
    tv.calls = [];
    await run(tv);
    expect(tv.details).toEqual([]);
  });

  it("a merged show applies nothing and is reported (P3-20)", async () => {
    const { tv } = await setup([1]);
    tv.shows.set(1, { status: 301, headers: { location: "/shows/8" } });
    await run(tv);
    expect(await count(`SELECT COUNT(*) FROM provider_snapshots`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'tvmaze_identity:1'`)).toBe(1);
  });
});

describe("fair shares and scale (§2.3)", () => {
  it("routine work keeps a quarter of the calls while urgent work is waiting (P3-79)", async () => {
    const shows = Array.from({ length: 200 }, (_, i) => i + 1);
    const { tv } = await setup(shows);
    const ctx = await openContext(db());
    await runTvmaze(db(), ctx, { ...tv.deps, now: () => 0 + tv.clock }); // creates the work
    await db().prepare(`UPDATE work_items SET due_at = 0, priority = CASE WHEN show_id <= 150 THEN 2 ELSE 0 END WHERE kind = 'tvmaze_detail'`).run();
    tv.calls = [];
    const before = tv.clock;
    await run(tv);
    const ids = tv.details.map((c) => Number(c.split("/")[2]!.split("?")[0]));
    const routine = ids.filter((i) => i > 150).length;
    expect(ids.length).toBeGreaterThan(80);
    expect(ids.length).toBeLessThanOrEqual(91);
    expect(routine / ids.length).toBeGreaterThan(0.2);
    expect(routine / ids.length).toBeLessThan(0.3);
    expect(tv.clock - before).toBeLessThan(95_000);
  }, 60_000);
});

describe("cost at scale (§2.3)", () => {
  it("a full index over 1,000 changed shows reads rows in proportion to the shows", async () => {
    const N = 1000;
    await db().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})
      INSERT INTO shows (id, validation, created_at, admitted_at) SELECT i, 'valid', 0, 0 FROM n`).run();
    const { installationId } = await seedInstallation();
    await db().prepare(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq,
      effective_monitoring, eligible, monitored_since) SELECT ?, id, 'active', 0, 0, 0, 1, 1, 1 FROM shows`).bind(installationId).run();
    await db().prepare(`INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, observed_at,
      last_good_at, last_checked_at, last_validated_at, snapshot_hash, classifier_json) SELECT id, 'tvmaze', '', 1, ?1, 1, 1, 9, 9, 'h', ?2 FROM shows`)
      .bind(JSON.stringify({ name: "x", status: "Running", broadcaster: null, imdb: null, seasons: [], firstEpisodes: {}, nextEpisode: null, derived: { kind: "returning" } }),
        JSON.stringify({ told: { seasons: {}, ended: false }, calendar: {}, occurrences: {}, pending: {} })).run();
    const tv = new FakeTVMaze();
    tv.down = { status: 503 };
    await run(tv);
    await db().prepare(`UPDATE work_items SET due_at = 9999999999999`).run();
    await db().prepare(`UPDATE provider_state SET failures = 0, open_level = 0, open_until = NULL`).run();
    tv.down = null;
    tv.index = Object.fromEntries(Array.from({ length: N }, (_, i) => [i + 1, 5]));
    tv.shows.clear();
    const ctx = await openContext(db());
    await runTvmaze(db(), ctx, { ...tv.deps, fetcher: async (u, i) => u.includes("/updates/") ? tv.deps.fetcher(u, i) : new Response("", { status: 429 }) });
    expect(await count(`SELECT COUNT(*) FROM work_items WHERE wanted_version = 5`)).toBe(N);
    expect(ctx.usage.rowsRead).toBeLessThan(100 * N);
  }, 30_000);
});

describe("provider Worker and what the app sees", () => {
  const penv = () => ({ BACKEND: "dev" as const, DB: env.DB, JOURNAL: env.JOURNAL });

  it("runs only when switched on, on a known schema and outside maintenance (P3-46, P3-99)", async () => {
    const { tv } = await setup([1]);
    const go = () => providerScheduled(CRON_TVMAZE, penv(), tv.deps);
    await go();
    expect(tv.calls).toEqual([]);
    await setFlag("tvmaze_enabled", "1");
    await setMaintenance(true);
    await go();
    await setMaintenance(false);
    await setFlag("schema_version", "5");
    await go();
    expect(tv.calls).toEqual([]);
    await setFlag("schema_version", "6");
    await go();
    expect(tv.details).toHaveLength(1);
    expect(await count(`SELECT provider_calls FROM usage_daily WHERE component = 'cron:tvmaze'`)).toBe(2);
    expect((await getFlags(db())).tvmazeEnabled).toBe(true);
  });

  it("a show is active only with fresh TVMaze data and the provider on (P3-25, P3-120)", async () => {
    const { tv, device } = await setup([1, 2]);
    await setFlag("tvmaze_enabled", "1");
    await run(tv);
    await db().prepare(`UPDATE provider_snapshots SET provider = 'motn' WHERE show_id = 2`).run();
    const states = async () => {
      const r = await new Client().call("GET", "/v1/installations/current", { device });
      return Object.fromEntries((r.body.shows as { tvmazeId: number; serverMonitoring: string }[]).map((s) => [s.tvmazeId, s.serverMonitoring]));
    };
    expect(await states()).toEqual({ 1: "active", 2: "baseline_pending" });
    await db().prepare(`UPDATE provider_snapshots SET last_validated_at = ?`).bind(Date.now() - 49 * HOUR).run();
    expect((await states())[1]).toBe("provider_stale");
    await db().prepare(`UPDATE provider_snapshots SET last_validated_at = ?`).bind(Date.now()).run();
    await setFlag("tvmaze_enabled", "0");
    expect((await states())[1]).toBe("provider_stale");
  });
});
