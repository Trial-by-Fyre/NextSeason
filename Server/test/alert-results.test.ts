// What the app is told so that it knows when to speak itself (#28 §3.2, §4.4, §8.3):
// P5-19f, P5-22, P5-22a, P5-25e, P5-25i, P5-25m, P5-25n.

import { describe, expect, it } from "vitest";
import { projectInstallation } from "../src/projection";
import { payloadFor } from "../src/push/apns";
import { MAX_NAMED } from "../src/push/rules";
import { RESULTS } from "../src/reconcile";
import { Client, type Device } from "./api";
import { db, setFlag, useFreshDatabases } from "./helpers";
import { dateIn, DAY, event, FakeApns, fanOut, follower, HOUR, later, outcomes, pushOn, run, setOffers, setShow, states } from "./push-world";

useFreshDatabases();

const c = new Client();
const sql = (text: string, ...params: unknown[]) => db().prepare(text).bind(...params).run();
const post = (device: Device, body: object) => c.call("POST", "/v1/reconcile", { device, body: { epoch: 1, country: "US", shows: [], ...body } });
async function results(device: Device, ...seqs: number[]): Promise<string[]> {
  const r = await post(device, { alertResults: seqs });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const list = r.body.alertResults as { seq: number; result: string }[];
  expect(list.map((x) => x.seq)).toEqual(seqs);
  return list.map((x) => x.result);
}
const undated: [number, string | null][] = [[1, "2020-01-01"], [3, null], [4, null]];
/** Seasons 3 and 4 announced together. */
async function pair(since: [number, number] = [HOUR, HOUR]): Promise<[number, number]> {
  const groupKey = "tv:1:announced:1";
  return [
    await event(1, "season_announced", { season: 3, groupKey, newsSince: Date.now() - since[0] }),
    await event(1, "season_announced", { season: 4, groupKey, newsSince: Date.now() - since[1] }),
  ];
}

describe("one event", () => {
  it("P5-22: waits for the fan-out and the sender, then is covered", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const seq = await event(1, "season_announced");
    expect(await results(d, seq)).toEqual(["waiting"]);
    await fanOut();
    expect(await results(d, seq)).toEqual(["waiting"]);
    const apns = new FakeApns();
    await run(apns);
    expect(await results(d, seq)).toEqual(["covered"]);
    // One event needs no list.
    expect(apns.sent[0]!.body.event).toEqual({ epoch: 1, seq });
  });

  it("P5-22: push switched off while it waits: the phone must speak", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const seq = await event(1, "season_announced");
    await fanOut();
    await setFlag("push_enabled", "0");
    const apns = new FakeApns();
    await run(apns);
    expect(await states()).toEqual(["suppressed:push_off"]);
    await pushOn(); // back on before the app opens
    await run(apns);
    expect(apns.sent).toEqual([]);
    expect(await results(d, seq)).toEqual(["not_covered"]);
  });

  it("P5-22a: a dead token, and news found while push was off", async () => {
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const off = await event(1, "season_announced");
    await fanOut();
    await pushOn();
    const dead = await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    apns.reply = { status: 410, reason: "Unregistered", timestamp: Date.now() };
    await run(apns);
    expect(await states()).toEqual(["apns_rejected:Unregistered"]);
    expect(await results(d, off, dead)).toEqual(["not_covered", "not_covered"]);
  });

  it("an unclear answer leaves it waiting, also after the last try", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const seq = await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    apns.reply = "timeout";
    await run(apns);
    expect(await results(d, seq)).toEqual(["waiting"]);
    await later();
    await run(apns);
    expect((await states())[0]).toMatch("apns_ambiguous");
    expect(await results(d, seq)).toEqual(["waiting"]);
  });

  it("refused first, accepted later: covered only then", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const seq = await event(1, "season_announced");
    await fanOut();
    const apns = new FakeApns();
    apns.reply = [{ status: 503, reason: "ServiceUnavailable" }, { status: 200 }];
    await run(apns);
    expect(await results(d, seq)).toEqual(["waiting"]);
    await later();
    await run(apns);
    expect(await results(d, seq)).toEqual(["covered"]);
  });

  it("P5-25e: each reason for no alert", async () => {
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const seq = await event(1, "season_announced");
    await pushOn();
    await fanOut();
    const set = async (state: string, reason: string | null) => {
      await sql(`UPDATE deliveries SET state = ?, reason = ?`, state, reason);
      return (await results(d, seq))[0];
    };
    expect(await set("suppressed", "superseded")).toBe("waiting");
    for (const reason of ["already_told", "premiere_accepted", "no_token", "not_news", "paused", "before_restore", "country_changed", "stale", "not_in_rollout"]) {
      expect(await set("suppressed", reason), reason).toBe("not_covered");
    }
    expect(await set("expired", "expired")).toBe("not_covered");
    // No evidence, such as from an older push Worker.
    expect(await set("apns_accepted", null)).toBe("not_covered");
  });

  it("P5-25n: over the daily limit is covered, kept apart from what was sent", async () => {
    await pushOn();
    await setFlag("push_daily_limit", "0");
    await setShow(1, undated);
    const d = await follower([1]);
    const [a, b] = await pair();
    await fanOut();
    const apns = new FakeApns();
    await run(apns);
    expect(apns.sent).toEqual([]);
    expect(await db().prepare(`SELECT reason, covered_seqs AS covered, skipped_seqs AS skipped FROM deliveries`).first())
      .toEqual({ reason: "daily_limit", covered: null, skipped: JSON.stringify([a, b]) });
    expect(await results(d, a, b)).toEqual(["covered", "covered"]);
  });
});

