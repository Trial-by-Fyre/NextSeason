// Choosing recipients (#27 §2.2, matrix P4-1 to P4-10) and switches (§2.3).

import { describe, expect, it } from "vitest";
import { inRollout, inRolloutSql } from "../src/demand";
import { openContext, guardedBatch } from "../src/db/guarded";
import { effectStatements } from "../src/security/catalog";
import { count, db, faulty, setFlag, useFreshDatabases } from "./helpers";
import { DAY, dateIn, deliveries, event, fanOut, FakeApns, follower, HOUR, later, pushOn, run, setOffers, setShow, states } from "./push-world";

useFreshDatabases();

const recipients = async () => new Set((await deliveries()).map((d) => d.installation_id));
const config = async (key: string, value: string) => {
  const ctx = await openContext(db());
  const done = await guardedBatch(db(), ctx, (g) => effectStatements(
    { db: db(), where: g.where, opId: crypto.randomUUID(), subject: `config:${key}`, backend: "dev", mode: "live" }, "config_set", { key, value, previous: "" }));
  expect(done.ok).toBe(true);
};

describe("who gets an alert", () => {
  it("only live, monitoring phones with a token, in the event's country (P4-1, P4-3, P4-4)", async () => {
    await pushOn();
    await setShow(1, [[2, "2020-01-01"]]);
    const yes = await follower([1]);
    const abroad = await follower([1], { country: "DE" });
    const suspended = await follower([1], { status: "suspended" });
    const provisional = await follower([1], { status: "provisional" }); // provisional access is off
    const noToken = await follower([1], { token: null });
    const moved = await follower([1]);
    await db().prepare(`UPDATE installations SET country_changed_at = ? WHERE id = ?`).bind(Date.now() - HOUR / 2, moved.id).run();
    const unknown = await follower([1]);
    await db().prepare(`UPDATE watchlist_associations SET monitored_since = NULL WHERE installation_id = ?`).bind(unknown.id).run();
    const disabled = await follower([1]);
    await db().prepare(`UPDATE apns_tokens SET disabled_version = token_version WHERE installation_id = ?`).bind(disabled.id).run();
    const fourth = await follower([1]);
    await db().prepare(`UPDATE watchlist_associations SET effective_monitoring = 0 WHERE installation_id = ?`).bind(fourth.id).run();

    await event(1, "season_available", { offers: [{ service: "netflix", type: "subscription" }] }, { country: "US" });
    expect(await fanOut()).toEqual(["done"]);
    expect(await recipients()).toEqual(new Set([yes.id]));
    await event(1, "series_ended");
    await fanOut();
    expect(await recipients()).toEqual(new Set([yes.id, abroad.id, moved.id]));
    for (const other of [suspended, provisional, noToken]) expect(await recipients()).not.toContain(other.id);
  });

  it("nobody who began monitoring after the last check without the news (P4-2)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    const newsSince = Date.now() - HOUR;
    await follower([1], { since: newsSince + 1 });
    const exactly = await follower([1], { since: newsSince });
    await event(1, "season_announced", { newsSince });
    await fanOut();
    expect(await recipients()).toEqual(new Set([exactly.id]));
  });

  it("2,500 followers, a crash between pages, a second delivery: one each (P4-5)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    await db().batch([
      db().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
        INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier, credential_generation, created_at, last_contact_at)
        SELECT printf('%08d-0000-4000-8000-000000000000', i), 'active', 'development', 'verified', 'dev', 'k' || i, 'v' || i, 1, 0, 0 FROM n`),
      db().prepare(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, tracking_id, monitoring_id, monitored_since)
        SELECT id, 1, 'active', 0, 0, 0, 1, 1, 't' || id, 'm' || id, 1 FROM installations`),
      db().prepare(`INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at, registration_id)
        SELECT id, id, id, id, 'authorized', 0, 'r' || id FROM installations`),
    ]);
    await event(1, "season_announced");
    let broken = true;
    const crashing = faulty(db(), { fault: (n) => (broken && n === 3 ? "error" : undefined) }); // claim, page 1, page 2
    expect(await fanOut(crashing)).toEqual(["retry"]);
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(1000);
    broken = false;
    await db().prepare(`UPDATE watchlist_associations SET monitored_since = ?, monitoring_id = 'later' WHERE installation_id GLOB '00002[3]*'`).bind(Date.now()).run();
    await db().prepare(`UPDATE outbox SET state = 'pending', next_attempt_at = 0`).run();
    expect(await fanOut()).toEqual(["done"]);
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(2400);
    await db().prepare(`UPDATE outbox SET state = 'pending', next_attempt_at = 0, done_at = NULL`).run();
    await fanOut();
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(2400);
    expect(await count(`SELECT COUNT(DISTINCT installation_id) FROM deliveries`)).toBe(2400);
  });

  it("seasons announced together are one alert, for the members that are news and alert (P4-6, P4-7)", async () => {
    await pushOn();
    await setShow(1, [[2, null], [3, null], [4, null], [5, null]]);
    const groupKey = "tvmaze:1:seasons:2,3,4";
    const long = await follower([1]);
    const late = await follower([1], { since: Date.now() - HOUR });
    await event(1, "season_announced", { season: 2, groupKey, newsSince: Date.now() - 2 * HOUR });
    await event(1, "season_announced", { season: 3, groupKey, newsSince: Date.now() });
    await event(1, "season_announced", { season: 4, groupKey, newsSince: Date.now() });
    await event(1, "season_announced", { season: 5, groupKey, newsSince: Date.now(), alert: false });
    await fanOut();
    expect(await deliveries()).toHaveLength(2);
    const apns = new FakeApns();
    await run(apns);
    const text = (token: string) => apns.sent.filter((s) => s.token === token).map((s) => s.body.aps.alert.body);
    expect(text(long.token)).toEqual(["Seasons 2, 3 and 4 announced. Dates to be confirmed."]);
    expect(text(late.token)).toEqual(["Seasons 3 and 4 announced. Dates to be confirmed."]);
    await event(1, "season_announced", { season: 5, alert: false });
    await fanOut();
    expect(await deliveries()).toHaveLength(2);
  });

  it("news from before push was switched on is never pushed, and repeating the switch changes nothing (P4-8)", async () => {
    await pushOn();
    await setFlag("push_enabled", "0");
    await setShow(1, [[2, null]]);
    await follower([1]);
    await event(1, "season_announced", {}, { detectedAt: Date.now() - DAY });
    await config("push_enabled", "1");
    await fanOut();
    expect(await deliveries()).toHaveLength(0);
    const since = await count(`SELECT CAST(value AS INTEGER) FROM config WHERE key = 'push_enabled_since'`);
    expect(since).toBeGreaterThan(Date.now() - 60_000);
    await event(1, "season_announced");
    await config("push_enabled", "1");
    expect(await count(`SELECT CAST(value AS INTEGER) FROM config WHERE key = 'push_enabled_since'`)).toBe(since);
    await fanOut();
    expect(await states()).toEqual(["pending"]);
    // Off ends what waits and tells the phones; on again doesn't bring it back.
    await config("push_enabled", "0");
    expect(await states()).toEqual(["suppressed:push_off"]);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE readiness_push_due_at IS NOT NULL`)).toBe(1);
    await event(1, "season_announced");
    await fanOut();
    expect(await deliveries()).toHaveLength(1);
  });

  it("an old fan-out row still works for 30 days (P4-9)", async () => {
    await pushOn();
    await setShow(1, [[2, null]]);
    await follower([1]);
    await event(1, "season_announced", {}, { detectedAt: Date.now() - 31 * DAY });
    await fanOut();
    expect(await deliveries()).toHaveLength(0);
    await event(1, "season_announced", {}, { detectedAt: Date.now() - 2 * DAY });
    await fanOut();
    expect(await deliveries()).toHaveLength(1);
  });

  it("the rollout share is stable and only grows (P4-10)", async () => {
    const ids = Array.from({ length: 400 }, () => crypto.randomUUID());
    const chosen = async (percent: number) => (await db().prepare(`SELECT value FROM json_each(?) WHERE ${inRolloutSql("value", String(percent))}`)
      .bind(JSON.stringify(ids)).all<{ value: string }>()).results.map((r) => r.value);
    let before: string[] = [];
    for (const percent of [0, 10, 50, 100]) {
      const now = await chosen(percent);
      expect(now).toEqual(ids.filter((id) => inRollout(id, percent)));
      expect(now).toEqual(expect.arrayContaining(before));
      before = now;
    }
    expect(before).toHaveLength(400);
    await pushOn();
    await setShow(1, [[2, null]]);
    const a = await follower([1], { id: "00000000-0000-4000-8000-000000000001" });
    await follower([1], { id: "ffffffff-0000-4000-8000-000000000001" });
    await config("push_rollout_percent", "50");
    expect(await count(`SELECT COUNT(*) FROM installations WHERE readiness_push_due_at IS NOT NULL`)).toBe(1);
    await event(1, "season_announced");
    await fanOut();
    expect(await recipients()).toEqual(new Set([a.id]));
  });
});

describe("premiere alerts go first", () => {
  it("and a premiere found late counts as one", async () => {
    await pushOn();
    const at = Date.now() + HOUR;
    await setShow(1, [[2, dateIn(HOUR), at]]);
    await setShow(2, [[2, "2020-01-01"]]);
    await setOffers(2, 2, { US: ["netflix|subscription|"] });
    await follower([1, 2]);
    await event(2, "season_available", { offers: [{ service: "netflix", type: "subscription" }] }, { country: "US" });
    await event(1, "season_scheduled", { premiereDate: dateIn(HOUR), premiereAt: at, replacesPremiere: true });
    await fanOut();
    await later();
    const apns = new FakeApns();
    await run(apns);
    expect(apns.sent.map((s) => s.body.showID)).toEqual([1, 2]);
  });
});
