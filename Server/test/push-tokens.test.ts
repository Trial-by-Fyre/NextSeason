// Bad device tokens, the safeguard, faults and outages (#27 §3.6, §3.7), and what
// registration, restores and retention do to push data.

import { describe, expect, it } from "vitest";
import { openContext, guardedBatch } from "../src/db/guarded";
import { purge } from "../src/retention";
import { projectInstallation } from "../src/projection";
import { effectStatements } from "../src/security/catalog";
import { runReplayJob } from "../src/security/replay";
import { apiEnv, Client, watchlist } from "./api";
import { owner } from "./motn-world";
import { runSqlFile } from "./sqlfiles";
import { count, db, faulty, journal, restoreSnapshot, setFlag, takeSnapshot, useFreshDatabases } from "./helpers";
import { DAY, event, fanOut, FakeApns, follower, HOUR, later, MINUTE, openAlerts, outcomes, pushOn, run, setShow, states, type Reply } from "./push-world";

useFreshDatabases();

const BAD: Reply = { status: 400, reason: "BadDeviceToken" };
const gone = (timestamp = Date.now()): Reply => ({ status: 410, reason: "Unregistered", timestamp });
const disabled = () => count(`SELECT COUNT(*) FROM apns_tokens WHERE disabled_version = token_version`);
const config = async (key: string) => (await db().prepare(`SELECT value FROM config WHERE key = ?`).bind(key).first<{ value: string }>())!.value;
const due = () => db().batch([db().prepare(`UPDATE deliveries SET due_at = 0 WHERE state = 'pending'`), db().prepare(`UPDATE apns_tokens SET retry_at = 0 WHERE retry_at IS NOT NULL`)]);
const news = async () => { await event(1, "season_announced"); await fanOut(); };

let made = 0;
/** So many followers of show 1, with an alert waiting for each. */
async function many(n: number) {
  await pushOn();
  await setShow(1, [[2, null]]);
  const phones = [];
  // IDs in order, because alerts are created, and so sent, in that order.
  for (let i = 0; i < n; i++) phones.push(await follower([1], { id: `${String(++made).padStart(8, "0")}-0000-4000-8000-000000000000` }));
  await news();
  return { phones, apns: new FakeApns() };
}
const byOwner = async (key: string, value: string) => guardedBatch(db(), await openContext(db()), (g) => effectStatements(
  { db: db(), where: g.where, opId: crypto.randomUUID(), subject: `config:${key}`, backend: "dev", mode: "live" }, "config_set", { key, value, previous: "" }));
/** What /current tells this phone. */
const serverPush = async (phone: Awaited<ReturnType<typeof follower>>) =>
  (await new Client().call("GET", "/v1/installations/current", { device: phone })).body.serverPushEnabled;

describe("410 (P4-27)", () => {
  it("disables exactly that registration, through the journal", async () => {
    const { apns, phones } = await many(1);
    apns.reply = gone();
    await run(apns);
    expect(await states()).toEqual(["apns_rejected:Unregistered"]);
    expect(await disabled()).toBe(1);
    expect(await journal().prepare(`SELECT action, outcome FROM journal`).first()).toEqual({ action: "token_disabled", outcome: "committed" });
    expect(await count(`SELECT COUNT(*) FROM installations WHERE token_unusable_since IS NOT NULL`)).toBe(1);
    expect(await serverPush(phones[0]!)).toBe(false);
  });

  it("is old news if the app registered after Apple's time, or sends none", async () => {
    for (const reply of [gone(Date.now() - HOUR), { status: 410, reason: "Unregistered" }]) {
      const { apns } = await many(1);
      await db().prepare(`UPDATE apns_tokens SET updated_at = ?`).bind(Date.now() - MINUTE).run();
      apns.reply = reply;
      await run(apns);
      expect(await disabled()).toBe(0);
      await db().prepare(`DELETE FROM watchlist_associations`).run();
    }
  });

  it("leaves a registration renewed during the request alone", async () => {
    const { apns, phones: [phone] } = await many(1);
    apns.reply = gone(Date.now() + DAY);
    apns.during = async () => {
      const put = await new Client().call("PUT", "/v1/apns-token", { device: phone!, body: { token: phone!.token, authorizationStatus: "authorized" } });
      expect(put.status).toBe(200);
    };
    await run(apns);
    expect(await disabled()).toBe(0);
    expect(await serverPush(phone!)).toBe(true);
  });

  it("leaves it alone too when it is renewed just before the write (P4-93)", async () => {
    const { apns } = await many(1);
    apns.reply = gone(Date.now() + DAY);
    const late = faulty(db(), { beforeBatch: async () => {
      if ((await outcomes())[0] === "token_bad") await db().prepare(`UPDATE apns_tokens SET registration_id = 'renewed'`).run();
    } });
    await run(apns, {}, { db: late });
    expect(await outcomes()).toEqual(["token_bad"]);
    expect(await disabled()).toBe(0);
  });
});

