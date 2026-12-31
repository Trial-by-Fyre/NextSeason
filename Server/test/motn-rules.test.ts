// Availability rules with fixed times (#26 §4.3–4.6). No I/O.

import { describe, expect, it } from "vitest";
import { classify, listed, presence, settle, type Alias, type Input, type ServiceList, type Stored } from "../src/motn/classify";
import type { MotnShow, Offers } from "../src/motn/client";
import { planShow } from "../src/motn/plan";
import { allowance } from "../src/motn/quota";
import { DAY, HOUR, noon, type ShowSnapshot } from "../src/tvmaze/seasons";

const T0 = Date.parse("2026-06-01T12:00:00Z");
const date = (at: number) => new Date(at).toISOString().slice(0, 10);

/** TVMaze's side: season → premiere date. */
const tv = (seasons: Record<number, string | null>): ShowSnapshot => ({
  name: "Show", status: "Running", broadcaster: null, imdb: "tt1", firstEpisodes: {}, nextEpisode: null, derived: { kind: "returning" },
  seasons: Object.entries(seasons).map(([n, premiereDate]) => ({ number: Number(n), premiereDate, endDate: null })),
});
interface S { offers: Offers; first?: Offers | null; as?: number; title?: string; episode?: string; year?: number }
/** MotN's side. `first` defaults to the season's own offers; null: episode 1 not found. */
const reply = (seasons: Record<number, S>, extra: string[] = [], id = "m1"): MotnShow => ({
  id, imdb: "tt1", firstAirYear: 2020, isSeries: true,
  seasons: Object.entries(seasons).map(([n, s]) => ({
    title: s.title ?? `Season ${n}`, years: [s.year ?? 2020, s.year ?? 2020], offers: s.offers,
    match: { season: s.as ?? Number(n), by: "number", first: s.first === null ? null : { title: s.episode ?? `Opening of ${n}`, by: "title", offers: s.first ?? s.offers } },
  })),
  countries: [...new Set([...extra, ...Object.values(seasons).flatMap((s) => Object.keys(s.offers))])].sort(),
});
const N = "netflix|subscription|", A = "apple|buy|", R = "apple|rent|", H = "hulu|subscription|", NEW = "max2|subscription|";
const services = (names: string[], fetchedAt = T0, extra: Record<string, { first: number; last: number }> = {}): ServiceList => ({
  fetchedAt, seen: new Map([...["US", "JP", "CA"].flatMap((c) => names.map((n) => [`${c}|${n}`, { first: 0, last: fetchedAt }] as const)), ...Object.entries(extra)]),
});
const ALL = services(["netflix", "apple", "hulu"]);

/** A show over time. */
class Show {
  stored: Stored | null = null;
  options: Partial<Input> = {};
  constructor(public tv_: ShowSnapshot) {}
  check(at: number, r: MotnShow, options: Partial<Input> = {}) {
    const result = classify({
      showId: 1, tv: this.tv_, reply: r, stored: this.stored, now: at, monitoredSince: 0, activatedAt: T0 - 1000 * DAY,
      demand: new Set(["US", "JP"]), services: ALL, aliases: [], ...this.options, ...options,
    });
    this.stored = JSON.parse(JSON.stringify({ snapshot: result.snapshot, state: result.state })) as Stored;
    return result;
  }
  settle(allowed = true) {
    const result = settle(1, this.tv_, this.stored!, new Set(["US", "JP"]), () => allowed);
    this.stored = { snapshot: result.snapshot, state: result.state };
    return result.changes.map((c) => c.kind);
  }
  offers(season = 1, country = "US") { return this.stored!.snapshot.seasons[season]?.offers[country]; }
  stale(season = 1, country = "US") { return this.stored!.snapshot.seasons[season]?.stale?.[country]; }
}
const events = (r: { changes: { kind: string; country?: string; payload: Record<string, unknown> }[] }) =>
  r.changes.map((c) => `${c.kind} S${c.payload.season} ${c.country} ${c.payload.alert ? "alert" : "quiet"}`);
