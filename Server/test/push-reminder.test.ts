// The seven-day reminder and the readiness push (#27 §4, §6), with a simulated
// Apple service.

import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { createReminders } from "../src/push/reminder";
import { purge } from "../src/retention";
import { count, db, setFlag, setMaintenance, useFreshDatabases } from "./helpers";
import {
  DAY, dateIn, event, fanOut, FakeApns, follower, HOUR, later, MINUTE, openAlerts, pushOn, run, setShow, states, type Reply,
} from "./push-world";

useFreshDatabases();

const sql = (text: string, ...params: unknown[]) => db().prepare(text).bind(...params).run();
const row = <T = Record<string, number | string | null>>(text: string) => db().prepare(text).first<T>();
/** 17:00 UTC, seven days before. */
const dueFor = (date: string) => Date.parse(`${date}T17:00:00Z`) - 7 * DAY;
const reminderAt = async () => (await row<{ v: number | null }>(`SELECT reminder_at AS v FROM season_push_history`))?.v;
const fresh = () => sql(`UPDATE provider_snapshots SET last_validated_at = ?`, Date.now());

/** TVMaze has a new date: the stored show, and the event the classifier writes. */
async function dated(date: string | null, kind = "season_date_changed", payload: Record<string, unknown> = {}) {
  await setShow(1, [[1, "2020-01-01"], [2, date]]);
  await fresh();
  await event(1, kind, { premiereDate: date, ...payload });
  await fanOut();
}
/** Someone who was told a premiere date `ago` days ago. */
async function told(date: string, ago = 30, apns = new FakeApns()) {
  await pushOn();
  const phone = await follower([1]);
  await dated(date, "season_scheduled");
  await run(apns);
  await passed(ago);
  return { phone, apns };
}
/** As if the date alerts and switches had been `days` earlier. */
async function passed(days: number) {
  await sql(`UPDATE season_push_history SET date_alert_at = date_alert_at - ?`, days * DAY);
  await sql(`UPDATE config SET value = CAST(CAST(value AS INTEGER) - ? AS TEXT) WHERE key = 'push_enabled_since' AND value <> '0'`, days * DAY);
}
/** A date whose reminder became due up to a day ago. */
const DUE = () => dateIn(dueFor(dateIn(7 * DAY)) <= Date.now() ? 7 * DAY : 6 * DAY);
/** A reminder is waiting to be made. */
async function due(apns = new FakeApns()) {
  const date = DUE();
  const made = await told(date, 30, apns);
  await sql(`UPDATE season_push_history SET reminder_at = ?`, dueFor(date));
  return { ...made, date };
}
const reminders = (apns: FakeApns) => apns.texts.filter((t) => t.startsWith("Reminder:"));

describe("when it is due (P4-41, P4-42, P4-44, P4-48)", () => {
  it.each([[60, true], [30, true], [27, false]])("announced %i days ahead: %s", async (days, expected) => {
    const date = dateIn(days * DAY);
    await told(date, 0);
    expect(await reminderAt()).toBe(expected ? dueFor(date) : null);
  });

  it("follows the stored date, whoever is alerted", async () => {
    await told(dateIn(60 * DAY), 0);
    const next = dateIn(90 * DAY);
    await dated(next, "season_date_changed", { alert: false });
    expect(await reminderAt()).toBe(dueFor(next));
    // An older event that is handled late changes nothing.
    await event(1, "season_date_changed", { premiereDate: dateIn(70 * DAY), alert: false });
    await fanOut();
    expect(await reminderAt()).toBe(dueFor(next));
    await dated(null, "season_date_withdrawn", { alert: false });
    expect(await reminderAt()).toBeNull();
  });

  it("a date in the first episode only counts too", async () => {
    await told(dateIn(60 * DAY), 0);
    const date = dateIn(50 * DAY);
    await setShow(1, [[2, null]], { firstEpisodes: { 2: { date, at: Date.parse(`${date}T20:00:00Z`) } } });
    await event(1, "season_date_changed", { premiereDate: date, alert: false });
    await fanOut();
    expect(await reminderAt()).toBe(dueFor(date));
  });

  it("a newer date alert starts the 21 days again", async () => {
    const { apns } = await told(dateIn(20 * DAY), 30);
    await dated(dateIn(22 * DAY));
    await run(apns);
    expect(apns.sent).toHaveLength(2);
    expect(await reminderAt()).toBeNull();
  });

  it("nobody who was never told a date gets one", async () => {
    const apns = new FakeApns();
    apns.reply = { status: 400, reason: "PayloadEmpty" };
    await told(dateIn(60 * DAY), 0, apns);
    expect(await count(`SELECT COUNT(*) FROM season_push_history`)).toBe(0);
  });
});

