// Sending and what Apple's answers do (#27 §3.2, §3.5, §3.8), with a simulated
// Apple service.

import { describe, expect, it } from "vitest";
import { openContext, guardedBatch } from "../src/db/guarded";
import { openToken, sealToken } from "../src/push/apns";
import { deleteInstallationRows } from "../src/security/sql";
import { count, db, failingOn, faulty, setFlag, setMaintenance, useFreshDatabases } from "./helpers";
import {
  DAY, dateIn, deliveries, event, fanOut, FakeApns, follower, HOUR, later, MINUTE, openAlerts, outcomes, pushOn, run, runWorker, setOffers, setShow, states, testKeys, type Reply,
} from "./push-world";

useFreshDatabases();

/** One follower of show 1 with one alert waiting. */
async function one(kind = "season_announced", payload: Record<string, unknown> = {}) {
  await pushOn();
  await setShow(1, [[1, "2020-01-01"], [2, payload.premiereDate as string ?? null, payload.premiereAt as number]]);
  const phone = await follower([1]);
  await event(1, kind, payload);
  await fanOut();
  return { phone, apns: new FakeApns() };
}
const history = async () => (await db().prepare(`SELECT last_seq, last_date, last_certain FROM season_push_history`).all()).results;
const state = async <T = number>(column: string) => (await db().prepare(`SELECT ${column} AS v FROM push_state`).first<{ v: T }>())!.v;