/** Seasons 1 to 3 aired long ago, 4 premiered 10 days after T0. */
const RELEASE = noon(date(T0 + 10 * DAY));
const four = () => new Show(tv({ 1: "2020-01-01", 2: "2021-01-01", 3: "2022-01-01", 4: date(T0 + 10 * DAY) }));
const one = () => new Show(tv({ 1: "2020-01-01" }));
const seenOld = { 1: { offers: { US: [N] } }, 2: { offers: { US: [N] } }, 3: { offers: { US: [N] } } };

describe("first sightings (§4.3)", () => {
  it("a baseline is silent and keeps every country", () => {
    const show = one();
    expect(events(show.check(T0, reply({ 1: { offers: { US: [N], CA: [A] } } })))).toEqual([]);
    expect([show.offers(), show.offers(1, "CA")]).toEqual([[N], [A]]);
  });

  it("a season that premieres later and first appears already on a service alerts, also three weeks late (P3-73, P3-74)", () => {
    for (const late of [1, 21]) {
      const show = four();
      show.check(T0, reply(seenOld));
      const r = show.check(RELEASE + late * DAY, reply({ ...seenOld, 4: { offers: { US: [N], CA: [N] } } }));
      expect(events(r)).toEqual(["season_available S4 US alert"]); // nobody in CA
      expect(r.changes[0]!.payload).toMatchObject({ newsSince: RELEASE, showName: "Show", offers: [{ service: "netflix", type: "subscription" }] });
      expect(events(show.check(RELEASE + 30 * DAY, reply({ ...seenOld, 4: { offers: { US: [N] } } })))).toEqual([]);
    }
  });

  it("the first reply for a show already followed at the premiere alerts for that season only, unless this backend took over later (P3-110, P3-114)", () => {
    const all = reply({ ...seenOld, 4: { offers: { US: [N] } } });
    expect(events(four().check(RELEASE + DAY, all))).toEqual(["season_available S4 US alert"]);
    expect(events(four().check(RELEASE + DAY, all, { monitoredSince: RELEASE + 1 }))).toEqual([]);
    expect(events(four().check(RELEASE + DAY, all, { monitoredSince: null }))).toEqual([]);
    expect(events(four().check(RELEASE + DAY, all, { activatedAt: RELEASE + 1 }))).toEqual([]);
  });

  it("a country's first offer months after the baseline alerts, since the last look showed none (P3-107)", () => {
    const show = one();
    show.check(T0, reply({ 1: { offers: { US: [N] } } }));
    show.check(T0 + 60 * DAY, reply({ 1: { offers: { US: [N] } } }));
    const r = show.check(T0 + 61 * DAY, reply({ 1: { offers: { US: [N], JP: [N] } } }));
    expect(events(r)).toEqual(["season_available S1 JP alert"]);
    expect(r.changes[0]!.payload.newsSince).toBe(T0 + 60 * DAY); // someone since February is told too
  });

  it("a season from before the baseline that turns up later is silent (P3-75)", () => {
    const show = four();
    show.check(T0, reply({ 3: { offers: { US: [N] } } }));
    expect(events(show.check(T0 + DAY, reply({ 2: { offers: { US: [N] } }, 3: { offers: { US: [N] } } })))).toEqual([]);
    expect(show.offers(2)).toEqual([N]);
    // From then on it is known like any other.
    expect(events(show.check(T0 + 2 * DAY, reply({ 2: { offers: { US: [N], JP: [N] } }, 3: { offers: { US: [N] } } })))).toEqual(["season_available S2 JP quiet"]);
  });

  it("offers before the premiere are kept back and judged at the release: one alert (P3-29, P3-116)", () => {
    for (const ahead of [20 * HOUR, 9 * DAY]) {
      for (const known of [true, false]) {
        const show = four();
        const early = reply({ ...seenOld, 4: { offers: { US: [N] } } });
        if (known) show.check(T0, reply(seenOld));
        const held = show.check(RELEASE - ahead, early);
        expect([events(held), held.early, show.offers(4)]).toEqual([[], [4], undefined]);
        expect(events(show.check(RELEASE + HOUR, early))).toEqual(["season_available S4 US alert"]);
        expect(events(show.check(RELEASE + DAY, early))).toEqual([]);
      }
    }
  });

  it("no premiere date: held, then decided once there is one", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    const all = reply({ ...seenOld, 4: { offers: { US: [N] } } });
    show.tv_ = tv({ 1: "2020-01-01", 2: "2021-01-01", 3: "2022-01-01", 4: null });
    expect(events(show.check(T0 + 20 * DAY, all))).toEqual([]);
    show.tv_ = four().tv_;
    expect(events(show.check(T0 + 21 * DAY, all))).toEqual(["season_available S4 US alert"]);
  });

  it("needs the season and its first episode to agree (P3-28, P3-56, P3-70)", () => {
    const show = one();
    show.check(T0, reply({ 1: { offers: {} } }, ["US"]));
    expect(events(show.check(T0 + DAY, reply({ 1: { offers: { US: [N] }, first: {} } })))).toEqual([]);
    expect(events(show.check(T0 + 2 * DAY, reply({ 1: { offers: {}, first: { US: [N] } } }, ["US"])))).toEqual([]);
    expect(show.offers()).toBeUndefined();
    expect(events(show.check(T0 + 3 * DAY, reply({ 1: { offers: { US: [N] }, first: null } })))).toEqual([]);
    expect(events(show.check(T0 + 4 * DAY, reply({ 1: { offers: { US: [A, N] }, first: { US: [N] } } })))).toEqual(["season_available S1 US alert"]);
    expect(show.offers()).toEqual([N]);
  });

  it("everything found in one check is one event (P3-32)", () => {
    const show = one();
    show.check(T0, reply({ 1: { offers: {} } }));
    const r = show.check(T0 + DAY, reply({ 1: { offers: { US: [A, R, H, N] } } }));
    expect(events(r)).toEqual(["season_available S1 US alert"]);
    expect(r.changes[0]!.payload.offers).toHaveLength(4);
    expect(r.changes[0]!.eventKey).toBe(`motn:1:S1:US:season_available:${[A, R, H, N].join(",")}:1`);
  });

  it("another service or access type is a new option; older seasons are recorded without an alert (P3-33, P3-40)", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    const more = { offers: { US: [N, R] } };
    expect(events(show.check(T0 + DAY, reply({ 1: more, 2: more, 3: more })))).toEqual([
      "season_new_option S1 US quiet", "season_new_option S2 US quiet", "season_new_option S3 US alert"]);
  });
});