describe("seasons announced together (P5-25i, P5-25m)", () => {
  async function sendTwice(first: FakeApns["reply"], second: FakeApns["reply"], change: Parameters<typeof setShow>[1]) {
    await pushOn();
    await setShow(1, undated);
    const d = await follower([1]);
    const seqs = await pair();
    await fanOut();
    const apns = new FakeApns();
    apns.reply = first;
    await run(apns);
    const between = await results(d, ...seqs);
    await setShow(1, change);
    await later();
    apns.reply = second;
    await run(apns);
    return { d, seqs, apns, between };
  }
  const onlyThree: [number, string | null][] = [[1, "2020-01-01"], [3, null], [4, dateIn(60 * DAY)]];

  it("names both, and the app learns which", async () => {
    await pushOn();
    await setShow(1, undated);
    const d = await follower([1]);
    const seqs = await pair();
    await fanOut();
    const apns = new FakeApns();
    await run(apns);
    expect(apns.sent[0]!.body.event).toMatchObject({ seqs });
    expect(await results(d, ...seqs)).toEqual(["covered", "covered"]);
  });

  it("a season that got its date before sending isn't covered", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [3, dateIn(60 * DAY)], [4, null]]);
    const d = await follower([1]);
    const [a, b] = await pair();
    await fanOut();
    const apns = new FakeApns();
    await run(apns);
    // One event, and it is the one that the text is about.
    expect(apns.sent[0]!.body.event).toEqual({ epoch: 1, seq: b });
    expect(await results(d, a, b)).toEqual(["not_covered", "covered"]);
  });

  it("news from before this phone's monitoring isn't covered, even if that began again since", async () => {
    await pushOn();
    await setShow(1, undated);
    const d = await follower([1], { since: Date.now() - 2 * HOUR });
    const [a, b] = await pair([3 * HOUR, HOUR]);
    await fanOut();
    await run(new FakeApns());
    await sql(`UPDATE watchlist_associations SET monitored_since = 1`);
    expect(await results(d, a, b)).toEqual(["not_covered", "covered"]);
  });

  it("first try unclear with both, second rejected with one: both stay unclear", async () => {
    const { d, seqs, between } = await sendTwice("timeout", { status: 400, reason: "PayloadEmpty" }, onlyThree);
    expect(between).toEqual(["waiting", "waiting"]);
    expect(await outcomes()).toEqual(["unknown", "rejected"]);
    expect(await results(d, ...seqs)).toEqual(["waiting", "waiting"]);
  });

  it("first try unclear with both, second accepted with one: the other stays unclear", async () => {
    const { d, seqs } = await sendTwice("timeout", { status: 200 }, onlyThree);
    expect(await results(d, ...seqs)).toEqual(["covered", "waiting"]);
  });

  it("the second try is accepted first, then the first one, which named more", async () => {
    await pushOn();
    await setShow(1, undated);
    const d = await follower([1]);
    const seqs = await pair();
    await fanOut();
    const first = new FakeApns();
    let meanwhile: string[] = [];
    first.during = async () => {
      await db().batch([db().prepare(`UPDATE provider_state SET lease_until = 0`), db().prepare(`UPDATE deliveries SET claimed_at = 0`)]);
      await run(new FakeApns()); // finds the first run dead
      await setShow(1, onlyThree);
      await later();
      await run(new FakeApns());
      expect(await states()).toEqual(["apns_accepted"]);
      meanwhile = await results(d, ...seqs);
    };
    await run(first);
    expect(meanwhile).toEqual(["covered", "waiting"]);
    expect(await results(d, ...seqs)).toEqual(["covered", "covered"]);
  });

  it("names at most 20 seasons, and leaves the others to the phone", async () => {
    await pushOn();
    const numbers = Array.from({ length: MAX_NAMED + 5 }, (_, i) => i + 2);
    await setShow(1, [[1, "2020-01-01"], ...numbers.map((n): [number, null] => [n, null])]);
    const d = await follower([1]);
    const seqs: number[] = [];
    for (const season of numbers) seqs.push(await event(1, "season_announced", { season, groupKey: "tv:1:announced:2" }));
    await fanOut();
    const apns = new FakeApns();
    await run(apns);
    expect(apns.sent[0]!.body.event).toMatchObject({ seqs: seqs.slice(0, MAX_NAMED) });
    expect(apns.texts[0]).toContain("20 and 21 announced");
    expect(await results(d, ...seqs)).toEqual(seqs.map((_, i) => (i < MAX_NAMED ? "covered" : "not_covered")));
  });

  it("first try refused with both, second accepted with one: only that one is covered", async () => {
    const { d, seqs, between } = await sendTwice({ status: 503, reason: "ServiceUnavailable" }, { status: 200 }, onlyThree);
    expect(between).toEqual(["waiting", "waiting"]);
    expect(await outcomes()).toEqual(["refused", "accepted"]);
    expect(await results(d, ...seqs)).toEqual(["covered", "not_covered"]);
  });

  it("first try refused with one, second unclear with both: both unclear", async () => {
    await pushOn();
    await setShow(1, onlyThree);
    const d = await follower([1]);
    const seqs = await pair();
    await fanOut();
    const apns = new FakeApns();
    apns.reply = { status: 503, reason: "ServiceUnavailable" };
    await run(apns);
    await setShow(1, undated);
    await later();
    apns.reply = "timeout";
    await run(apns);
    expect(await results(d, ...seqs)).toEqual(["waiting", "waiting"]);
  });
});