describe("sending it", () => {
  it("once, with the date and broadcaster (P4-46)", async () => {
    const { apns, date } = await due();
    await sql(`DELETE FROM deliveries`);
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
    const month = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric" }).format(Date.parse(date));
    expect(reminders(apns)).toEqual([`Reminder: Season 2 premieres ${month} on HBO.`]);
    const sent = apns.sent.at(-1)!;
    expect(sent.headers.get("apns-collapse-id")).toBe("tv.1.S2");
    expect(sent.body).toMatchObject({ showID: 1 });
    expect(sent.body.event).toBeUndefined();
    expect(Number(sent.headers.get("apns-expiration")) * 1000).toBe(Date.parse(date));
    expect(await row(`SELECT reminder_at, reminding, reminded_by = (SELECT id FROM deliveries) AS own FROM season_push_history`)).toEqual({ reminder_at: null, reminding: null, own: 1 });
    expect(await run(apns)).toMatchObject({ reminders: 0, requests: 0 });
  });

  it("a year's delay afterwards brings a date alert, but no second reminder (P4-43)", async () => {
    const { apns } = await due();
    await run(apns);
    await dated(dateIn(370 * DAY));
    await run(apns);
    expect(apns.sent).toHaveLength(3);
    expect(await reminderAt()).toBeNull();
  });

  it("not before its time", async () => {
    const { apns } = await told(dateIn(40 * DAY), 30);
    expect(await run(apns)).toMatchObject({ reminders: 0, requests: 0 });
  });

  it("waits for fresh data, and gives up after three days (P4-45)", async () => {
    const { apns, date } = await due();
    await sql(`UPDATE provider_snapshots SET last_validated_at = ?`, Date.now() - 49 * HOUR);
    expect(await run(apns)).toMatchObject({ reminders: 0 });
    expect(await reminderAt()).toBe(dueFor(date));
    await fresh();
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
  });

  it("is given up when the premiere is less than four days away (P4-45)", async () => {
    const date = dateIn(3 * DAY);
    const { apns } = await told(date, 30);
    await sql(`UPDATE season_push_history SET reminder_at = ?`, dueFor(date));
    expect(await run(apns)).toMatchObject({ reminders: 0 });
    expect(await reminderAt()).toBeNull();
  });

  it("a date that moved without an alert moves it instead", async () => {
    const { apns } = await due();
    const date = dateIn(40 * DAY);
    await setShow(1, [[2, date]]);
    await fresh();
    expect(await run(apns)).toMatchObject({ reminders: 0, requests: 0 });
    expect(await reminderAt()).toBe(dueFor(date));
  });

  it("not if its time was before a restore, or before push was switched on", async () => {
    for (const key of ["push_restored_at", "push_enabled_since"]) {
      const { apns } = await due();
      await setFlag(key, String(Date.now()));
      expect(await run(apns)).toMatchObject({ reminders: 0 });
      expect(await reminderAt()).toBeNull();
      await setFlag(key, "0");
      await db().batch(["deliveries", "season_push_history", "apns_tokens", "watchlist_associations"].map((t) => db().prepare(`DELETE FROM ${t}`)));
    }
  });

  it("a removed show forgets it, also when it is saved again (P4-47)", async () => {
    const { apns, phone, date } = await due();
    await sql(`DELETE FROM watchlist_associations`);
    expect(await count(`SELECT COUNT(*) FROM season_push_history`)).toBe(0);
    // Saved again, told again, and reminded again in its own right.
    await sql(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, eligible, tracking_id, monitoring_id, monitored_since)
      VALUES (?, 1, 'active', 1, 0, 0, 1, 1, 'again', 'again', 1)`, phone.id);
    expect(await run(apns)).toMatchObject({ reminders: 0 });
    await sql(`INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain, date_alert_at, reminder_at) VALUES (?, 1, 2, 1, ?, 1, ?, ?)`,
      phone.id, date, Date.now() - 30 * DAY, dueFor(date));
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
  });

  it("all of a popular show's followers, in pages", async () => {
    const { date } = await due();
    await db().batch([
      db().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        INSERT INTO installations (id, status, environment, created_at, last_contact_at) SELECT 'i' || i, 'active', 'dev', 0, 0 FROM n`),
      db().prepare(`INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, tracking_id) SELECT id, 1, 'active', 1, 0, 0, 't' || id FROM installations WHERE id LIKE 'i%'`),
      db().prepare(`INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain, date_alert_at, reminder_at)
        SELECT id, 1, 2, 1, ?1, 1, ?2, ?3 FROM installations WHERE id LIKE 'i%'`).bind(date, Date.now() - 30 * DAY, dueFor(date)),
    ]);
    expect(await createReminders(db(), await openContext(db()))).toBe(1201);
    expect(await createReminders(db(), await openContext(db()))).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM season_push_history WHERE reminding IS NOT NULL`)).toBe(1201);
  });
});

/** A reminder whose first request fails in some way. */
async function tried(reply: Reply) {
  const world = await due();
  world.apns.reply = [reply, { status: 200 }];
  await run(world.apns);
  return world;
}

describe("a change while it waits (P4-72, P4-89, P4-95, P4-99)", () => {
  const busy: Reply = { status: 503, reason: "ServiceUnavailable" };

  it("the date moves: another one at the right time", async () => {
    const { apns } = await tried(busy);
    const date = dateIn(40 * DAY);
    await dated(date, "season_date_changed", { alert: false });
    await later();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1); // the refused one
    expect((await states()).at(-1)).toBe("suppressed:superseded");
    expect(await row(`SELECT reminder_round, reminder_at, reminding FROM season_push_history`)).toEqual({ reminder_round: 1, reminder_at: dueFor(date), reminding: null });
  });

  it("the date moves and returns: the reminder is made again", async () => {
    const { apns, date } = await tried(busy);
    await dated(dateIn(40 * DAY), "season_date_changed", { alert: false });
    await later();
    await run(apns);
    await dated(date, "season_date_changed", { alert: false });
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
  });

  it("the date is withdrawn: none", async () => {
    const { apns } = await tried(busy);
    await dated(null, "season_date_withdrawn", { alert: false });
    await later();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    await sql(`UPDATE season_push_history SET reminder_at = reminder_at - ?`, 3 * DAY);
    await run(apns);
    expect(await reminderAt()).toBeNull();
  });

  it("no answer, then accepted: two submissions, one reminder", async () => {
    const { apns } = await tried("timeout");
    await later();
    await run(apns);
    await later();
    await run(apns);
    expect(reminders(apns)).toHaveLength(2);
    expect((await states()).at(-1)).toBe("apns_accepted");
  });

  it("no answer, then the date moves: it may have arrived, so that was it", async () => {
    const { apns } = await tried("timeout");
    await dated(dateIn(40 * DAY), "season_date_changed", { alert: false });
    await later();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    expect((await states()).at(-1)).toMatch(/^apns_ambiguous/);
    expect(await reminderAt()).toBeNull();
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["switched off", () => setFlag("reminder_enabled", "0"), "suppressed:reminders_off"],
    ["a newer date alert", () => sql(`UPDATE season_push_history SET date_alert_at = ?`, Date.now() - DAY), "suppressed:already_told"],
    ["paused", () => sql(`UPDATE watchlist_associations SET state = 'paused', effective_monitoring = 0, monitored_since = NULL`), "suppressed:paused"],
    ["expired", () => sql(`UPDATE deliveries SET expires_at = 1 WHERE kind = 'season_reminder'`), "expired:ServiceUnavailable"],
  ])("%s: not sent, and no second attempt", async (_, change, expected) => {
    const { apns } = await tried(busy);
    await change();
    await later();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    expect((await states()).at(-1)).toBe(expected);
    expect(await row(`SELECT reminder_at, reminding FROM season_push_history`)).toEqual({ reminder_at: null, reminding: null });
  });

  it("no token on the day, then the date moves a month: a new one", async () => {
    const { apns, phone } = await due();
    await sql(`UPDATE apns_tokens SET authorization_status = 'denied'`);
    await run(apns);
    expect((await states()).at(-1)).toBe("suppressed:no_token");
    await run(apns);
    expect(await reminderAt()).toBeNull();
    await sql(`UPDATE apns_tokens SET authorization_status = 'authorized' WHERE installation_id = ?`, phone.id);
    const date = dateIn(37 * DAY);
    await dated(date, "season_date_changed", { alert: false });
    expect(await reminderAt()).toBe(dueFor(date));
  });

  it("the switch, or a date alert, between the decision and the claim", async () => {
    for (const change of [`UPDATE config SET value = '0' WHERE key = 'reminder_enabled'`, `UPDATE season_push_history SET date_alert_at = date_alert_at + 1000`]) {
      const { apns } = await due();
      const real = db();
      let armed = true;
      const late = new Proxy(real, { get(target, name) {
        if (name === "batch") return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          // The facts are the only batch of this many reads.
          if (armed && statements.length === 17 && reminders(apns).length === 0) { armed = false; await target.prepare(change).run(); }
          return results;
        };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      await run(apns, {}, { db: late });
      expect(armed).toBe(false);
      expect(reminders(apns)).toHaveLength(change.includes("config") ? 0 : 1); // decided again from fresh data
      await db().batch(["delivery_attempts", "deliveries", "season_push_history", "apns_tokens", "watchlist_associations"].map((t) => db().prepare(`DELETE FROM ${t}`)));
      await setFlag("reminder_enabled", "1");
    }
  });
});

describe("TVMaze drops the date for an hour, so there is no event", () => {
  it("when it is due", async () => {
    const { apns, date } = await due();
    await setShow(1, [[2, null]]);
    expect(await run(apns)).toMatchObject({ reminders: 0 });
    await setShow(1, [[2, date]]);
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
  });
  it("while it waits for another try", async () => {
    const { apns, date } = await tried({ status: 503, reason: "ServiceUnavailable" });
    await setShow(1, [[2, null]]);
    await later();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    await setShow(1, [[2, date]]);
    expect(await run(apns)).toMatchObject({ reminders: 1, accepted: 1 });
  });
});

describe("a premiere that moves close", () => {
  async function moved(reply: Reply) {
    const { apns } = await told(dateIn(40 * DAY), 30);
    apns.reply = [reply, { status: 200 }];
    await dated(DUE());
    await run(apns);
    await run(apns);
    return apns;
  }
  it("brings its date alert only", async () => {
    const apns = await moved({ status: 200 });
    expect(apns.texts.map((t) => t.split(":")[0])).toEqual([expect.stringContaining("Season 2 premieres"), "New date"]);
  });
  it("no reminder while that alert waits, but one if it is finally refused (P4-44)", async () => {
    const apns = await moved({ status: 503, reason: "ServiceUnavailable" });
    expect(reminders(apns)).toHaveLength(0);
    await sql(`UPDATE deliveries SET state = 'apns_rejected' WHERE state = 'pending'`);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
  });
  it("no reminder before the new date's alerts are created", async () => {
    const { apns } = await due();
    const date = dateIn(5 * DAY);
    await setShow(1, [[2, date]]);
    await fresh();
    await event(1, "season_date_changed", { premiereDate: date });
    await run(apns);
    expect(reminders(apns)).toHaveLength(0);
    await fanOut();
    await run(apns);
    await run(apns);
    expect(reminders(apns)).toHaveLength(0);
    expect(apns.texts.at(-1)).toMatch(/^New date/);
  });
  it.each(["decision", "claim"])("nor one that was waiting when the date moved there and back (%s)", async (when) => {
    const { apns, date } = await tried({ status: 503, reason: "ServiceUnavailable" });
    const moves = async () => {
      await event(1, "season_date_changed", { premiereDate: dateIn(40 * DAY) });
      await event(1, "season_date_changed", { premiereDate: date });
    };
    await later();
    let database = db();
    if (when === "decision") await moves();
    else {
      let armed = true;
      database = new Proxy(db(), { get(target, name) {
        if (name === "batch") return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          if (armed && statements.length === 17) { armed = false; await moves(); }
          return results;
        };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    }
    await run(apns, {}, { db: database });
    expect(reminders(apns)).toHaveLength(1); // the refused one
    await sql(`UPDATE outbox SET state = 'done'`);
    await later();
    await run(apns);
    expect(reminders(apns)).toHaveLength(2);
  });
  it("a date alert that comes up while the reminder waits goes first", async () => {
    const { apns, phone } = await tried({ status: 503, reason: "ServiceUnavailable" });
    await sql(`INSERT INTO deliveries (id, installation_id, alert_key, event_seq, show_id, season, kind, tracking_id, state, due_at, expires_at, created_at, updated_at)
      SELECT 'x', ?1, 'e:x', 1, 1, 2, 'season_date_changed', 't', 'pending', ?2, ?2, 0, 0`, phone.id, Date.now() + DAY);
    await sql(`UPDATE deliveries SET due_at = 0 WHERE kind = 'season_reminder'`);
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    expect((await row<{ due: number }>(`SELECT due_at AS due FROM deliveries WHERE kind = 'season_reminder'`))!.due).toBeGreaterThan(Date.now());
  });
});

it("a round whose delivery is gone starts again", async () => {
  await due();
  const date = dateIn(40 * DAY);
  await sql(`UPDATE season_push_history SET reminder_at = NULL, reminding = 'gone'`);
  await setShow(1, [[2, date]]);
  await createReminders(db(), await openContext(db()));
  expect(await reminderAt()).toBe(dueFor(date));
});

it("one whose request was under way while push went off and on isn't tried again", async () => {
  const { apns } = await due();
  apns.reply = [{ status: 503, reason: "ServiceUnavailable" }, { status: 200 }];
  apns.during = async () => { await setFlag("push_enabled_since", String(Date.now() + 1)); };
  await run(apns);
  apns.during = undefined;
  await later();
  await run(apns);
  expect(reminders(apns)).toHaveLength(1);
  expect((await states()).at(-1)).toBe("suppressed:push_off");
});

it.each([["postponed", dateIn(300 * DAY)], ["without a date", null]])("a reminded season that is %s without an alert is remembered, so there is no second reminder", async (_, date) => {
  const { apns } = await due();
  await run(apns);
  expect(reminders(apns)).toHaveLength(1);
  await setShow(1, [[2, date]]);
  await sql(`UPDATE season_push_history SET last_date = '2020-01-01'`);
  await purge(db(), await openContext(db()));
  const next = dateIn(90 * DAY);
  await dated(next);
  await run(apns);
  expect(await row(`SELECT last_date, reminder_at, reminded_at IS NOT NULL AS reminded FROM season_push_history`)).toEqual({ last_date: next, reminder_at: null, reminded: 1 });
  // Once it has premiered and 60 days have gone by, it is forgotten.
  await setShow(1, [[2, "2020-02-02"]]);
  await sql(`UPDATE season_push_history SET last_date = '2020-02-02'`);
  await purge(db(), await openContext(db()));
  expect(await count(`SELECT COUNT(*) FROM season_push_history`)).toBe(0);
});

it("forty blocked seasons don't keep the next one waiting", async () => {
  const { apns, phone, date } = await due();
  await sql(`DELETE FROM season_push_history`);
  const seasons = Array.from({ length: 41 }, (_, i) => i + 1);
  await setShow(1, seasons.map((n) => [n, date]));
  await fresh();
  await db().batch(seasons.flatMap((n) => [
    db().prepare(`INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain, date_alert_at, reminder_at) VALUES (?, 1, ?, 1, ?, 1, ?, ?)`)
      .bind(phone.id, n, date, Date.now() - 30 * DAY, dueFor(date)),
    ...(n === 41 ? [] : [db().prepare(`INSERT INTO deliveries (id, installation_id, alert_key, event_seq, show_id, season, kind, tracking_id, state, due_at, expires_at, created_at, updated_at)
      VALUES (?1, ?2, ?1, 1, 1, ?3, 'season_date_changed', 't', 'pending', ?4, ?4, 0, 0)`).bind(`x${n}`, phone.id, n, Date.now() + DAY)]),
  ]));
  expect(await run(apns)).toMatchObject({ reminders: 1 });
  expect(reminders(apns)).toEqual([expect.stringContaining("Season 41")]);
});

describe("fresh data right before sending", () => {
  const busy: Reply = { status: 503, reason: "ServiceUnavailable" };
  it("waits for it, then goes out", async () => {
    const { apns } = await tried(busy);
    await sql(`UPDATE provider_snapshots SET last_validated_at = ?`, Date.now() - 49 * HOUR);
    await later();
    await run(apns);
    expect(reminders(apns)).toHaveLength(1);
    expect((await states()).at(-1)).toMatch(/^pending/);
    await fresh();
    await later();
    await run(apns);
    expect((await states()).at(-1)).toBe("apns_accepted");
  });
  it("is given up after three days", async () => {
    const { apns } = await tried(busy);
    await sql(`UPDATE provider_snapshots SET last_validated_at = ?`, Date.now() - 49 * HOUR);
    await sql(`UPDATE deliveries SET created_at = ? WHERE kind = 'season_reminder'`, Date.now() - 3 * DAY - MINUTE);
    await later();
    await run(apns);
    expect(await row(`SELECT state, reason FROM deliveries WHERE kind = 'season_reminder'`)).toEqual({ state: "suppressed", reason: "stale" });
  });
});

it("ends at the premiere itself if that is before midnight UTC", async () => {
  const { apns, date } = await due();
  const at = Date.parse(`${date}T00:00:00Z`) - 5 * HOUR; // 8 AM in New Zealand
  await setShow(1, [[2, date, at]]);
  await run(apns);
  expect(Number(apns.sent.at(-1)!.headers.get("apns-expiration")) * 1000).toBe(at);
});

it("a failure to make reminders doesn't hold up other alerts", async () => {
  const { apns, date } = await due();
  await event(1, "season_announced", { season: 3 });
  await setShow(1, [[2, date], [3, null]]);
  await fanOut();
  const broken = new Proxy(db(), { get(target, name) {
    if (name === "prepare") return (text: string) => target.prepare(text.includes("INSERT INTO deliveries") ? "INSERT INTO nowhere VALUES (1)" : text);
    const value = Reflect.get(target, name);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  expect(await run(apns, {}, { db: broken })).toMatchObject({ accepted: 1 });
  expect(await openAlerts()).toContain("push_defect:reminders");
});

// ------------------------------------------------------------ readiness (§6)
describe("the readiness push (P4-49, P4-50, P4-82)", () => {
  const mark = (at = Date.now() - 1) => sql(`UPDATE installations SET readiness_push_due_at = ?`, at);
  const marks = () => row(`SELECT readiness_push_due_at AS due, readiness_pushed_at AS pushed, readiness_tries AS tries FROM installations`);
  async function phone(status?: string) {
    await pushOn();
    const world = { phone: await follower([1], { status }), apns: new FakeApns() };
    await mark();
    return world;
  }

  it("wakes the app silently, without Apple keeping it", async () => {
    const { apns, phone: p } = await phone();
    expect(await run(apns)).toMatchObject({ background: 1, requests: 1, accepted: 0 });
    const [sent] = apns.all;
    expect(sent!.token).toBe(p.token);
    expect(["apns-push-type", "apns-priority", "apns-expiration", "apns-collapse-id"].map((h) => sent!.headers.get(h))).toEqual(["background", "5", "0", null]);
    expect(sent!.body).toEqual({ aps: { "content-available": 1 }, readiness: true });
    expect(await marks()).toMatchObject({ due: null, tries: 1 });
  });

  it("once in six hours, and a mark set meanwhile stays", async () => {
    const { apns } = await phone();
    apns.during = () => mark().then(() => {});
    await run(apns);
    apns.during = undefined;
    await run(apns);
    expect(apns.all).toHaveLength(1);
    await sql(`UPDATE installations SET readiness_pushed_at = readiness_pushed_at - ?`, 6 * HOUR);
    await run(apns);
    await run(apns);
    expect(apns.all).toHaveLength(2);
  });

  it.each([1, 2, 3])("a mark set while try %i is refused stays, with all its tries", async (tries) => {
    const { apns } = await phone();
    await setFlag("push_enabled", "0");
    apns.reply = { status: 503, reason: "ServiceUnavailable" };
    const again = async () => {
      await sql(`UPDATE installations SET readiness_retry_at = 0`);
      await sql(`UPDATE provider_state SET failures = 0, open_level = 0, open_until = NULL WHERE provider = 'apns'`);
      await run(apns);
    };
    for (let i = 1; i < tries; i++) await again();
    const newer = Date.now();
    apns.during = () => mark(newer).then(() => {});
    await again();
    apns.during = undefined;
    expect(await marks()).toMatchObject({ due: newer, pushed: null });
    await run(apns); // not at once
    expect(apns.sent).toHaveLength(tries);
    for (let i = 0; i < 5; i++) await again();
    expect(apns.sent).toHaveLength(tries + 3);
    expect((await marks())!.due).toBeNull();
  });

  it("with push switched off, and after the provisional time", async () => {
    const { apns } = await phone("provisional");
    await sql(`UPDATE installations SET provisional_expires_at = 1`);
    await setFlag("push_enabled", "0");
    expect(await run(apns)).toMatchObject({ skipped: "push_off", background: 1 });
  });

  it("after the alerts, and not to those who can't or shouldn't get it", async () => {
    const { apns } = await phone();
    await event(1, "season_announced");
    await setShow(1, [[2, null]]);
    await fanOut();
    await run(apns);
    expect(apns.all.map((s) => s.headers.get("apns-push-type"))).toEqual(["alert", "background"]);
    for (const change of [`UPDATE installations SET status = 'suspended'`, `UPDATE apns_tokens SET disabled_version = token_version`, `UPDATE config SET value = '0' WHERE key = 'dispatch_enabled'`]) {
      await sql(`UPDATE installations SET status = 'active', readiness_pushed_at = NULL`);
      await mark();
      await sql(change);
      await run(apns);
      await sql(`UPDATE apns_tokens SET disabled_version = NULL`);
    }
    expect(apns.all).toHaveLength(2);
  });

  it("a refusal is tried again twice, no answer isn't", async () => {
    const { apns } = await phone();
    apns.reply = { status: 503, reason: "ServiceUnavailable" };
    for (let i = 0; i < 5; i++) {
      await run(apns);
      await run(apns);
      await sql(`UPDATE installations SET readiness_retry_at = 0`);
      await sql(`UPDATE provider_state SET failures = 0, open_until = NULL WHERE provider = 'apns'`);
    }
    expect(apns.sent.filter((s) => s.headers.get("apns-push-type") === "background")).toHaveLength(3);
    expect(await marks()).toMatchObject({ due: null });

    await sql(`UPDATE installations SET readiness_pushed_at = NULL`);
    await mark();
    apns.all = [];
    apns.reply = "timeout";
    await run(apns);
    await run(apns);
    expect(apns.sent.filter((s) => s.headers.get("apns-push-type") === "background")).toHaveLength(1);
  });

  it("an expired provider token or a wrong key costs no try", async () => {
    const { apns } = await phone();
    apns.reply = { status: 403, reason: "InvalidProviderToken" };
    await setFlag("push_enabled", "0");
    await run(apns);
    expect(await marks()).toMatchObject({ pushed: null, tries: 0 });
    expect(await openAlerts()).toContain("push_configuration");
    await run(apns);
    expect(apns.all).toHaveLength(1); // not before the next look
    await sql(`UPDATE push_state SET fault_check_at = 0`);
    apns.reply = { status: 200 };
    expect(await run(apns)).toMatchObject({ background: 1 });
    expect(await openAlerts()).not.toContain("push_configuration");
  });

  it("isn't what finds out whether an outage is over", async () => {
    for (const push of ["1", "0"]) {
      const { apns } = await phone();
      await setFlag("push_enabled", push);
      apns.probe = apns.reply = "timeout";
      await sql(`UPDATE provider_state SET failures = 3, open_level = 1, open_until = 1 WHERE provider = 'apns'`);
      expect(await run(apns)).toMatchObject({ requests: 1, background: 0 });
      expect((await marks())!.due).not.toBeNull();
      await sql(`UPDATE provider_state SET open_until = 1 WHERE provider = 'apns'`);
      apns.probe = { status: 400, reason: "BadDeviceToken" };
      apns.reply = { status: 200 };
      expect(await run(apns)).toMatchObject({ background: 1 });
      await sql(`DELETE FROM apns_tokens`);
    }
  });

  it("a wrong host doesn't use up everyone's", async () => {
    const { apns } = await phone();
    for (let i = 0; i < 5; i++) await follower([1]);
    await mark();
    await sql(`UPDATE apns_tokens SET failing_registration_id = registration_id, failing_setup = 'KEY0000001|api.sandbox.push.apple.com|com.example.app', retry_at = 1`);
    apns.reply = { status: 400, reason: "BadDeviceToken" };
    expect(await run(apns)).toMatchObject({ requests: 1 });
    expect(await count(`SELECT COUNT(*) FROM installations WHERE readiness_push_due_at IS NOT NULL`)).toBe(6);
    apns.reply = { status: 200 };
    expect(await run(apns)).toMatchObject({ background: 5 }); // the first one waits 15 minutes
  });

  it("nor before any alert has shown that the host is wrong", async () => {
    const { apns } = await phone();
    for (let i = 0; i < 11; i++) await follower([1]);
    await mark();
    await setFlag("push_enabled", "0");
    apns.reply = { status: 400, reason: "BadDeviceToken" };
    expect(await run(apns)).toMatchObject({ requests: 6 });
    expect(await count(`SELECT COUNT(*) FROM installations WHERE readiness_push_due_at IS NOT NULL`)).toBe(12);
  });

  it("nothing during maintenance, and an old mark is dropped", async () => {
    const { apns } = await phone();
    await setMaintenance(true);
    await run(apns);
    expect(apns.all).toHaveLength(0);
    expect((await marks())!.due).not.toBeNull();
    await setMaintenance(false);
    await mark(Date.now() - 73 * HOUR);
    await run(apns);
    expect(apns.all).toHaveLength(0);
    expect((await marks())!.due).toBeNull();
  });
});