describe("the request", () => {
  it("says what the app and Apple need", async () => {
    const date = dateIn(60 * DAY);
    const { phone, apns } = await one("season_scheduled", { premiereDate: date });
    await run(apns);
    const [sent] = apns.sent;
    expect(sent!.url).toBe(`https://api.sandbox.push.apple.com/3/device/${phone.token}`);
    expect(sent!.body).toMatchObject({ aps: { alert: { title: "The Show" }, sound: "default" }, showID: 1, event: { epoch: 1, seq: 1 } });
    const get = (name: string) => sent!.headers.get(name);
    expect([get("apns-topic"), get("apns-push-type"), get("apns-priority"), get("apns-collapse-id")]).toEqual(["com.example.app", "alert", "10", "tv.1.S2"]);
    expect(get("apns-id")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(Number(get("apns-expiration")) * 1000).toBeGreaterThan(Date.now() + 29 * DAY);
    const [head, claims, signature] = get("authorization")!.replace("bearer ", "").split(".").map((p) => p.replaceAll("-", "+").replaceAll("_", "/"));
    expect(JSON.parse(atob(head!))).toEqual({ alg: "ES256", kid: "KEY0000001" });
    expect(JSON.parse(atob(claims!)).iss).toBe("TEAM000001");
    expect(atob(signature!)).toHaveLength(64);
    expect(await count(`SELECT COUNT(*) FROM delivery_attempts WHERE apns_id = '${get("apns-id")}'`)).toBe(1);
  });
});

describe("answers (P4-21 to P4-26)", () => {
  it("200: accepted once, whatever runs again", async () => {
    const date = dateIn(60 * DAY);
    const { apns } = await one("season_scheduled", { premiereDate: date });
    expect(await run(apns)).toMatchObject({ accepted: 1, requests: 1 });
    await db().prepare(`UPDATE outbox SET state = 'pending', next_attempt_at = 0, done_at = NULL`).run();
    await fanOut();
    await later();
    await run(apns);
    expect(apns.all).toHaveLength(1);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await history()).toEqual([{ last_seq: 1, last_date: date, last_certain: 1 }]);
    expect((await deliveries())[0]!.counted_at).toBeGreaterThan(0);
  });

  it.each<[string, Reply[], string, number]>([
    ["timeout, then 200", ["timeout", { status: 200 }], "apns_accepted", 2],
    ["timeout twice", ["timeout", "down"], "apns_ambiguous:no_answer", 2],
    ["timeout, 503, 200", ["timeout", { status: 503, reason: "ServiceUnavailable" }, { status: 200 }], "apns_accepted", 3],
    ["a 502 page, then a 200 with another ID", [{ status: 502, id: null, text: "<html>" }, { status: 200, id: "other" }], "apns_ambiguous:other_apns_id", 2],
    ["400 about the payload", [{ status: 400, reason: "PayloadEmpty" }], "apns_rejected:PayloadEmpty", 1],
    ["timeout, then refused for good", ["timeout", { status: 400, reason: "PayloadEmpty" }], "apns_ambiguous:PayloadEmpty", 2],
  ])("%s", async (_, replies, expected, submissions) => {
    const { apns } = await one("season_date_withdrawn");
    apns.reply = replies;
    for (let i = 0; i < 5; i++) {
      await run(apns);
      await later();
    }
    expect(await states()).toEqual([expected]);
    expect(apns.sent).toHaveLength(submissions);
    expect(new Set(apns.sent.map((s) => s.headers.get("apns-id"))).size).toBe(submissions);
    const told = expected.startsWith("apns_rejected") ? [] : [{ last_seq: 1, last_date: null, last_certain: expected === "apns_accepted" ? 1 : 0 }];
    expect(await history()).toEqual(told);
  });

  it("503: waits longer each time and gives up after the fifth, or when it expires", async () => {
    const { apns } = await one();
    apns.reply = { status: 503, reason: "ServiceUnavailable" };
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await run(apns);
      waits.push(Math.round(((await deliveries())[0]!.due_at - Date.now()) / MINUTE));
      if ((await deliveries())[0]!.state !== "pending") break;
      await later();
      await db().prepare(`UPDATE provider_state SET failures = 0, open_level = 0, open_until = NULL`).run();
    }
    expect(waits.slice(0, 4)).toEqual([15, 60, 360, 1440]);
    expect(apns.sent).toHaveLength(5);
    expect(await states()).toEqual(["apns_rejected:ServiceUnavailable"]);
  });

  it("Retry-After counts when it is longer; expiry wins", async () => {
    const { apns } = await one();
    apns.reply = { status: 429, reason: "TooManyRequests", retryAfter: 7200 };
    await run(apns);
    expect(Math.round(((await deliveries())[0]!.due_at - Date.now()) / MINUTE)).toBe(120);
    // Never later than the expiry, so that nothing waits for an alert that is over.
    const soon = Date.now() + HOUR;
    await db().prepare(`UPDATE provider_state SET failures = 0, open_level = 0, open_until = NULL`).run();
    await db().prepare(`UPDATE deliveries SET due_at = 0, expires_at = ?`).bind(soon).run();
    await run(apns);
    expect((await deliveries())[0]!.due_at).toBe(soon);
    apns.all.pop();
    await db().prepare(`UPDATE deliveries SET due_at = 0, expires_at = 1`).run();
    await run(apns);
    expect(await states()).toEqual(["expired:TooManyRequests"]);
    expect(apns.sent).toHaveLength(1);
  });
});