describe("the newest request decides about a registration (B2, B3)", () => {
  const mark = () => count(`SELECT COUNT(*) FROM apns_tokens WHERE failing_registration_id = registration_id`);
  /** Two alerts for one phone. The first one's run stalls while another sends the second. */
  async function overlapping(first: Reply, second: Reply) {
    const { apns, phones: [phone] } = await many(1);
    // Another phone proves that the setup is right.
    const other = await follower([1]);
    await news();
    await run(new FakeApns());
    await db().prepare(`DELETE FROM deliveries WHERE installation_id = ?`).bind(phone!.id).run();
    await event(1, "season_announced");
    await event(1, "season_announced");
    await fanOut();
    await db().prepare(`DELETE FROM deliveries WHERE installation_id = ? AND state = 'pending'`).bind(other.id).run();
    const newer = new FakeApns();
    newer.reply = second;
    apns.reply = first;
    apns.during = async () => {
      apns.during = undefined;
      await db().prepare(`UPDATE provider_state SET lease_until = 0`).run();
      await run(newer);
      expect(newer.sent).toHaveLength(1);
    };
    return { apns, phone: phone! };
  }

  it.each<[string, Reply]>([["BadDeviceToken", BAD], ["Unregistered", gone(Date.now() + DAY)]])(
    "a late %s neither marks nor disables a token that a newer request proved good", async (_, reply) => {
      const { apns, phone } = await overlapping(reply, { status: 200 });
      await run(apns);
      expect(await outcomes()).toContain("token_unclear");
      expect(await mark()).toBe(0);
      expect(await disabled()).toBe(0);
      expect(await serverPush(phone)).toBe(true);
      // Its alert isn't lost: the next try decides.
      await db().prepare(`UPDATE provider_state SET lease_owner = NULL, lease_until = NULL`).run();
      apns.reply = { status: 200 };
      await later();
      await run(apns);
      expect((await states()).filter((s) => s !== "apns_accepted")).toEqual([]);
    });

  it("a late acceptance doesn't clear a newer failure", async () => {
    const { apns, phone } = await overlapping({ status: 200 }, BAD);
    await byOwner("token_disabling_enabled", "0"); // so that it is only marked
    await run(apns);
    expect(await mark()).toBe(1);
    expect(await serverPush(phone)).toBe(false);
  });

  it("an acceptance between the answer and the write stops the disabling", async () => {
    const { apns } = await many(1);
    apns.reply = gone(Date.now() + DAY);
    const late = faulty(db(), { beforeBatch: async () => {
      if ((await outcomes()).length === 1 && (await outcomes())[0] === "token_bad") {
        await db().prepare(`INSERT INTO delivery_attempts SELECT 'newer', delivery_id, 2, 'x', token_version, registration_id, setup, started_at + 1, started_at + 2, 'accepted', 200, NULL, NULL FROM delivery_attempts`).run();
      }
    } });
    await run(apns, {}, { db: late });
    expect(await outcomes()).toEqual(["token_bad", "accepted"]);
    expect(await disabled()).toBe(0);
  });

  it("an outdated 410 changes nothing about the phone", async () => {
    const { apns, phones: [phone] } = await many(1);
    await db().prepare(`UPDATE apns_tokens SET updated_at = ?`).bind(Date.now() - MINUTE).run();
    apns.reply = gone(Date.now() - HOUR);
    await run(apns);
    expect(await states()).toEqual(["apns_rejected:Unregistered"]);
    expect([await mark(), await disabled()]).toEqual([0, 0]);
    expect(await serverPush(phone!)).toBe(true);
  });
});