describe("absence (§4.5)", () => {
  const gone = reply({ 1: { offers: { US: [A] } } });
  const start = () => { const s = one(); s.check(T0, reply({ 1: { offers: { US: [A, N] } } })); return s; };

  it("one negative and then a sighting is nothing (P3-34, P3-113)", () => {
    const show = start();
    show.check(T0 + DAY, gone);
    expect(show.stale()).toEqual({ [N]: { seen: T0, state: "pending" } });
    expect(show.settle()).toEqual([]);
    expect(events(show.check(T0 + 3 * DAY, reply({ 1: { offers: { US: [A, N] } } })))).toEqual([]);
    expect(show.stale()).toBeUndefined();
    show.check(T0 + 4 * DAY, gone); // counting starts over
    expect(show.settle()).toEqual([]);
  });

  it("two negatives remove it at 24 hours, not at 23; the return is news (P3-35, P3-36)", () => {
    const show = start();
    show.check(T0 + DAY, gone);
    show.check(T0 + 2 * DAY - HOUR, gone);
    expect(show.settle()).toEqual([]);
    show.check(T0 + 2 * DAY, gone);
    expect(show.settle(false)).toEqual([]);
    expect(show.offers()).toEqual([A, N]);
    expect(show.settle()).toEqual(["offer_removed"]);
    expect([show.offers(), show.stale()]).toEqual([[A], undefined]);
    const back = show.check(T0 + 9 * DAY, reply({ 1: { offers: { US: [A, N] } } }));
    expect(events(back)).toEqual(["season_returned S1 US alert"]);
    expect(back.changes[0]!.eventKey.endsWith(":2")).toBe(true);
  });

  it("each removal and return gets its own key", () => {
    const show = start();
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const t = T0 + (10 * i + 1) * DAY;
      show.check(t, gone);
      show.check(t + DAY, gone);
      show.settle();
      keys.push(...show.check(t + 2 * DAY, reply({ 1: { offers: { US: [A, N] } } })).changes.map((c) => c.eventKey));
    }
    expect(new Set(keys).size).toBe(3);
  });

  it("listed for the show but not the season: negative. Not listed for the show, or nowhere: can't tell (P3-76)", () => {
    const other = reply({ 1: { offers: {} } }, ["US"]);
    const show = start();
    show.check(T0 + DAY, other);
    show.check(T0 + 2 * DAY, other);
    expect(show.settle()).toEqual(["offer_removed"]);
    for (const extra of [["CA"], []]) {
      const s = start();
      const silent = reply({ 1: { offers: {} } }, extra);
      s.check(T0 + DAY, silent);
      expect(s.stale()![N]).toEqual({ seen: T0, state: "pending" });
      s.check(T0 + 2 * DAY, silent);
      expect(s.stale()![N]).toEqual({ seen: T0, state: "unconfirmed" });
      expect(s.settle()).toEqual([]);
      expect(events(s.check(T0 + 9 * DAY, reply({ 1: { offers: { US: [A, N] } } })))).toEqual([]); // never confirmed, so not news
    }
  });

  it("a season that is missing or can't be read keeps its last known offers", () => {
    const show = start();
    show.check(T0 + DAY, reply({}, ["US"]));
    show.check(T0 + 2 * DAY, reply({ 1: { offers: { US: [H] }, first: null } }));
    expect([show.offers(), show.stale()![A]!.state, show.settle()]).toEqual([[A, N], "unconfirmed", []]);
  });

  it("season without the offer while episode 1 still has it is uncertain, twice as well (P3-118)", () => {
    const show = start();
    const half = reply({ 1: { offers: { US: [A] }, first: { US: [A, N] } } });
    show.check(T0 + DAY, half);
    show.check(T0 + 2 * DAY, half);
    expect([show.settle(), show.stale()![N]!.state]).toEqual([[], "unconfirmed"]);
  });

  it("time and unclear replies never complete a removal: only a second negative does", () => {
    const show = start();
    show.check(T0 + DAY, gone);
    show.check(T0 + 5 * DAY, reply({ 1: { offers: {} } }));
    expect(show.settle()).toEqual([]);
    show.check(T0 + 6 * DAY, gone);
    expect(show.settle()).toEqual(["offer_removed"]);
  });

  it("presence counts pending losses for the check across shows", () => {
    const show = start();
    show.check(T0 + DAY, gone);
    expect(presence(show.stored!)).toEqual([
      { country: "US", service: "apple", since: null, ready: null, seen: null }, { country: "US", service: "netflix", since: T0 + DAY, ready: null, seen: T0 }]);
  });
});