describe("interrupted and overlapping runs (P4-23, P4-32, P4-36, P4-90 to P4-92)", () => {
  const dieNow = () => db().batch([
    db().prepare(`UPDATE provider_state SET lease_until = 0`), db().prepare(`UPDATE deliveries SET claimed_at = 0 WHERE state = 'submitting'`)]);

  it("a run that dies counts as unanswered; its history is the same", async () => {
    const { apns } = await one("season_date_withdrawn");
    // The Worker disappears: the answer is never recorded.
    const broken = failingOn(db(), /UPDATE delivery_attempts SET outcome/);
    await expect(run(apns, {}, { db: broken })).rejects.toThrow();
    expect(await states()).toEqual(["submitting"]);
    await run(apns); // too early to tell
    expect(await states()).toEqual(["submitting"]);
    await dieNow();
    expect(await run(apns)).toMatchObject({ ambiguous: 1, requests: 0 });
    expect(await states()).toEqual(["pending:run_died"]);
    expect(await history()).toEqual([{ last_seq: 1, last_date: null, last_certain: 0 }]);
    await later();
    await run(apns);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await history()).toEqual([{ last_seq: 1, last_date: null, last_certain: 1 }]);
  });

  it("only one run at a time", async () => {
    const { apns } = await one();
    let second: unknown;
    apns.during = async () => { second = await run(new FakeApns()); };
    await run(apns);
    expect(second).toMatchObject({ skipped: "busy", requests: 0 });
  });

  it.each<[string, Reply]>([
    ["200", { status: 200 }], ["410", { status: 410, reason: "Unregistered", timestamp: Date.now() + DAY }],
    ["503", { status: 503, reason: "ServiceUnavailable" }], ["timeout", "timeout"],
  ])("a first try's late %s never undoes the second try's 200", async (_, reply) => {
    const { phone, apns } = await one("season_date_withdrawn");
    const second = new FakeApns();
    apns.reply = reply;
    apns.during = async () => {
      apns.during = undefined;
      await dieNow();
      await run(second);
      await later();
      await run(second);
      expect(await states()).toEqual(["apns_accepted"]);
    };
    const before = phone.token;
    await run(apns);
    expect(second.sent).toHaveLength(1);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await history()).toEqual([{ last_seq: 1, last_date: null, last_certain: 1 }]);
    expect((await deliveries())[0]).toMatchObject({ attempts: 2, ambiguous: 1, refusals: 0 });
    expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE token = '${before}' AND disabled_version IS NOT NULL`)).toBe(0); // the newer request showed that it works
  });

  it("a late 200 counts while the next try waits, is refused or has ended", async () => {
    for (const end of ["pending", "submitting", "apns_rejected", "expired", "suppressed"]) {
      await db().batch(["delivery_attempts", "deliveries", "season_push_history", "apns_tokens", "watchlist_associations", "outbox"].map((t) => db().prepare(`DELETE FROM ${t}`)));
      const { apns } = await one("season_date_withdrawn");
      apns.during = async () => { await db().prepare(`UPDATE deliveries SET state = ?, attempt_id = 'another'`).bind(end).run(); };
      await run(apns);
      expect((await states())[0]).toMatch("apns_accepted");
      expect(await history()).toHaveLength(1);
    }
  });

  it("a late error changes nothing but its own try", async () => {
    const { apns } = await one("season_date_withdrawn");
    apns.reply = { status: 400, reason: "PayloadEmpty" };
    apns.during = async () => { await db().prepare(`UPDATE deliveries SET attempt_id = 'another', due_at = 5`).run(); };
    await run(apns);
    expect((await deliveries())[0]).toMatchObject({ state: "submitting", due_at: 5, ambiguous: 0, refusals: 0 });
    expect(await outcomes()).toEqual(["rejected"]);
  });

  it.each(["removed", "saved again"])("a show %s during the request gets no history (P4-91)", async (how) => {
    const { phone, apns } = await one("season_date_withdrawn");
    apns.during = async () => {
      if (how === "removed") await db().prepare(`DELETE FROM watchlist_associations`).run();
      else await db().prepare(`UPDATE watchlist_associations SET tracking_id = 'new' WHERE installation_id = ?`).bind(phone.id).run();
    };
    await run(apns);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await history()).toEqual([]);
  });

  it("a run from before a restore writes nothing (P4-92)", async () => {
    const { apns } = await one();
    apns.during = async () => { await setFlag("fence", "after-the-restore"); };
    await expect(run(apns)).rejects.toThrow();
    expect(await states()).toEqual(["submitting"]);
    expect(await outcomes()).toEqual([null]);
  });

  it("a batch reported as failed that had committed changes nothing twice (P4-36)", async () => {
    const { apns } = await one("season_date_withdrawn");
    let recording = 0;
    const lying = faulty(db(), { beforeBatch: (n) => { if (apns.sent.length === 1 && recording === 0) recording = n; }, fault: (n) => (n === recording ? "timeout_after_commit" : undefined) });
    await run(apns, {}, { db: lying });
    expect(recording).toBeGreaterThan(0);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await state<string>("recent")).toBe("0");
  });

  it("an installation deleted during the request leaves no row (P4-65)", async () => {
    const { phone, apns } = await one("season_date_withdrawn");
    apns.during = async () => {
      await guardedBatch(db(), await openContext(db()), (g) => deleteInstallationRows(db(), g.where, phone.id));
    };
    await run(apns);
    for (const table of ["deliveries", "delivery_attempts", "season_push_history", "apns_tokens"]) expect(await count(`SELECT COUNT(*) FROM ${table}`)).toBe(0);
  });
});

describe("between the decision and the claim (P4-70, P4-71, P4-13)", () => {
  const claimOf = (change: () => Promise<unknown>) => {
    let done = false;
    // The facts are one batch of SELECTs; the change lands right after it.
    return new Proxy(db(), {
      get(target, prop) {
        if (prop !== "batch") { const v = Reflect.get(target, prop); return typeof v === "function" ? v.bind(target) : v; }
        return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements);
          if (!done && statements.length > 12) { done = true; await change(); }
          return result;
        };
      },
    }) as D1Database;
  };
  const sql = (text: string) => () => db().prepare(text).run();
  it.each<[string, () => Promise<unknown>, string]>([
    ["paused", sql(`UPDATE watchlist_associations SET state = 'paused', monitored_since = NULL, monitoring_id = NULL`), "suppressed:paused"],
    ["paused and resumed", sql(`UPDATE watchlist_associations SET monitored_since = ${Date.now() * 2}, monitoring_id = 'again'`), "suppressed:not_news"],
    ["country changed", sql(`UPDATE installations SET country = 'DE', projection_token = 'x'`), "suppressed:country_changed"],
    ["suspended", sql(`UPDATE installations SET status = 'suspended'`), "suppressed:not_live"],
    ["offer gone", () => setOffers(1, 2, { US: [] }), "suppressed:superseded"],
    ["push off", sql(`UPDATE config SET value = '0' WHERE key = 'push_enabled'`), "suppressed:push_off"],
    ["token withdrawn", sql(`DELETE FROM apns_tokens`), "suppressed:no_token"],
  ])("%s: decided again, not sent", async (_, change, expected) => {
    await pushOn();
    await setShow(1, [[2, "2020-01-01"]]);
    await setOffers(1, 2, { US: ["netflix|buy|"] });
    await follower([1]);
    await event(1, "season_available", { offers: [{ service: "netflix", type: "buy" }] }, { country: "US" });
    await fanOut();
    const apns = new FakeApns();
    await run(apns, {}, { db: claimOf(change) });
    expect(apns.sent).toHaveLength(0);
    expect(await states()).toEqual([expected]);
    expect(await outcomes()).toEqual([]);
  });

  it("a token replaced meanwhile: the new one is used", async () => {
    const { apns } = await one();
    await run(apns, {}, { db: claimOf(sql(`UPDATE apns_tokens SET token = 'bb', token_version = 'v2', registration_id = 'r2'`)) });
    expect(apns.sent.map((s) => s.token)).toEqual(["bb"]);
  });

  it("maintenance that began after the claim: nothing is sent, and no try is used (P4-34)", async () => {
    const { apns } = await one();
    await run(apns, {}, { db: claimOf(() => setMaintenance(true)) });
    expect(apns.sent).toHaveLength(0);
    expect((await deliveries())[0]).toMatchObject({ state: "pending", ambiguous: 0, refusals: 0 });
    expect(await outcomes()).toEqual(["not_sent_again"]);
  });
});

describe("switches and volume", () => {
  it("dispatch off keeps alerts, and so does a missing key (P4-34)", async () => {
    const { apns } = await one();
    await setFlag("dispatch_enabled", "0");
    expect(await run(apns)).toMatchObject({ skipped: "paused" });
    await setFlag("dispatch_enabled", "1");
    await runWorker(apns, { APNS_PRIVATE_KEY: undefined });
    expect(await openAlerts()).toContain("push_key_missing");
    expect(await states()).toEqual(["pending"]);
    await setMaintenance(true);
    await runWorker(apns);
    expect(apns.all).toHaveLength(0);
    await setMaintenance(false);
    await runWorker(apns);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await count(`SELECT COUNT(*) FROM heartbeats WHERE name = 'push' AND last_success_at IS NOT NULL`)).toBe(1);
  });

  it("dispatch switched off during a run stops it at once (P4-34)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    for (let i = 0; i < 20; i++) await follower([1]);
    await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    apns.during = async () => { await setFlag("dispatch_enabled", "0"); };
    expect(await run(apns)).toMatchObject({ skipped: "paused", accepted: 6 });
    expect((await states()).filter((s) => s === "pending")).toHaveLength(14);
  });

  it("an alert whose data can't be read is put aside and doesn't stop the others", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    await setShow(2, [[2, null]]);
    await follower([1]);
    await follower([2]);
    await event(1, "season_announced");
    await event(2, "season_announced");
    await fanOut();
    await db().prepare(`UPDATE provider_snapshots SET snapshot_json = '{' WHERE show_id = 1`).run();
    await run(new FakeApns());
    expect((await states()).sort()).toEqual(["apns_accepted", "pending:undecidable"]);
    await db().prepare(`UPDATE provider_snapshots SET snapshot_json = '{"seasons":null}' WHERE show_id = 1`).run();
    await later();
    await run(new FakeApns());
    expect(await openAlerts()).toContain("push_defect:undecidable");
    await db().prepare(`UPDATE deliveries SET due_at = 0, premiere = 1, expires_at = 1 WHERE state = 'pending'`).run();
    await run(new FakeApns());
    expect((await states()).sort()).toEqual(["apns_accepted", "expired:undecidable"]);
  });

  it("one phone with very many alerts doesn't shrink the groups", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    const busy = await follower([1]);
    await db().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
      INSERT INTO deliveries (id, installation_id, alert_key, show_id, kind, tracking_id, state, due_at, expires_at, created_at, updated_at)
      SELECT 'x' || i, ?, 'x' || i, 1, 'season_announced', 't', 'pending', 0, 9e15, 0, 0 FROM n`).bind(busy.id).run();
    for (let i = 0; i < 5; i++) await follower([1]);
    await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    let clock = 0;
    apns.during = () => { clock = 60_000; }; // one group only
    await run(apns, {}, { clock: () => clock });
    expect(apns.sent).toHaveLength(5); // the sixth place went to the busy phone
  });

  it("an unknown schema stops the Worker with an alert (P4-68)", async () => {
    const { apns } = await one();
    await setFlag("breaking_schema_version", "99");
    await runWorker(apns);
    expect(apns.all).toHaveLength(0);
    expect(await openAlerts()).toEqual(["schema_incompatible"]);
  });

  it("25 shows in a day: 20 alerts, the premiere first (P4-20)", async () => {
    await pushOn();
    const shows = Array.from({ length: 25 }, (_, i) => i + 1);
    const at = Date.now() + 2 * HOUR;
    for (const id of shows) await setShow(id, id === 25 ? [[2, dateIn(2 * HOUR), at]] : [[2, null]]);
    const phone = await follower(shows);
    await db().batch([
      db().prepare(`INSERT INTO complimentary_claims (id, backend, app_transaction_id, status, claim_code, claimed_at) VALUES ('c', 'dev', 'a', 'approved', 'C', 0)`),
      db().prepare(`UPDATE installations SET app_transaction_id = 'a'`),
      db().prepare(`INSERT INTO entitlement_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id, state, linked_at, last_seen_at) VALUES ('complimentary', 'c', ?, 'a', 'effective', 0, 0)`).bind(phone.id),
    ]);
    for (const id of shows) await event(id, id === 25 ? "season_premiering" : "season_announced", id === 25 ? { premiereDate: dateIn(2 * HOUR), premiereAt: at } : {});
    await fanOut();
    const apns = new FakeApns();
    apns.reply = ["timeout", { status: 503, reason: "ServiceUnavailable" }, { status: 200 }];
    for (let i = 0; i < 4; i++) {
      await run(apns);
      await later();
    }
    const all = await states();
    expect(all.filter((s) => s === "apns_accepted")).toHaveLength(20); // the premiere counts too
    expect(all.filter((s) => s === "suppressed:daily_limit")).toHaveLength(5);
    expect(await openAlerts()).toContain("push_daily_limit");
    expect(apns.sent[0]!.body.showID).toBe(25);
  });

  it("a premiere that arrives in the middle goes next (P4-35)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    const at = Date.now() + 2 * HOUR;
    await setShow(2, [[2, dateIn(2 * HOUR), at]]);
    for (let i = 0; i < 20; i++) await follower([1]);
    await follower([2]);
    await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    apns.during = async () => {
      if (apns.sent.length !== 1) return;
      await event(2, "season_premiering", { premiereDate: dateIn(2 * HOUR), premiereAt: at });
      await fanOut();
    };
    expect(await run(apns)).toMatchObject({ accepted: 21 });
    expect(apns.sent.findIndex((s) => s.body.showID === 2)).toBeLessThan(12); // in the second group of six
  });

  it("a run that takes too long stops between groups, with everything recorded (P4-76)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    for (let i = 0; i < 14; i++) await follower([1]);
    await event(1, "season_announced");
    await fanOut();
    let clock = 0;
    const apns = new FakeApns();
    await run(apns, {}, { clock: () => (clock = apns.sent.length >= 12 ? 60_000 : 0) });
    expect(clock).toBe(60_000);
    expect(apns.sent).toHaveLength(12);
    expect((await states()).sort()).toEqual([...Array(12).fill("apns_accepted"), "pending", "pending"]);
  });
});