describe("BadDeviceToken (P4-28, P4-29, P4-73 to P4-75, P4-88, P4-96, P4-97)", () => {
  it("on a healthy backend disables that token", async () => {
    const { apns, phones } = await many(3);
    apns.replies.set(phones[0]!.token, BAD);
    await run(apns);
    expect((await states()).sort()).toEqual(["apns_accepted", "apns_accepted", "apns_rejected:BadDeviceToken"]);
    expect(await disabled()).toBe(1);
  });

  it("an acceptance for the same installation proves nothing", async () => {
    const { apns, phones: [phone] } = await many(1);
    await run(apns);
    await news();
    apns.reply = BAD;
    await run(apns);
    expect(await disabled()).toBe(0);
    expect(await serverPush(phone!)).toBe(false);
  });

  it("for everyone from the start: trial mode, nothing disabled; the corrected setup sends by itself", async () => {
    const { apns, phones } = await many(5);
    apns.reply = BAD;
    await run(apns);
    expect(new Set(await states())).toEqual(new Set(["pending:BadDeviceToken"]));
    expect(await serverPush(phones[0]!)).toBe(false);
    expect(await run(apns)).toMatchObject({ requests: 0 }); // left alone for an hour
    await due();
    await run(apns);
    expect(await openAlerts()).toContain("push_trial");
    expect(apns.sent).toHaveLength(10);
    expect(await disabled()).toBe(0);
    apns.reply = { status: 200 };
    expect(await run(apns, { backend: "beta" })).toMatchObject({ accepted: 5 });
    expect(apns.sent.at(-1)!.url).toMatch(/^https:\/\/api\.push\.apple\.com/);
    expect(await serverPush(phones[0]!)).toBe(true);
    await run(apns, { backend: "beta" });
    expect(await openAlerts()).not.toContain("push_trial");
  });

  it("a wrong setup with many alerts waiting reaches a dozen phones at most; a new registration sends at once", async () => {
    const { apns, phones } = await many(40);
    apns.reply = BAD;
    await run(apns);
    expect(apns.sent).toHaveLength(12); // one group, then one at a time
    expect(await openAlerts()).toContain("push_trial");
    const tried = phones.find((p) => p.token === apns.sent[0]!.token)!;
    await new Client().call("PUT", "/v1/apns-token", { device: tried, body: { token: tried.token, authorizationStatus: "authorized" } });
    await db().prepare(`UPDATE deliveries SET due_at = due_at + 9e9 WHERE installation_id <> ?`).bind(tried.id).run();
    apns.reply = { status: 200 };
    expect(await run(apns)).toMatchObject({ accepted: 1 });
  });

  it("a few dead tokens and one healthy phone: the trial ends at the first acceptance", async () => {
    const { apns, phones } = await many(4);
    for (const p of phones.slice(0, 3)) apns.replies.set(p.token, BAD);
    apns.replies.set(phones[3]!.token, [{ status: 503, reason: "ServiceUnavailable" }, { status: 200 }]);
    await run(apns);
    expect(await disabled()).toBe(0);
    await due();
    await run(apns);
    expect(await openAlerts()).not.toContain("push_trial");
    await due();
    await run(apns);
    expect(await disabled()).toBe(3);
    expect(await config("token_disabling_enabled")).toBe("1");
  });

  it("many junk tokens: disabling stops, working phones are served, only the owner starts it again", async () => {
    const { apns, phones } = await many(32);
    for (const p of phones.slice(2)) apns.replies.set(p.token, BAD);
    await run(apns);
    const few = await disabled();
    expect(few).toBeGreaterThan(0);
    expect(few).toBeLessThanOrEqual(12);
    expect(await config("token_disabling_enabled")).toBe("0");
    expect(await openAlerts()).toContain("push_token_disabling_stopped");
    expect(await journal().prepare(`SELECT COUNT(*) AS n FROM journal WHERE action = 'config_set' AND outcome = 'committed'`).first()).toEqual({ n: 1 });
    await news();
    await due();
    await run(apns);
    expect(await disabled()).toBe(few);
    expect(await count(`SELECT COUNT(*) FROM deliveries WHERE state = 'apns_accepted'`)).toBe(4);
    for (const p of phones.slice(0, 2)) expect(await serverPush(p)).toBe(true);
    expect(await serverPush(phones.at(-1)!)).toBe(false);

    await byOwner("token_disabling_enabled", "1");
    expect(await db().prepare(`SELECT recent, disabling_stopped_at FROM push_state`).first()).toEqual({ recent: "", disabling_stopped_at: null });
    expect(await openAlerts()).not.toContain("push_token_disabling_stopped");
    await db().prepare(`DELETE FROM deliveries WHERE state = 'pending'`).run();
    const last = await follower([1]);
    apns.replies.set(last.token, BAD);
    await news();
    await db().prepare(`DELETE FROM deliveries WHERE state = 'pending' AND installation_id <> ?`).bind(last.id).run();
    await run(apns);
    expect(await disabled()).toBe(few + 1);
    expect(await config("token_disabling_enabled")).toBe("1");
  });

  it("many junk tokens before the first healthy phone: nothing is disabled without proof", async () => {
    const { apns, phones } = await many(32);
    for (const p of phones.slice(0, 30)) apns.replies.set(p.token, BAD);
    await run(apns);
    expect(await disabled()).toBe(0);
    expect(await openAlerts()).toContain("push_trial");
    for (let i = 0; i < 5; i++) await run(apns);
    expect(await count(`SELECT COUNT(*) FROM deliveries WHERE state = 'apns_accepted'`)).toBe(2);
    expect(await openAlerts()).not.toContain("push_trial");
  });

  it("dead tokens can't keep sending stopped after a fault that is repaired", async () => {
    const { apns, phones } = await many(13);
    for (const p of phones.slice(0, 12)) apns.replies.set(p.token, BAD);
    await db().prepare(`UPDATE deliveries SET premiere = 1 WHERE installation_id IN ('${phones[0]!.id}', '${phones[1]!.id}')`).run();
    await db().prepare(`UPDATE push_state SET fault_code = 'BadTopic', fault_setup = 'old', fault_at = 1, fault_check_at = 1`).run();
    for (let hour = 0; hour < 3; hour++) {
      await run(apns);
      await db().batch([db().prepare(`UPDATE push_state SET fault_check_at = 1 WHERE fault_at IS NOT NULL`),
        db().prepare(`UPDATE apns_tokens SET retry_at = retry_at - ${HOUR}`)]);
    }
    expect(apns.sent.some((s) => s.token === phones[12]!.token)).toBe(true);
    expect(await db().prepare(`SELECT fault_code FROM push_state`).first()).toEqual({ fault_code: null });
  });

  it("the stop and a 410 while stopped survive a restore (P4-98)", async () => {
    const { apns } = await many(1);
    const before = await takeSnapshot(db());
    await db().prepare(`UPDATE push_state SET recent = '${"1".repeat(19)}'`).run();
    apns.reply = BAD;
    await run(apns);
    expect(await config("token_disabling_enabled")).toBe("0");
    await restoreSnapshot(db(), before);
    expect(await config("token_disabling_enabled")).toBe("1");
    const replay = async () => {
      await journal().prepare(`UPDATE flags SET maintenance_mode = 1, runbook_step = 3, runbook_restore_id = 'r', replay_restore_id = 'r', replay_state = 'requested', replay_progress_seq = 0, replay_lease_owner = NULL, replay_lease_until = NULL`).run();
      expect(await runReplayJob(apiEnv())).toBe("done");
    };
    await replay();
    expect(await config("token_disabling_enabled")).toBe("0");
    // An "on" nobody can confirm isn't applied.
    await journal().prepare(`UPDATE journal SET payload_json = '{"key":"token_disabling_enabled","value":"1","previous":"0"}', outcome = 'uncertain'`).run();
    await db().batch([db().prepare(`DELETE FROM security_ops`), db().prepare(`DELETE FROM security_effects`)]);
    await replay();
    expect(await config("token_disabling_enabled")).toBe("0");
    await setFlag("token_disabling_enabled", "0");
    await journal().prepare(`UPDATE flags SET maintenance_mode = 0, runbook_step = 0`).run();
    apns.reply = gone(Date.now() + DAY);
    await due();
    await run(apns);
    expect(await states()).toEqual(["apns_rejected:Unregistered"]);
    expect(await disabled()).toBe(0);
  });
});