it("a try that was unclear and turns out refused stops counting", async () => {
  await pushOn();
  await setShow(1, [[1, "2020-01-01"], [2, null]]);
  const d = await follower([1]);
  const seq = await event(1, "season_announced");
  await fanOut();
  const apns = new FakeApns();
  apns.reply = { status: 400, reason: "PayloadEmpty" };
  let meanwhile: string[] = [];
  apns.during = async () => {
    await db().batch([db().prepare(`UPDATE provider_state SET lease_until = 0`), db().prepare(`UPDATE deliveries SET claimed_at = 0`)]);
    await run(new FakeApns()); // finds the first run dead
    meanwhile = await results(d, seq);
  };
  await run(apns);
  expect(meanwhile).toEqual(["waiting"]);
  expect(await outcomes()).toEqual(["rejected"]);
  expect(await results(d, seq)).toEqual(["waiting"]); // for the next try
});

it("an unclear try to a token that proves dead isn't waited for, whichever show showed it", async () => {
  await pushOn();
  for (const id of [1, 2]) await setShow(id, [[1, "2020-01-01"], [2, null]]);
  const d = await follower([1, 2]);
  const one = await event(1, "season_announced");
  await fanOut();
  const apns = new FakeApns();
  apns.reply = "timeout";
  await run(apns);
  await later();
  await run(apns); // its last try
  expect(await results(d, one)).toEqual(["waiting"]);
  const two = await event(2, "season_announced");
  await fanOut();
  apns.reply = { status: 410, reason: "Unregistered", timestamp: Date.now() };
  await run(apns);
  expect(await outcomes()).toEqual(["unknown", "unknown", "token_bad"]);
  expect(await results(d, one, two)).toEqual(["not_covered", "not_covered"]);
});