describe("a renamed service (P3-89, P3-90)", () => {
  const LATER = T0 + 7 * DAY;
  const list = services(["netflix", "apple"], LATER, { "US|hulu": { first: 0, last: T0 }, "US|max2": { first: LATER, last: LATER } });
  const before = reply({ 1: { offers: { US: [A, H] } } });
  const after = reply({ 1: { offers: { US: [A, N, NEW] } } });
  const start = () => { const s = one(); s.check(T0, before); s.options = { services: list }; return s; };

  it("holds the new ID, lets an unrelated service through, and announces after 7 days", () => {
    const show = start();
    const r = show.check(LATER, after);
    expect(events(r)).toEqual(["season_new_option S1 US alert"]);
    expect(r.changes[0]!.payload.offers).toEqual([{ service: "netflix", type: "subscription" }]);
    expect(r.renames).toEqual([{ country: "US", old: "hulu", new: "max2" }]);
    expect(listed(list, "US", "hulu")).toBe(false); // its removal waits too (run.ts)
    expect(events(show.check(LATER + 6 * DAY, after))).toEqual([]);
    const last = show.check(LATER + 7 * DAY, after);
    expect(events(last)).toEqual(["season_new_option S1 US alert"]);
    expect(last.changes[0]!.payload.newsSince).toBe(T0);
  });

  it("an approved alias carries the offers over silently; a rejected one announces at once", () => {
    const alias = (approved: boolean): Alias[] => [{ country: "US", old: "hulu", new: "max2", approved }];
    const yes = start();
    yes.check(LATER, after);
    expect(events(yes.check(LATER + DAY, after, { aliases: alias(true) }))).toEqual([]);
    expect([yes.offers(), yes.stale()]).toEqual([[A, NEW, N], undefined]);
    const no = start();
    no.check(LATER, after);
    expect(events(no.check(LATER + DAY, after, { aliases: alias(false) }))).toEqual(["season_new_option S1 US alert"]);
  });

  it("isn't suspected if the old service is still listed, or the new one was there before", () => {
    const listedStill = one();
    listedStill.check(T0, before);
    expect(events(listedStill.check(LATER, after, { services: { ...list, seen: new Map([...list.seen, ["US|hulu", { first: 0, last: LATER }]]) } }))).toHaveLength(1);
    expect(listedStill.offers()).toContain(NEW);
    const old = one();
    old.check(T0, before);
    old.check(LATER, after, { services: { ...list, seen: new Map([...list.seen, ["US|max2", { first: 0, last: LATER }]]) } });
    expect(old.offers()).toContain(NEW);
  });
});