describe("our own faults (P4-30)", () => {
  it.each([[403, "InvalidProviderToken"], [403, "BadCertificateEnvironment"], [400, "BadTopic"], [400, "TopicDisallowed"]])(
    "%d %s stops all sending, loses nothing and ends with the fix", async (status, reason) => {
      const { apns } = await many(8);
      apns.reply = { status, reason };
      apns.probe = { status, reason };
      await run(apns);
      expect(apns.sent).toHaveLength(6);
      expect(new Set(await states())).toEqual(new Set([`pending:${reason}`, "pending"]));
      expect(await openAlerts()).toContain("push_configuration");
      expect(await run(apns)).toMatchObject({ skipped: "fault", requests: 0 });
      await db().prepare(`UPDATE push_state SET fault_check_at = 1`).run();
      expect(await run(apns)).toMatchObject({ skipped: "fault", requests: 1 });
      expect(await disabled()).toBe(0);
      // A new key is tried at once, one alert first.
      apns.reply = { status: 200 };
      apns.probe = BAD;
      expect(await run(apns, { keyId: "KEY0000002" })).toMatchObject({ accepted: 8, requests: 9 });
      expect(await openAlerts()).not.toContain("push_configuration");
      expect(await db().prepare(`SELECT fault_code FROM push_state`).first()).toEqual({ fault_code: null });
      expect(await db().prepare(`SELECT recent FROM push_state`).first()).toEqual({ recent: "1" + "0".repeat(8) });
    });
});