/** The app's side (§4.3), which acts on each answer at once and never goes back. */
class Phone {
  heard = new Set<number>();
  owed: Set<number>;
  constructor(readonly device: Device, seqs: number[]) { this.owed = new Set(seqs); }
  async open({ deadline = false } = {}) {
    const asked = [...this.owed];
    const answers = await results(this.device, ...asked);
    asked.forEach((seq, i) => {
      if (answers[i] === "covered") this.owed.delete(seq);
      if (answers[i] === "not_covered" || (deadline && answers[i] === "waiting")) { this.heard.add(seq); this.owed.delete(seq); }
    });
  }
}

describe("a phone that acts on every answer is told of everything", () => {
  const replies: [string, FakeApns["reply"]][] = [
    ["accepted", { status: 200 }], ["timeout", "timeout"], ["refused", { status: 503, reason: "ServiceUnavailable" }],
    ["rejected", { status: 400, reason: "PayloadEmpty" }], ["dead token", { status: 410, reason: "Unregistered", timestamp: Date.now() }],
  ];
  const all = replies.flatMap(([a, first]) => replies.flatMap(([b, second]) => [true, false].map((opens) =>
    [`${a}, then ${b}${opens ? ", opened in between" : ""}`, first, second, opens] as const)));
  it.each(all)("%s", async (_, first, second, opens) => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [3, null], [4, null]]);
    const d = await follower([1]);
    const seqs = await pair();
    await fanOut();
    const phone = new Phone(d, seqs);
    const apns = new FakeApns();
    const arrived = new Set<number>();
    for (const reply of [first, second]) {
      apns.reply = reply;
      const before = apns.sent.length;
      await run(apns);
      const sent = apns.sent[before];
      const { seq, seqs: named = [seq] } = (sent?.body.event ?? { seqs: [] }) as { seq: number; seqs?: number[] };
      // A timeout may well mean that nothing arrived, so it isn't counted.
      if (reply === replies[0]![1]) named.forEach((n) => arrived.add(n));
      if (opens) await phone.open();
      // The second try names only season 3.
      await setShow(1, [[1, "2020-01-01"], [3, null], [4, dateIn(60 * DAY)]]);
      await later();
    }
    await phone.open({ deadline: true });
    expect(phone.owed.size).toBe(0);
    for (const seq of seqs) expect(phone.heard.has(seq) || arrived.has(seq), `event ${seq}`).toBe(true);
  });
});

it("a premiere that moved away and came back: the phone decides, not an old alert", async () => {
  await pushOn();
  const at = Date.now() + 20 * 60_000;
  const today = new Date(at - 5 * HOUR).toISOString().slice(0, 10); // in New York
  await setShow(1, [[1, "2020-01-01"], [2, today, at]]);
  const d = await follower([1]);
  const first = await event(1, "season_premiering", { premiereDate: today, premiereAt: at });
  await fanOut();
  await run(new FakeApns());
  const again = await event(1, "season_airing", { premiereDate: today, premiereAt: at, startedAt: at });
  await fanOut();
  await run(new FakeApns());
  expect(await states()).toEqual(["apns_accepted", "suppressed:premiere_accepted"]);
  expect(await results(d, first, again)).toEqual(["covered", "not_covered"]);
});

it("a late acceptance after the run was given up is covered", async () => {
  await pushOn();
  await setShow(1, [[1, "2020-01-01"], [2, null]]);
  const d = await follower([1]);
  const seq = await event(1, "season_announced");
  await fanOut();
  const apns = new FakeApns();
  apns.during = async () => { await sql(`UPDATE deliveries SET state = 'expired', attempt_id = 'another'`); };
  await run(apns);
  expect(await results(d, seq)).toEqual(["covered"]);
});