describe("corrected matches (P3-69, P3-98, P3-117)", () => {
  const s4 = { offers: { US: [N] }, episode: "The New Season", title: "Final Season", year: 2026 };

  it("after an alert under the wrong number: no second one, and no removal", () => {
    const show = four();
    show.check(T0, reply({ 1: { offers: { US: [N] } } }));
    expect(events(show.check(RELEASE + DAY, reply({ 4: s4 })))).toEqual(["season_available S4 US alert"]);
    show.tv_ = tv({ 1: "2020-01-01", 3: "2022-01-01", 5: date(RELEASE) });
    const r = show.check(RELEASE + 2 * DAY, reply({ 4: { ...s4, as: 5 } }));
    expect([events(r), r.corrected]).toEqual([[], [5]]);
    expect(show.stored!.snapshot.seasons[4]).toBeUndefined();
    expect([show.offers(5), show.stored!.state.seasons[5]!.mapping]).toEqual([[N], 2]);
    // Removal and return afterwards are normal.
    const none = reply({ 4: { ...s4, as: 5, offers: { US: [A] } } });
    show.check(RELEASE + 3 * DAY, none);
    show.check(RELEASE + 4 * DAY, none);
    expect(show.settle()).toEqual(["offer_removed"]);
    expect(events(show.check(RELEASE + 5 * DAY, reply({ 4: { ...s4, as: 5, offers: { US: [A, N] } } })))).toEqual(["season_returned S5 US alert"]);
  });

  it("after a silent record as an older season: one alert, if the season is newer than the baseline", () => {
    const show = four();
    show.check(T0, reply({ 1: { offers: { US: [N] } } }));
    const wrong = show.check(RELEASE + DAY, reply({ 1: { offers: { US: [N] } }, 9: { ...s4, as: 3 } }));
    expect(events(wrong)).toEqual([]); // season 3 premiered before the baseline
    const right = show.check(RELEASE + 2 * DAY, reply({ 1: { offers: { US: [N] } }, 9: { ...s4, as: 4 } }));
    expect(events(right)).toEqual(["season_available S4 US alert"]);
    expect(right.changes[0]!.payload.newsSince).toBe(RELEASE); // who came or moved later gets a marker
    expect(events(show.check(RELEASE + 3 * DAY, reply({ 9: { ...s4, as: 4 } })))).toEqual([]);

    const old = one();
    old.tv_ = tv({ 1: "2020-01-01", 2: "2021-01-01" });
    old.check(T0, reply({ 9: { ...s4, as: 1 } }));
    expect(events(old.check(T0 + DAY, reply({ 9: { ...s4, as: 2 } })))).toEqual([]); // from before the baseline
  });

  it("a retitled first episode, or a reordered list, is the same season", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    const r = show.check(T0 + DAY, reply({ ...seenOld, 2: { offers: { US: [N] }, episode: "Better Title" } }));
    expect([events(r), r.corrected]).toEqual([[], []]);
    const backwards = reply(seenOld);
    backwards.seasons.reverse();
    expect(show.check(T0 + 2 * DAY, backwards).corrected).toEqual([]);
  });

  it("another MotN show starts over without news", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    expect(events(show.check(RELEASE + DAY, reply({ ...seenOld, 4: { offers: { US: [N] } } }, [], "m2")))).toEqual([]);
    expect(show.stored!.snapshot.motnId).toBe("m2");
  });
});