describe("an outage of Apple (P4-31)", () => {
  it.each<Reply>(["down", { status: 500, reason: "InternalServerError" }, { status: 502, id: null, text: "<html>" }])(
    "%o: one group uses a try, the rest waits for a probe", async (reply) => {
      const { apns } = await many(14);
      apns.reply = apns.probe = reply;
      await run(apns);
      expect(apns.sent).toHaveLength(6);
      expect(await run(apns)).toMatchObject({ skipped: "outage", requests: 0 });
      await db().prepare(`UPDATE provider_state SET open_until = 1, opened_at = opened_at - ${3 * HOUR} WHERE provider = 'apns'`).run();
      expect(await run(apns)).toMatchObject({ skipped: "outage", requests: 1 });
      expect(await openAlerts()).toContain("provider_outage:apns");
      apns.reply = { status: 200 };
      apns.probe = BAD;
      await db().prepare(`UPDATE provider_state SET open_until = 1 WHERE provider = 'apns'`).run();
      await later();
      expect(await run(apns)).toMatchObject({ accepted: 14 });
      expect(await openAlerts()).not.toContain("provider_outage:apns");
    });

  it("warns when alerts wait too long", async () => {
    const { apns } = await many(1);
    await db().prepare(`UPDATE deliveries SET due_at = ?`).bind(Date.now() - HOUR).run();
    apns.reply = { status: 500, reason: "InternalServerError" };
    await db().prepare(`UPDATE provider_state SET failures = 3, open_level = 1, open_until = ${Date.now() * 2} WHERE provider = 'apns'`).run();
    await run(apns);
    expect(await openAlerts()).toContain("push_waiting");
  });
});

describe("registration", () => {
  it("the same token registered again is a new registration of the same version; nothing returns after a restore (P4-85)", async () => {
    const c = new Client();
    const phone = await c.register();
    const put = (authorizationStatus: string) => c.call("PUT", "/v1/apns-token", { device: phone, body: { token: "ab".repeat(32), authorizationStatus } });
    const row = () => db().prepare(`SELECT token_version AS v, registration_id AS r FROM apns_tokens`).first<{ v: string; r: string }>();
    await put("authorized");
    const first = (await row())!;
    const point = await takeSnapshot(db());
    await put("authorized");
    const second = (await row())!;
    expect(second.v).toBe(first.v);
    expect(second.r).not.toBe(first.r);
    await put("denied");
    expect(await row()).toBeNull();
    await restoreSnapshot(db(), point);
    await journal().prepare(`UPDATE flags SET maintenance_mode = 1, runbook_step = 3, runbook_restore_id = 'r', replay_restore_id = 'r', replay_state = 'requested'`).run();
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect(await row()).toBeNull();
  });

  it("a mark for a failing registration ends with a new one (P4-96); /current needs token, rollout and switch (P4-81)", async () => {
    const { phones: [phone] } = await many(1);
    await db().prepare(`UPDATE apns_tokens SET failing_registration_id = registration_id`).run();
    expect(await serverPush(phone!)).toBe(false);
    await new Client().call("PUT", "/v1/apns-token", { device: phone!, body: { token: phone!.token, authorizationStatus: "authorized" } });
    expect(await serverPush(phone!)).toBe(true);
    await setFlag("push_rollout_percent", "0");
    expect(await serverPush(phone!)).toBe(false);
    await pushOn();
    await setFlag("push_enabled", "0");
    expect(await serverPush(phone!)).toBe(false);
    await pushOn();
    await db().prepare(`DELETE FROM apns_tokens`).run();
    expect(await serverPush(phone!)).toBe(false);
  });

  it("rows an older build wrote during the deployment are completed", async () => {
    const { phones: [phone] } = await many(1);
    await db().prepare(`UPDATE watchlist_associations SET tracking_id = NULL, monitoring_id = NULL`).run();
    const row = () => db().prepare(`SELECT tracking_id AS t, monitoring_id AS m, monitored_since AS s FROM watchlist_associations`).first<{ t: string; m: string; s: number }>();
    const env = apiEnv();
    await projectInstallation(env, phone!.id);
    const healed = (await row())!;
    expect([healed.t, healed.m]).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect(healed.s).toBe(1);
    await projectInstallation(env, phone!.id);
    expect(await row()).toEqual(healed);
  });

  it("a show saved again is tracked anew, a paused one is not", async () => {
    const c = new Client();
    const phone = await c.register();
    const put = (revision: number, ids: number[], options = {}) => c.call("PUT", "/v1/watchlist", { device: phone, body: watchlist(revision, ids, options) });
    const id = async () => (await db().prepare(`SELECT tracking_id AS t FROM watchlist_associations WHERE show_id = 1`).first<{ t: string }>())?.t;
    await put(1, [1, 2]);
    const first = await id();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    await put(2, [1, 2], { state: "paused" });
    expect(await id()).toBe(first);
    await put(3, [2]);
    await put(4, [1, 2]);
    expect(await id()).not.toBe(first);
  });
});