describe("the provider token (P4-33, P4-78)", () => {
  const auth = (apns: FakeApns) => apns.sent.map((s) => s.headers.get("authorization"));
  const again = () => db().prepare(`UPDATE deliveries SET state = 'pending', due_at = 0`).run();

  it("is kept for 45 minutes, encrypted, and replaced when the key changes or it is damaged", async () => {
    const { apns } = await one();
    for (let i = 0; i < 3; i++) { await run(apns); await again(); }
    expect(new Set(auth(apns)).size).toBe(1);
    const sealed = await state<string>("provider_token");
    expect(sealed).not.toContain(auth(apns)[0]!.slice(7, 30));
    await db().prepare(`UPDATE push_state SET provider_token_at = provider_token_at - ${46 * MINUTE}`).run();
    await run(apns); await again();
    expect(new Set(auth(apns)).size).toBe(2);
    await db().prepare(`UPDATE push_state SET provider_token = 'AAAA.BBBB'`).run();
    await run(apns); await again();
    await run(apns, { keyId: "KEY0000002" });
    expect(new Set(auth(apns)).size).toBe(4);
  });

  it("can only be opened with the same key, place and time", async () => {
    const k = await testKeys();
    const sealed = await sealToken(k, "secret", 5);
    expect(await openToken(k, sealed, 5)).toBe("secret");
    expect(await openToken(k, sealed, 6)).toBeNull();
    for (const change of [{ backend: "prod" }, { keyId: "x" }, { teamId: "x" }, { topic: "x" }]) expect(await openToken({ ...k, ...change }, sealed, 5)).toBeNull();
    expect(await openToken(k, "nonsense", 5)).toBeNull();
  });

  it("expired for Apple: renewed once and sent again; if it is new, that is a fault", async () => {
    const { apns } = await one();
    apns.reply = [{ status: 403, reason: "ExpiredProviderToken" }, { status: 200 }];
    const at = Date.now() - 30 * MINUTE;
    await db().prepare(`UPDATE push_state SET provider_token = ?, provider_token_at = ?`).bind(await sealToken(await testKeys(), "old", at), at).run();
    await run(apns);
    expect(auth(apns)[0]).toBe("bearer old");
    expect(auth(apns)).toHaveLength(2);
    expect(await states()).toEqual(["apns_accepted"]);
    // Two requests, each with its own attempt row and apns-id; only one counts as a try.
    expect(await outcomes()).toEqual(["not_sent_again", "accepted"]);
    expect(new Set(apns.sent.map((s) => s.headers.get("apns-id"))).size).toBe(2);
    expect((await deliveries())[0]).toMatchObject({ ambiguous: 0, refusals: 0 });
    // Maintenance begins before the second request: it isn't made, and nothing is at fault.
    await again();
    const old = Date.now() - 31 * MINUTE;
    await db().prepare(`UPDATE push_state SET provider_token = ?, provider_token_at = ?`).bind(await sealToken(await testKeys(), "old", old), old).run();
    apns.reply = { status: 403, reason: "ExpiredProviderToken" };
    apns.during = async () => { await setMaintenance(true); };
    await run(apns).catch(() => undefined);
    apns.during = undefined;
    expect(apns.sent).toHaveLength(3);
    await setMaintenance(false);
    expect(await state("fault_code")).toBeNull();
    await again();
    apns.reply = { status: 403, reason: "ExpiredProviderToken" };
    await run(apns);
    expect(await state<string>("fault_code")).toBe("ExpiredProviderToken");
    expect((await deliveries())[0]!.state).toBe("pending");
  });

  it.each<[string, string, string]>([
    ["show paused", `UPDATE watchlist_associations SET state = 'paused', monitoring_id = NULL, monitored_since = NULL`, "suppressed:paused"],
    ["show removed", `DELETE FROM watchlist_associations`, "suppressed:show_removed"],
    ["installation suspended", `UPDATE installations SET status = 'suspended'`, "suppressed:not_live"],
    ["token withdrawn", `DELETE FROM apns_tokens`, "suppressed:no_token"],
    ["push switched off", `UPDATE config SET value = '0' WHERE key = 'push_enabled'`, "suppressed:push_off"],
    ["no longer true", `UPDATE provider_snapshots SET snapshot_json = json_remove(snapshot_json, '$.seasons[1]')`, "suppressed:superseded"],
  ])("after a renewal every check runs again: %s (B1)", async (_, sql, expected) => {
    const { apns } = await one();
    const at = Date.now() - 30 * MINUTE;
    await db().prepare(`UPDATE push_state SET provider_token = ?, provider_token_at = ?`).bind(await sealToken(await testKeys(), "old", at), at).run();
    apns.reply = [{ status: 403, reason: "ExpiredProviderToken" }, { status: 200 }];
    apns.during = async () => { await db().prepare(sql).run(); };
    await run(apns);
    expect(apns.sent).toHaveLength(1);
    expect(await states()).toEqual([expected]);
    expect(await state("fault_code")).toBeNull();
  });

  it("a database failure during the renewal doesn't lose the answers already there", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    const phones = [await follower([1]), await follower([1])];
    await event(1, "season_announced");
    await fanOut();
    const at = Date.now() - 30 * MINUTE;
    await db().prepare(`UPDATE push_state SET provider_token = ?, provider_token_at = ?`).bind(await sealToken(await testKeys(), "old", at), at).run();
    const apns = new FakeApns();
    apns.replies.set(phones[0]!.token, { status: 403, reason: "ExpiredProviderToken" });
    await expect(run(apns, {}, { db: failingOn(db(), /SET provider_token =/) })).rejects.toThrow();
    expect(apns.sent).toHaveLength(2);
    expect((await states()).sort()).toEqual(["apns_accepted", "pending:ExpiredProviderToken"]);
    expect(await state("fault_code")).toBeNull();
  });

  it("too many updates only pauses", async () => {
    const { apns } = await one();
    apns.reply = { status: 429, reason: "TooManyProviderTokenUpdates" };
    await run(apns);
    expect((await deliveries())[0]).toMatchObject({ state: "pending", refusals: 0, ambiguous: 0 });
    expect(await state("fault_code")).toBeNull();
    expect(await run(apns)).toMatchObject({ skipped: "token_updates", requests: 0 });
    await db().prepare(`UPDATE push_state SET paused_until = 1`).run();
    apns.reply = { status: 200 };
    await run(apns);
    expect(await states()).toEqual(["apns_accepted"]);
    expect(await state("pauses")).toBe(0);
  });
});

it("the alerts of one run never appear in the logs (P4-66)", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const { phone, apns } = await one();
    apns.reply = [{ status: 400, reason: "PayloadEmpty" }, "timeout"];
    await runWorker(apns);
    await event(1, "season_announced");
    await fanOut();
    await runWorker(apns);
    const text = lines.join("\n") + JSON.stringify((await db().prepare(`SELECT * FROM alerts`).all()).results);
    expect(lines.some((l) => l.includes("push_refused"))).toBe(true);
    for (const secret of [phone.token, phone.id, "The Show", "bearer", "PRIVATE KEY"]) expect(text).not.toContain(secret);
  } finally {
    console.log = original;
  }
});