describe("the request", () => {
  it("refuses wrong lists, and answers an old app without any", async () => {
    const d = await follower([1]);
    for (const alertResults of ["1", [0], [1.5], ["1"], Array.from({ length: 51 }, (_, i) => i + 1)]) {
      expect((await post(d, { alertResults })).status).toBe(400);
    }
    expect((await post(d, {})).body).toMatchObject({ alertResults: [], serviceNames: {} });
  });

  it("P5-25e: says nothing about another installation's alert, an unknown event or another epoch", async () => {
    await pushOn();
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    const other = await follower([2]);
    const seq = await event(1, "season_announced");
    await fanOut();
    await run(new FakeApns());
    expect(await results(d, seq, 999_999)).toEqual(["covered", "not_covered"]);
    expect(await results(other, seq)).toEqual(["not_covered"]);
    expect((await post(d, { epoch: 7, alertResults: [seq] })).body).toMatchObject({ cursorReset: true, alertResults: [] });
  });

  it("doesn't show whether another show's or country's event exists, also before its fan-out", async () => {
    await pushOn();
    for (const id of [1, 2]) await setShow(id, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    await follower([2]);
    const other = await event(2, "season_announced");
    const abroad = await event(1, "season_available", { offers: [] }, { country: "JP" });
    const own = await event(1, "season_available", { offers: [] }, { country: "US" });
    expect(await results(d, other, abroad, 999_999, own)).toEqual(["not_covered", "not_covered", "not_covered", "waiting"]);
  });

  it("the notification's JSON always ends within Apple's limit", () => {
    const text = (seqs: number[]) => payloadFor({ title: "x".repeat(5000), body: "y".repeat(5000) }, 1, { epoch: 1, seq: 1, seqs });
    const most = text(Array.from({ length: MAX_NAMED }, (_, i) => Number.MAX_SAFE_INTEGER - i));
    expect(most.length).toBeLessThanOrEqual(4096);
    expect(JSON.parse(most).event.seqs).toHaveLength(MAX_NAMED);
    const tooMany = text(Array.from({ length: 2000 }, (_, i) => 1e9 + i));
    expect(tooMany.length).toBeLessThanOrEqual(4096);
    expect(JSON.parse(tooMany).event).toEqual({ epoch: 1, seq: 1 });
  });

  it("finds everything by index", async () => {
    const plan = (await db().prepare(`EXPLAIN QUERY PLAN ${RESULTS}`).bind("i", "[1]").all<{ detail: string }>()).results.map((r) => r.detail);
    expect(plan.filter((p) => /^SCAN (?!j |json_each|n )/.test(p) && !/VIRTUAL TABLE/.test(p))).toEqual([]);
  });
});

describe("monitoring ID (P5-19f)", () => {
  it("is the same in both answers, and new after a break the app never saw", async () => {
    await setShow(1, [[1, "2020-01-01"], [2, null]]);
    const d = await follower([1]);
    await sql(`UPDATE provider_snapshots SET last_validated_at = ?, last_checked_at = ?`, Date.now(), Date.now());
    const ids = async () => {
      const status = await c.call("GET", "/v1/installations/current", { device: d });
      const answer = await post(d, { shows: [{ tvmazeId: 1, wantState: true }] });
      return [(status.body.shows as { monitoringId?: string }[])[0]!.monitoringId, (answer.body.shows as { monitoringId?: string }[])[0]!.monitoringId];
    };
    const project = () => projectInstallation(c.env, d.id);
    const [before, same] = await ids();
    expect(before).toMatch(/^[0-9a-f]{12}$/);
    expect(same).toBe(before);
    await sql(`UPDATE installations SET projection_due_at = 0, country = 'JP'`);
    await project();
    expect(await ids()).toEqual([before, before]);
    await sql(`UPDATE watchlist_associations SET state = 'paused'`);
    await project();
    expect(await ids()).toEqual([undefined, undefined]);
    await sql(`UPDATE watchlist_associations SET state = 'active'`);
    await project();
    const [after, alsoAfter] = await ids();
    expect(after).toMatch(/^[0-9a-f]{12}$/);
    expect(after).not.toBe(before);
    expect(alsoAfter).toBe(after);
  });
});

it("names the services in the answer, for the installation's country only", async () => {
  await setFlag("motn_enabled", "1");
  await setShow(1, [[1, "2020-01-01"]]);
  await setOffers(1, 1, { US: ["netflix|subscription|", "unnamed|free|"] });
  const d = await follower([1]);
  for (const [country, service, name] of [["US", "netflix", "Netflix"], ["US", "max", "HBO Max"], ["US", "hulu", "Hulu"], ["US", "unnamed", null], ["JP", "netflix", "ネットフリックス"]]) {
    await sql(`INSERT INTO motn_services (country, service, first_seen_at, last_seen_at, name) VALUES (?, ?, 0, 0, ?)`, country, service, name);
  }
  await event(1, "offer_removed", { alert: false, offers: [{ service: "max", type: "subscription" }] }, { country: "US" });
  const r = await post(d, { shows: [{ tvmazeId: 1, after: 0, availabilityAfter: 0, wantState: true }] });
  expect(r.body.serviceNames).toEqual({ netflix: "Netflix", max: "HBO Max" });
});