it("retention removes only finished old alerts, and keeps their count (P4-67)", async () => {
  await many(5);
  await setShow(1, [[1, "2020-01-01"], [2, null]]);
  const old = Date.now() - 91 * DAY;
  const ids = (await db().prepare(`SELECT id FROM deliveries`).all<{ id: string }>()).results.map((r) => r.id);
  const set = (i: number, state: string, at: number) => db().prepare(`UPDATE deliveries SET state = ?, updated_at = ?, created_at = ? WHERE id = ?`).bind(state, at, at, ids[i]);
  await db().batch([set(0, "apns_accepted", old), set(1, "suppressed", old), set(2, "pending", old), set(3, "apns_accepted", Date.now() - 89 * DAY),
    db().prepare(`INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain) SELECT installation_id, 1, 1, 1, '2020-01-01', 1 FROM deliveries LIMIT 1`),
    db().prepare(`INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain) SELECT installation_id, 1, 2, 1, NULL, 1 FROM deliveries LIMIT 1`)]);
  await purge(db(), await openContext(db()));
  expect((await db().prepare(`SELECT id FROM deliveries`).all<{ id: string }>()).results.map((r) => r.id).sort()).toEqual(ids.slice(2).sort());
  expect(await count(`SELECT SUM(count) FROM delivery_summaries`)).toBe(2);
  expect(await count(`SELECT COUNT(*) FROM season_push_history`)).toBe(1);
});

it("the runbook's push step and the report's SQL work on real tables (P4-86)", async () => {
  const { apns } = await many(2);
  await run(apns);
  await runSqlFile(db(), "push-report.sql");
  await runSqlFile(db(), "step7-push.sql");
  expect(Number(await config("push_restored_at"))).toBeGreaterThan(Date.now() - MINUTE);
  await event(1, "season_announced");
  await fanOut();
  await run(apns);
  expect(apns.sent).toHaveLength(2);
  expect((await states()).slice(2)).toEqual(["suppressed:before_restore", "suppressed:before_restore"]);
});

it("the owner's switches refuse values that make no sense", async () => {
  for (const [key, value] of [["push_rollout_percent", "101"], ["push_daily_limit", "many"], ["push_enabled", "2"], ["token_disabling_enabled", "on"], ["dispatch_enabled", "true"]] as const) {
    expect(await owner("config_set", `config:${key}`, { value })).toMatch(/bad_value|bad_config/);
  }
  for (const [key, value] of [["push_rollout_percent", "10"], ["push_daily_limit", "30"], ["push_enabled", "1"], ["token_disabling_enabled", "0"]] as const) {
    expect(await owner("config_set", `config:${key}`, { value })).toBe("done");
    expect(await config(key)).toBe(value);
  }
  expect(await owner("config_set", "config:push_restored_at", { value: "0" })).toMatch(/bad_config/);
});