describe("when to look (§4.6)", () => {
  const demand = new Set(["US"]);
  const plan = (s: ShowSnapshot, stored: Stored | null = null, asked: number | null = T0, found = true) => planShow(s, stored, found, demand, asked, T0);

  it("daily around a premiere or while a recent season is missing somewhere, else weekly", () => {
    const at = (days: number) => tv({ 1: "2015-01-01", 2: date(T0 + days * DAY) });
    expect([13, 15, -44, -100, -200].map((d) => plan(at(d)).interval / DAY)).toEqual([1, 7, 1, 1, 7]);
    const show = new Show(at(-100));
    show.check(T0, reply({ 1: { offers: { US: [N] } }, 2: { offers: { US: [N] } } }));
    expect(plan(at(-100), show.stored).interval / DAY).toBe(7); // available where it is wanted
  });

  it("the release of a season is a moment of its own; unknown shows wait a week or a month", () => {
    expect(plan(four().tv_)).toMatchObject({ dueAt: RELEASE, premiereAt: RELEASE });
    expect(plan(four().tv_, null, RELEASE + 1).dueAt).toBeNull();
    expect(plan(four().tv_, null, T0, false).interval / DAY).toBe(7);
    expect(plan(one().tv_, null, T0, false).interval / DAY).toBe(30);
  });

  it("spreads the month: what is left less a tenth, by day and hour; new shows get at most half (P3-41, P3-42)", () => {
    const at = (left: number, days: number, day = 0, hour = 0, baselines = 0) => allowance({ left, day, hour, baselines }, days * DAY);
    expect(at(800, 30)).toEqual({ urgent: 24, routine: 3, baselines: 3 });
    expect(at(790, 30, 10)).toEqual({ urgent: 14, routine: 3, baselines: 3 });
    expect(at(790, 30, 10, 3)).toMatchObject({ urgent: 14, routine: 0 });
    expect(at(788, 30, 12, 0, 12)).toEqual({ urgent: 12, routine: 3, baselines: 0 });
    expect(at(781, 30, 19)).toMatchObject({ urgent: 5, routine: 0 }); // the rest of the day is for releases
    expect(at(776, 30, 24)).toEqual({ urgent: 0, routine: 0, baselines: 0 });
    expect(at(0, 30)).toEqual({ urgent: 0, routine: 0, baselines: 0 });
    expect(at(5, 20)).toMatchObject({ urgent: 1, routine: 1 });
    // A whole month at full speed stays inside the plan.
    let left = 800;
    for (let day = 30; day > 0; day--) left -= at(left, day).urgent;
    expect(left).toBeGreaterThanOrEqual(0);
  });
});

describe("from the independent review", () => {
  it("offers held at the baseline stay silent when TVMaze's date turns out to be old; others are news (P3-107)", () => {
    for (const before of [null, "2026-12-01"]) {
      const show = new Show(tv({ 1: before }));
      show.check(T0, reply({ 1: { offers: { US: [N] } } }));
      show.check(T0 + 5 * DAY, reply({ 1: { offers: { US: [N], JP: [N] } } }));
      show.tv_ = tv({ 1: "2026-01-01" });
      const r = show.check(T0 + 9 * DAY, reply({ 1: { offers: { US: [N], JP: [N] } } }));
      expect(events(r)).toEqual(["season_available S1 JP alert"]);
      expect(r.changes[0]!.payload.newsSince).toBe(T0 + 5 * DAY);
      expect([show.offers(), show.offers(1, "JP")]).toEqual([[N], [N]]);
      expect(events(show.check(T0 + 10 * DAY, reply({ 1: { offers: { US: [N, A], JP: [N] } } })))).toEqual(["season_new_option S1 US alert"]);
    }
  });

  it("an early offer for a season still ahead at the baseline alerts at the premiere", () => {
    const show = four();
    show.check(T0, reply({ ...seenOld, 4: { offers: { US: [N] } } }));
    expect(events(show.check(RELEASE + HOUR, reply({ ...seenOld, 4: { offers: { US: [N] } } })))).toEqual(["season_available S4 US alert"]);
  });

  it("a rename nobody answered holds the show's offers once, not every later season (P3-90)", () => {
    const at = (t: number) => ({ services: services(["netflix", "apple"], t, { "US|hulu": { first: 0, last: T0 }, "US|max2": { first: T0 + DAY, last: t } }) });
    const show = new Show(tv({ 1: "2020-01-01", 2: date(T0 + 20 * DAY) }));
    show.check(T0, reply({ 1: { offers: { US: [H] } } }));
    const now = { 1: { offers: { US: [NEW] } } };
    expect(show.check(T0 + 2 * DAY, reply(now), at(T0 + 2 * DAY)).renames).toHaveLength(1);
    expect(events(show.check(T0 + 9 * DAY, reply(now), at(T0 + 9 * DAY)))).toEqual(["season_new_option S1 US alert"]);
    const later = T0 + 21 * DAY;
    expect(events(show.check(later, reply({ ...now, 2: { offers: { US: [NEW] } } }), at(later)))).toEqual(["season_available S2 US alert"]);
  });

  it("a service long on the list isn't a new name for one lost now", () => {
    const show = new Show(tv({ 1: "2020-01-01" }));
    show.check(T0, reply({ 1: { offers: { US: [H] } } }));
    const at = T0 + 90 * DAY;
    const list = services(["netflix"], at, { "US|hulu": { first: 0, last: T0 }, "US|max2": { first: T0 + DAY, last: at } });
    expect(events(show.check(at, reply({ 1: { offers: { US: [NEW] } } }), { services: list }))).toEqual(["season_new_option S1 US alert"]);
  });

  it("the real season under a number that was matched wrongly gets its own event key (P3-98)", () => {
    const show = new Show(tv({ 4: date(T0 + 5 * DAY), 5: date(T0 + 10 * DAY) }));
    show.check(T0, reply({}));
    const wrong = { offers: { US: [N] }, title: "Part 4", episode: "Fourth" };
    const first = show.check(T0 + 11 * DAY, reply({ 9: { ...wrong, as: 5 } }));
    show.check(T0 + 12 * DAY, reply({ 9: { ...wrong, as: 4 } }));
    const real = show.check(T0 + 13 * DAY, reply({ 9: { ...wrong, as: 4 }, 5: { offers: { US: [N] }, title: "Part 5", episode: "Fifth" } }));
    expect(events(real)).toEqual(["season_available S5 US alert"]);
    expect(real.changes[0]!.eventKey).not.toBe(first.changes[0]!.eventKey);
  });

  it("the real season is news too if it comes in the same reply as the correction, in any order (P3-132)", () => {
    for (const [a, b] of [[1, 2], [2, 1]] as const) {
      const show = new Show(tv({ 4: date(T0 + 5 * DAY), 5: date(T0 + 10 * DAY) }));
      show.check(T0, reply({}));
      const wrong = { offers: { US: [N] }, title: "Part 4", episode: "Fourth" };
      const first = show.check(T0 + 11 * DAY, reply({ 9: { ...wrong, as: 5 } }));
      const both = show.check(T0 + 12 * DAY, reply({ [a]: { ...wrong, as: 4 }, [b]: { offers: { US: [N] }, title: "Part 5", episode: "Fifth", as: 5 } }));
      expect(events(both)).toEqual(["season_available S5 US alert"]);
      expect(both.changes[0]!.eventKey).not.toBe(first.changes[0]!.eventKey);
    }
  });

  it("a different season under the number is news, even if the wrong one just disappears; that one isn't repeated", () => {
    for (const wrongId of [{ title: "Part 4", episode: "Fourth" }, { title: "Season 5", episode: "Fourth", year: 2019 }]) {
      const show = new Show(tv({ 4: date(T0 + 5 * DAY), 5: date(T0 + 10 * DAY) }));
      show.check(T0, reply({}));
      const wrong = { offers: { US: [N] }, ...wrongId };
      const first = show.check(T0 + 11 * DAY, reply({ 9: { ...wrong, as: 5 } }));
      expect(events(first)).toEqual(["season_available S5 US alert"]);
      const real = { 5: { offers: { US: [N] }, title: "Season 5", episode: "Fifth" } };
      const next = show.check(T0 + 12 * DAY, reply(real));
      expect([events(next), next.corrected]).toEqual([["season_available S5 US alert"], [5]]);
      expect(next.changes[0]!.eventKey).not.toBe(first.changes[0]!.eventKey);
      // The wrong one turns up again, now under its own number.
      expect(events(show.check(T0 + 13 * DAY, reply({ ...real, 9: { ...wrong, as: 4 } })))).toEqual([]);
      expect(show.offers(4)).toEqual([N]);
      expect(show.stored!.state.displaced).toBeUndefined();
    }
  });

  it("the real season is news in a country that gets it later, under its own key", () => {
    const show = new Show(tv({ 5: date(T0 + 10 * DAY) }));
    show.check(T0, reply({}));
    const keys = new Set<string>();
    const check = (days: number, s: S) => {
      const r = show.check(T0 + days * DAY, reply({ 5: s }));
      for (const c of r.changes) { expect(keys).not.toContain(c.eventKey); keys.add(c.eventKey); }
      return events(r);
    };
    check(11, { offers: { US: [N], JP: [N] }, title: "Part 4", episode: "Fourth" });
    expect(check(12, { offers: { US: [N] }, episode: "Fifth" })).toEqual(["season_available S5 US alert"]);
    expect(check(13, { offers: { US: [N], JP: [N] }, episode: "Fifth" })).toEqual(["season_available S5 JP alert"]);
  });

  it("without evidence for another season, a changed title repeats nothing", () => {
    const show = new Show(tv({ 5: date(T0 + 10 * DAY) }));
    show.check(T0, reply({}));
    show.check(T0 + 11 * DAY, reply({ 5: { offers: { US: [N] }, title: "Season 5", episode: "Episode 1" } }));
    expect(events(show.check(T0 + 12 * DAY, reply({ 5: { offers: { US: [N] }, title: "Show 5", episode: "Pilot" } })))).toEqual([]);
  });

  it("a season from the absence that MotN lists only later stays silent too (P3-114)", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    const back = { activatedAt: RELEASE + 30 * DAY };
    show.check(RELEASE + 31 * DAY, reply(seenOld), back);
    expect(events(show.check(RELEASE + 32 * DAY, reply({ ...seenOld, 4: { offers: { US: [N] } } }), back))).toEqual([]);
  });

  it("two lost services hold a new one only once", () => {
    const at = (t: number) => ({ services: services(["netflix"], t, { "US|hulu": { first: 0, last: T0 }, "US|apple": { first: 0, last: T0 }, "US|max2": { first: T0 + DAY, last: t } }) });
    const show = new Show(tv({ 1: "2020-01-01", 2: date(T0 + 20 * DAY) }));
    show.check(T0, reply({ 1: { offers: { US: [H, A] } } }));
    const now = { 1: { offers: { US: [NEW] } } };
    show.check(T0 + 2 * DAY, reply(now), at(T0 + 2 * DAY));
    show.check(T0 + 9 * DAY, reply(now), at(T0 + 9 * DAY));
    const later = T0 + 21 * DAY;
    expect(events(show.check(later, reply({ ...now, 2: { offers: { US: [NEW] } } }), at(later)))).toEqual(["season_available S2 US alert"]);
  });

  it("what came out while another backend had the account is a new baseline (P3-114, N5)", () => {
    const show = four();
    show.check(T0, reply(seenOld));
    const back = { activatedAt: RELEASE + 30 * DAY };
    const with4 = { ...seenOld, 4: { offers: { US: [N] } } };
    expect(events(show.check(RELEASE + 31 * DAY, reply(with4), back))).toEqual([]);
    expect(events(show.check(RELEASE + 32 * DAY, reply({ ...seenOld, 4: { offers: { US: [N, A] } } }), back))).toEqual(["season_new_option S4 US alert"]);
  });
});
