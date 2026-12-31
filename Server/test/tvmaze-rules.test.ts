// TVMaze rules with fixed times (#26 §7). `Follow` replays a show the way the
// runner does: it checks TVMaze and the calendar exactly when they fall due.

import { describe, expect, it } from "vitest";
import { parseDetail, type FirstEpisode, type ShowDetail, type ShowStatus } from "../src/tvmaze/client";
import { classifyCalendar, classifyDetail, lookupsNeeded, type Classified, type Stored } from "../src/tvmaze/classify";
import { deriveStatus, lookupSeasons, normalize, type Lookups } from "../src/tvmaze/seasons";
import cases from "./fixtures/next-season-cases.json";

const T = (iso: string) => Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : `${iso}Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
const HOUR = 3_600_000;
const MIN = 60_000;

type Row = [number, string | null, string?];
interface Show { status?: ShowStatus; seasons: Row[]; next?: [number, number | null, string | null, string?]; updated?: number }

function detail(show: Show): ShowDetail {
  const { next } = show;
  return {
    id: 7, updated: show.updated ?? 1, name: "Show", status: show.status ?? "Running", broadcaster: null, imdb: null,
    seasons: show.seasons.map(([number, premiereDate, endDate]) => ({ number, premiereDate, endDate: endDate ?? null })),
    nextEpisode: next ? { season: next[0], number: next[1], airdate: next[2], at: next[3] ? T(next[3]) : null } : null,
  };
}

class Follow {
  stored: Stored | null = null;
  now: number;
  checkAt: number;
  calendarAt = Infinity;
  up = true;
  /** Listed first episodes by season; otherwise TVMaze answers 404. */
  first: Record<number, FirstEpisode> = {};
  lookupsFail = false;
  checks: string[] = [];
  events: { at: string; kind: string; season: number | null; alert: boolean; payload: any; key: string }[] = [];

  constructor(start: string, public show: Show) {
    this.now = T(start);
    this.checkAt = this.now;
    this.check();
  }

  private record(changes: { eventKey: string; kind: string; payload: any }[]) {
    for (const c of changes) {
      expect(this.events.some((e) => e.key === c.eventKey), `duplicate key ${c.eventKey}`).toBe(false);
      this.events.push({ at: iso(this.now), kind: c.kind, season: c.payload.season, alert: c.payload.alert, payload: c.payload, key: c.eventKey });
    }
  }

  check(): Classified | null {
    if (!this.up) {
      this.checkAt = this.now + 10 * MIN;
      return null;
    }
    this.checks.push(iso(this.now));
    const d = detail(this.show);
    const lookups: Lookups = {};
    if (!this.lookupsFail) {
      for (const n of lookupsNeeded(this.stored, d, this.now)) lookups[n] = this.first[n] ?? null;
    }
    const result = classifyDetail({
      showId: 7, stored: this.stored, detail: d, fingerprint: JSON.stringify(d), now: this.now, lookups,
    });
    this.checkAt = result.next.dueAt;
    if (result.mode === "held") {
      this.stored = { ...this.stored!, state: result.state };
    } else {
      this.record(result.changes);
      this.stored = { snapshot: result.snapshot, state: result.state, version: d.updated, lastValidatedAt: result.validated ? this.now : this.stored!.lastValidatedAt };
      this.calendarAt = result.calendarAt;
    }
    return result;
  }

  calendar() {
    const result = classifyCalendar(7, this.stored!, this.now);
    this.record(result.changes);
    this.stored = { ...this.stored!, snapshot: result.snapshot, state: result.state };
    this.calendarAt = result.nextAt;
  }

  /** Runs everything that falls due up to `until`. */
  to(until: string): this {
    const end = T(until);
    for (let guard = 0; ; guard++) {
      if (guard > 2000) throw new Error(`stuck at ${iso(this.now)}`);
      const next = Math.min(this.checkAt, this.calendarAt);
      if (next > end) break;
      this.now = Math.max(this.now, next);
      if (this.calendarAt <= this.now) this.calendar();
      else this.check();
    }
    this.now = end;
    return this;
  }

  /** TVMaze changes; the index makes the show due now. */
  edit(at: string, show: Partial<Show>): this {
    this.to(at);
    this.show = { ...this.show, updated: (this.show.updated ?? 1) + 1, ...show };
    this.check();
    return this.to(at);
  }

  log(from = 0) { return this.events.slice(from).map((e) => `${e.at} ${e.kind} S${e.season}${e.alert ? "" : " silent"}`); }
}

const S4: Row = [4, "2026-01-05", "2026-03-01"];
const text = (d: ReturnType<typeof deriveStatus>) =>
  d.kind === "scheduled" ? `scheduled:${d.season}:${d.premiere}` : "season" in d ? `${d.kind}:${d.season}` : d.kind;

describe("status rules shared with the app (P3-17)", () => {
  it.each(cases.cases as { name: string; status: ShowStatus; seasons: [number, string | null, string | null][]; next?: [number, number | null, string | null]; expected: string }[])(
    "$name", (c) => {
      const raw = {
        id: 7, updated: 1, name: "x", status: c.status,
        _embedded: {
          seasons: c.seasons.map(([number, premiereDate, endDate]) => ({ number, premiereDate, endDate })),
          ...(c.next ? { nextepisode: { season: c.next[0], number: c.next[1], airdate: c.next[2], airtime: "", airstamp: "" } } : {}),
        },
      };
      const parsed = parseDetail(raw, 7);
      if (!parsed.ok) throw new Error(parsed.code);
      expect(text(normalize(parsed.value, null, {}, T(`${cases.today}T12:00:00`)).derived)).toBe(c.expected);
    });

  it("isn't airing on the evening before a US premiere (P3-11)", () => {
    const show = { seasons: [S4, [5, "2027-02-03"]] as Row[], next: [5, 1, "2027-02-03", "2027-02-04T02:00:00"] as Show["next"] };
    const at = (t: string) => text(normalize(detail(show), null, {}, T(t)).derived);
    expect(at("2027-02-03T23:00:00")).toBe("scheduled:5:2027-02-03");
    expect(at("2027-02-04T02:00:00")).toBe("airing:5");
  });
});

describe("premiere alerts (§3.6)", () => {
  const timed: Show = { seasons: [S4, [5, "2027-02-03"]], next: [5, 1, "2027-02-03", "2027-02-03T20:00:00"] };
  const dated: Show = { seasons: [S4, [5, "2027-02-03"]] };

  it("known time: two hours before, then now airing at the premiere (P3-9)", () => {
    const f = new Follow("2027-01-20", timed).to("2027-02-05");
    expect(f.log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
    expect(f.events[0]!.payload).toMatchObject({ newsSince: T("2027-02-03T18:00:00"), expiresAt: T("2027-02-03T20:00:00") });
    expect(f.events[1]!.payload.newsSince).toBe(T("2027-02-03T20:00:00"));
    // Ten minutes before each, and three hours before the premiere.
    for (const t of ["2027-02-03T17:00", "2027-02-03T17:50", "2027-02-03T19:50"]) expect(f.checks).toContain(t);
  });

  it("date only: noon UTC, and the fallback a day later counts from the start (P3-9a, P3-101)", () => {
    const f = new Follow("2027-01-20", dated).to("2027-02-06");
    expect(f.log()).toEqual(["2027-02-03T12:00 season_premiering S5", "2027-02-04T12:00 season_airing S5"]);
    expect(f.events[1]!.payload.newsSince).toBe(T("2027-02-03T12:00:00"));
  });

  it("an empty airtime is date only, whatever the airstamp says (P3-9b)", () => {
    const raw = { id: 7, updated: 1, name: "x", status: "Running", _embedded: { seasons: [], nextepisode: { season: 5, number: 1, airdate: "2027-02-03", airtime: "", airstamp: "2027-02-03T17:00:00+00:00" } } };
    const parsed = parseDetail(raw, 7);
    expect(parsed.ok && parsed.value.nextEpisode!.at).toBe(null);
  });

  it("time added on the day, before and after noon: one premiere alert (P3-9c)", () => {
    const before = new Follow("2027-01-20", dated).edit("2027-02-03T10:00:00", timed).to("2027-02-06");
    expect(before.log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
    const after = new Follow("2027-01-20", dated).edit("2027-02-03T13:00:00", timed).to("2027-02-06");
    expect(after.log()).toEqual(["2027-02-03T12:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
  });

  it.each([
    ["3 hours before", "2027-02-03T17:00:00", ["2027-02-03T17:00 season_scheduled S5", "2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]],
    ["1 hour before", "2027-02-03T19:00:00", ["2027-02-03T19:00 season_scheduled S5", "2027-02-03T20:00 season_airing S5"]],
    ["13 days after", "2027-02-16T20:00:00", ["2027-02-16T20:00 season_scheduled S5 silent", "2027-02-16T20:00 season_airing S5"]],
    ["15 days after", "2027-02-18T20:00:00", ["2027-02-18T20:00 season_scheduled S5 silent"]],
  ])("date first appears %s (P3-9d, P3-102)", (_name, at, expected) => {
    const f = new Follow("2027-01-20", { seasons: [S4, [5, null]] }).edit(at, { ...timed }).to("2027-02-25");
    expect(f.log()).toEqual(expected);
    if (at.startsWith("2027-02-16")) expect(f.events[1]!.payload.newsSince).toBeLessThan(T(at));
  });

  it("date-only premiere learned of, or moved to today, after noon: the date alert, at once (P3-103)", () => {
    for (const seasons of [[S4, [5, null]], [S4, [5, "2027-03-10"]]] as Row[][]) {
      const f = new Follow("2027-01-20", { seasons }).edit("2027-02-03T15:00:00", dated).to("2027-02-06");
      expect(f.log()).toEqual([
        expect.stringMatching(/^2027-02-03T15:00 season_(scheduled|date_changed) S5$/), "2027-02-04T12:00 season_airing S5",
      ]);
      expect(f.events[0]!.payload.replacesPremiere).toBe(true);
    }
  });

  it("moved to an hour from now; moved into the past (P3-104)", () => {
    const later: Show = { seasons: [S4, [5, "2027-03-10"]] };
    const soon = new Follow("2027-01-20", later).edit("2027-02-03T19:00:00", timed).to("2027-02-06");
    expect(soon.log()).toEqual(["2027-02-03T19:00 season_date_changed S5", "2027-02-03T20:00 season_airing S5"]);
    const past = new Follow("2027-01-20", later).edit("2027-02-05T19:00:00", timed).to("2027-02-07");
    expect(past.log()).toEqual(["2027-02-05T19:00 season_date_changed S5 silent", "2027-02-05T19:00 season_airing S5"]);
  });

  it("postponed just before the alert: the last check catches it (P3-10, P3-112)", () => {
    const f = new Follow("2027-01-20", timed).to("2027-02-03T17:40:00");
    f.show = { updated: 9, seasons: [S4, [5, "2027-03-10"]] }; // no index hint
    f.to("2027-02-04");
    expect(f.log()).toEqual(["2027-02-03T17:50 season_date_changed S5"]);
  });

  it("checks fail in the window: alert from data 3 hours old, nothing from data 30 hours old (P3-63)", () => {
    const recent = new Follow("2027-01-20", timed).to("2027-02-03T15:00:00");
    recent.up = false;
    expect(recent.to("2027-02-03T21:00:00").log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
    const old = new Follow("2027-01-20", timed).to("2027-02-02T12:00:00");
    old.up = false;
    old.to("2027-02-04T09:00:00");
    expect(old.log()).toEqual([]);
    old.up = true;
    expect(old.to("2027-02-04T10:00:00").log()).toEqual([expect.stringMatching(/^2027-02-04T09:\d\d season_airing S5$/)]);
  });

  it("a late runner: date-only alert until midnight UTC, known time until the premiere (P3-64)", () => {
    const run = (show: Show, at: string) => {
      const f = new Follow("2027-01-20", show).to("2027-02-03T11:55:00");
      f.now = T(at);
      f.stored!.lastValidatedAt = T(at) - HOUR;
      f.calendar();
      return f.log();
    };
    for (const at of ["12:01:00", "14:00:00", "23:59:00"]) expect(run(dated, `2027-02-03T${at}`)).toEqual([expect.stringContaining("season_premiering")]);
    expect(run(dated, "2027-02-04T00:01:00")).toEqual([]);
    expect(run(dated, "2027-02-04T12:00:00")).toEqual([expect.stringContaining("season_airing")]);
    expect(run(timed, "2027-02-03T20:01:00")).toEqual([expect.stringContaining("season_airing")]);
  });

  it("the time moves on the same day, before and after the alert (P3-65)", () => {
    const later = { next: [5, 1, "2027-02-03", "2027-02-03T22:00:00"] as Show["next"] };
    const before = new Follow("2027-01-20", timed).edit("2027-02-03T16:00:00", later).to("2027-02-04");
    expect(before.log()).toEqual(["2027-02-03T16:00 season_time_changed S5 silent", "2027-02-03T20:00 season_premiering S5", "2027-02-03T22:00 season_airing S5"]);
    const after = new Follow("2027-01-20", timed).edit("2027-02-03T18:30:00", later).to("2027-02-04");
    expect(after.log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T18:30 season_time_changed S5 silent", "2027-02-03T22:00 season_airing S5"]);
  });

  it("season 4 still airing: the direct lookup finds season 5's time (P3-61)", () => {
    const f = new Follow("2027-01-20", { seasons: [[4, "2026-10-01"], [5, "2027-02-03"]], next: [4, 12, "2027-01-28", "2027-01-28T20:00:00"] });
    f.first[5] = { date: "2027-02-03", at: T("2027-02-03T20:00:00") };
    expect(f.to("2027-02-04").log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
  });

  it("lookups stop answering: the known time is used for a day at most, then nothing until one answers (P3-121)", () => {
    const show: Show = { seasons: [[4, "2026-10-01"], [5, "2027-02-03"]], next: [4, 12, "2027-02-10", "2027-02-10T20:00:00"] };
    const first = { date: "2027-02-03", at: T("2027-02-03T20:00:00") };
    const follow = (failsFrom: string) => {
      const f = new Follow("2027-01-20", show);
      f.first[5] = first;
      f.to(failsFrom).lookupsFail = true;
      return f.to("2027-02-03T21:00:00");
    };
    expect(follow("2027-02-03T12:00:00").log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
    const long = follow("2027-02-02T06:00:00");
    expect(long.log()).toEqual([]);
    long.lookupsFail = false;
    expect(long.to("2027-02-03T22:00:00").log()).toEqual([expect.stringContaining("season_airing S5")]);
  });

  it("two seasons that both need a lookup are both asked for (P3-121)", () => {
    const d = detail({ seasons: [S4, [5, "2027-02-03"], [6, "2027-02-05"]] });
    expect(lookupSeasons(d, null, T("2027-02-01"))).toEqual([5, 6]);
  });

  it("episode and season dates disagree: checked again after 65 minutes, then date only (P3-62)", () => {
    const f = new Follow("2027-02-01", { seasons: [S4, [5, "2027-02-03"]], next: [5, 1, "2027-02-04", "2027-02-04T20:00:00"] });
    f.to("2027-02-01T02:00:00");
    expect(f.checks).toContain("2027-02-01T01:05");
    expect(f.to("2027-02-03T13:00:00").log()).toEqual(["2027-02-03T12:00 season_premiering S5"]);
  });

  it("a small correction after the alert: the fallback names the earlier date, so #27 can match it", () => {
    const f = new Follow("2027-01-20", dated).edit("2027-02-03T18:00:00", { seasons: [S4, [5, "2027-02-02"]] }).to("2027-02-06");
    expect(f.log()).toEqual([
      "2027-02-03T12:00 season_premiering S5", "2027-02-03T18:00 season_date_changed S5 silent", "2027-02-03T18:00 season_airing S5",
    ]);
    expect(f.events[2]!.payload.earlierDates).toEqual(["2027-02-03"]);
  });

  it("postponed from a passed date to today: the date alert before and after noon (P3-103)", () => {
    for (const [at, kinds] of [
      ["10:00", ["season_date_changed", "season_premiering", "season_airing"]], ["15:00", ["season_date_changed", "season_airing"]],
    ] as [string, string[]][]) {
      const f = new Follow("2027-01-20", { seasons: [S4, [5, "2027-02-01"]] }).to("2027-02-03");
      const seen = f.events.length;
      f.edit(`2027-02-03T${at}:00`, dated).to("2027-02-06");
      expect(f.events.slice(seen).filter((e) => e.alert).map((e) => e.kind)).toEqual(kinds);
    }
  });

  it("an alert still goes out while a lower version is waiting for confirmation (P3-60)", () => {
    const f = new Follow("2027-01-20", { ...dated, updated: 50 }).to("2027-02-03T11:55:00");
    f.show = { ...dated, updated: 40 };
    expect(f.check()).toMatchObject({ mode: "held" });
    expect(f.to("2027-02-03T12:30:00").log()).toEqual(["2027-02-03T12:00 season_premiering S5"]);
    expect(f.stored!.version).toBe(50);
  });

  it("a show added an hour before its alert is due still gets it (P3-82)", () => {
    const f = new Follow("2027-02-03T17:00:00", timed).to("2027-02-04");
    expect(f.log()).toEqual(["2027-02-03T18:00 season_premiering S5", "2027-02-03T20:00 season_airing S5"]);
  });

  it("premiere pulled at airtime, new date entered two days later (P3-115)", () => {
    const f = new Follow("2027-01-20", timed).edit("2027-02-05T10:00:00", { seasons: [S4, [5, "2027-03-10"]], next: undefined }).to("2027-03-12");
    expect(f.log(2)).toEqual(["2027-02-05T10:00 season_date_changed S5", "2027-03-10T12:00 season_premiering S5", "2027-03-11T12:00 season_airing S5"]);
  });
});

describe("season changes (§3.3)", () => {
  const start = "2027-01-01";
  it("the first check is a silent baseline (P3-1)", () => {
    expect(new Follow(start, { seasons: [S4, [5, "2027-02-03"], [6, null]] }).to("2027-01-10").log()).toEqual([]);
    expect(new Follow(start, { status: "Ended", seasons: [S4] }).to("2027-01-10").log()).toEqual([]);
  });

  it("A to B to A gives three events (P3-12)", () => {
    const a: Row[] = [S4, [5, "2027-06-01"]];
    const f = new Follow(start, { seasons: a }).edit("2027-01-02", { seasons: [S4, [5, "2027-07-01"]] })
      .edit("2027-01-03", { seasons: a }).edit("2027-01-04", { seasons: [S4, [5, "2027-07-01"]] });
    expect(f.log()).toHaveLength(3);
    expect(new Set(f.events.map((e) => e.key)).size).toBe(3);
    expect(f.events.every((e) => e.alert)).toBe(true);
  });

  it("an announcement needs a second check; one that vanishes first tells nobody (P3-13)", () => {
    const announced = { seasons: [S4, [5, null]] as Row[] };
    const kept = new Follow(start, { seasons: [S4] }).edit("2027-01-02", announced).to("2027-01-03");
    expect(kept.log()).toEqual(["2027-01-02T03:00 season_announced S5"]);
    expect(kept.events[0]!.payload.newsSince).toBeLessThan(T("2027-01-02"));
    const gone = new Follow(start, { seasons: [S4] }).edit("2027-01-02", announced).edit("2027-01-02T01:00:00", { seasons: [S4] }).to("2027-01-05");
    expect(gone.log()).toEqual([]);
  });

  it("renewal while a season airs, revival, withdrawn date (P3-14)", () => {
    const airing: Row = [4, "2026-12-20"];
    expect(new Follow(start, { seasons: [airing] }).edit("2027-01-02", { seasons: [airing, [5, null]] }).to("2027-01-03").log())
      .toEqual(["2027-01-02T03:00 season_announced S5"]);
    expect(new Follow(start, { status: "Ended", seasons: [S4] }).edit("2027-01-02", { status: "Running", seasons: [S4, [5, "2027-06-01"]] }).log())
      .toEqual(["2027-01-02T00:00 season_scheduled S5"]);
    const dated: Show = { seasons: [S4, [5, "2027-06-01"]] };
    expect(new Follow(start, dated).edit("2027-01-02", { seasons: [S4, [5, null]] }).to("2027-01-03").log())
      .toEqual(["2027-01-02T03:00 season_date_withdrawn S5"]);
    // Back again before the second check: nothing happened.
    expect(new Follow(start, dated).edit("2027-01-02", { seasons: [S4, [5, null]] }).edit("2027-01-02T01:00:00", dated).to("2027-01-03").log()).toEqual([]);
  });

  it("the series ends, once, after a second check", () => {
    const f = new Follow(start, { seasons: [S4] }).edit("2027-01-02", { status: "Ended" }).to("2027-01-20");
    expect(f.log()).toEqual(["2027-01-02T03:00 series_ended Snull"]);
  });

  it("already marked ended at the first check, with its last season unfinished: told once, after that season (P3-124)", () => {
    const ended = (seasons: Row[], more: Partial<Show> = {}) => new Follow(start, { status: "Ended", seasons, ...more });
    // Ahead, with an end date.
    expect(ended([S4, [5, "2027-02-03", "2027-03-03"]]).to("2027-04-10").log()).toEqual([
      "2027-02-03T12:00 season_premiering S5", "2027-02-04T12:00 season_airing S5", expect.stringMatching(/^2027-03-0[45]T\S+ series_ended Snull$/),
    ]);
    // On air: by end date, without one, and by a listed episode alone.
    expect(ended([[4, "2026-12-20", "2027-01-20"]]).to("2027-02-10").log()).toEqual([expect.stringMatching(/^2027-01-2[12]T\S+ series_ended Snull$/)]);
    expect(ended([[4, "2026-12-28"]]).to("2027-02-10").log()).toEqual([expect.stringMatching(/^2027-01-1[12]T\S+ series_ended Snull$/)]);
    const listed = ended([[4, "2026-11-20"]], { next: [4, 8, "2027-01-08"] }).edit("2027-01-09", { next: undefined }).to("2027-02-10");
    expect(listed.log()).toEqual(["2027-01-09T03:00 series_ended Snull"]);
    // Its last season is dropped instead.
    expect(ended([S4, [5, "2027-06-01"]]).edit("2027-01-02", { seasons: [S4] }).to("2027-01-10").log())
      .toEqual(["2027-01-02T01:05 season_withdrawn S5 silent", expect.stringMatching(/ series_ended Snull$/)]);
  });

  it("a series that was over at the first check never announces it, not even after a special (P3-124)", () => {
    for (const next of [undefined, [4, null, "2027-01-08"]] as Show["next"][]) {
      const f = new Follow(start, { status: "Ended", seasons: [S4], next }).edit("2027-01-09", { next: undefined }).to("2027-02-10");
      expect(f.log()).toEqual([]);
    }
  });

  it("never says a series has ended while TVMaze lists another episode (P3-123)", () => {
    for (const [season, next] of [
      [[5, "2026-12-01"], [5, 9, "2027-01-20"]],               // past the 14 days
      [[5, "2026-12-01", "2027-01-05"], [5, 9, "2027-01-20"]], // past the season's end date
      [[5, "2026-12-01"], [5, null, "2027-01-20"]],            // a special
      [[5, "2026-12-01"], [5, 9, null]],                       // no date yet
    ] as [Row, Show["next"]][]) {
      const f = new Follow(start, { seasons: [season], next }).edit("2027-01-02", { status: "Ended" }).to("2027-01-21");
      expect(f.log()).toEqual([]);
      expect(f.edit("2027-01-21T02:00:00", { next: undefined }).to("2027-01-25").log()).toEqual(["2027-01-21T05:00 series_ended Snull"]);
    }
  });

  it("marked ended before or during its last season: told once, after that season", () => {
    const f = new Follow(start, { seasons: [S4, [5, "2027-02-03", "2027-03-03"]] }).edit("2027-01-10", { status: "Ended" }).to("2027-03-20");
    expect(f.log()).toEqual(["2027-02-03T12:00 season_premiering S5", "2027-02-04T12:00 season_airing S5", expect.stringMatching(/^2027-03-0[45]T\S+ series_ended Snull$/)]);
  });

  it("vanished seasons are held until a second check agrees (P3-16)", () => {
    const f = new Follow(start, { seasons: [S4, [5, "2027-06-01"]] });
    f.edit("2027-01-02", { seasons: [S4] });
    expect(f.stored!.snapshot.seasons).toHaveLength(2);
    expect(f.to("2027-01-02T02:00:00").log()).toEqual(["2027-01-02T01:05 season_withdrawn S5 silent"]);
    const back = new Follow(start, { seasons: [S4, [5, "2027-06-01"]] }).edit("2027-01-02", { seasons: [S4] })
      .edit("2027-01-02T01:00:00", { seasons: [S4, [5, "2027-06-01"]] }).to("2027-01-04");
    expect(back.log()).toEqual([]);
  });

  it("a lower version: pending, then a correction; different content restarts it (P3-59)", () => {
    const f = new Follow(start, { seasons: [S4], updated: 50 }).to("2027-01-02");
    f.show = { seasons: [S4, [5, "2027-06-01"]], updated: 40 };
    expect(f.check()).toMatchObject({ mode: "held", errorCode: "older_version" });
    f.now += 60 * MIN;
    f.show = { seasons: [S4, [5, "2027-06-02"]], updated: 41 };
    f.check();
    f.now += 30 * MIN;
    expect(f.check()).toMatchObject({ mode: "held" });
    f.now += 35 * MIN;
    expect(f.check()).toMatchObject({ mode: "correction" });
    expect(f.stored!.version).toBe(41);
    expect(f.log()).toEqual([expect.stringContaining("season_scheduled S5")]);
  });

  it("past seasons and the season now airing change silently (P3-100)", () => {
    const seasons: Row[] = [[2, "2011-01-05"], S4];
    for (const changed of [[[2, "2011-01-06"], S4], [[2, null], S4], [[2, "2011-01-05"], [3, "2013-01-01"], S4], [[2, "2011-01-05"], [3, null], S4]] as Row[][]) {
      const f = new Follow(start, { seasons }).edit("2027-01-02", { seasons: changed }).to("2027-01-04");
      expect(f.events.filter((e) => e.alert)).toEqual([]);
    }
    const airing = new Follow(start, { seasons: [S4, [5, "2026-12-28"]] }).edit("2027-01-02", { seasons: [S4, [5, "2026-12-29"]] }).to("2027-01-04");
    expect(airing.log()).toEqual(["2027-01-02T00:00 season_date_changed S5 silent"]);
  });

  it("a season below the latest one that started never gets calendar alerts (P3-100)", () => {
    const f = new Follow(start, { seasons: [[3, "2027-01-20"], S4] }).to("2027-01-25");
    expect(f.log()).toEqual([]);
  });

  it("the next episode moving on to episode 2 isn't a withdrawn date (P3-105)", () => {
    const seasons: Row[] = [S4, [5, null]];
    const f = new Follow(start, { seasons, next: [5, 1, "2027-01-10", "2027-01-10T20:00:00"] });
    f.first[5] = { date: "2027-01-10", at: T("2027-01-10T20:00:00") };
    f.edit("2027-01-10T21:00:00", { next: [5, 2, "2027-01-17", "2027-01-17T20:00:00"] }).to("2027-01-20");
    expect(f.log()).toEqual(["2027-01-10T18:00 season_premiering S5", "2027-01-10T20:00 season_airing S5"]);
    expect(f.stored!.snapshot.derived).toEqual({ kind: "airing", season: 5 });
  });

  // The date came from episode 1 alone.
  const episodeOnly: Show = { seasons: [S4, [5, null]], next: [5, 1, "2027-01-10", "2027-01-10T20:00:00"] };

  it.each([
    ["no longer listed", undefined], ["listed without a date", [5, 1, null]],
  ] as [string, Show["next"]][])("its time has passed, but episode 1 is %s: withdrawn, not airing (P3-127)", (_name, next) => {
    const f = new Follow(start, episodeOnly).to("2027-01-10T19:55:00");
    f.up = false; // the premiere passes unseen
    f.stored!.lastValidatedAt = 0;
    f.to("2027-01-10T20:30:00").up = true;
    f.edit("2027-01-10T20:31:00", { next }).to("2027-01-12");
    expect(f.log()).toEqual(["2027-01-10T18:00 season_premiering S5", "2027-01-10T23:31 season_date_withdrawn S5"]);
    expect(f.stored!.snapshot.derived).toEqual({ kind: "announced", season: 5 });
  });

  it("a premiere already announced as airing stays, whatever happens to episode 1 (P3-127)", () => {
    const f = new Follow(start, episodeOnly).edit("2027-01-12", { next: undefined }).to("2027-01-20");
    expect(f.log()).toEqual(["2027-01-10T18:00 season_premiering S5", "2027-01-10T20:00 season_airing S5"]);
    expect(f.stored!.snapshot.derived).toEqual({ kind: "airing", season: 5 });
  });

  it("two seasons announced together share a group (P3-106)", () => {
    const f = new Follow(start, { seasons: [S4] }).edit("2027-01-02", { seasons: [S4, [5, null], [6, null]] }).to("2027-01-03");
    expect(f.log()).toEqual(["2027-01-02T03:00 season_announced S5", "2027-01-02T03:00 season_announced S6"]);
    expect(f.events[0]!.payload.groupKey).toBe(f.events[1]!.payload.groupKey);
  });

  it("an unchanged show is checked daily and stays quiet (P3-57)", () => {
    const f = new Follow(start, { seasons: [S4] }).to("2027-01-31");
    expect(f.log()).toEqual([]);
    expect(f.checks.length).toBeGreaterThanOrEqual(30);
    expect(f.checks.length).toBeLessThanOrEqual(34);
  });

  it("an ended season turns a running show back to returning without a request", () => {
    const f = new Follow("2027-01-01", { seasons: [[5, "2026-12-01", "2027-01-05"]] });
    f.up = false;
    expect(f.stored!.snapshot.derived.kind).toBe("airing");
    f.to("2027-01-06T00:00:00");
    expect(f.stored!.snapshot.derived.kind).toBe("returning");
    expect(f.log()).toEqual([]);
  });
});

describe("response validation (P3-15)", () => {
  const good = { id: 7, updated: 1, name: "x", status: "Running", _embedded: { seasons: [{ number: 1, premiereDate: null, endDate: null }] } };
  it.each([
    ["no seasons array", { ...good, _embedded: {} }],
    ["no embeds", { ...good, _embedded: undefined }],
    ["unknown status", { ...good, status: "Paused" }],
    ["no version", { ...good, updated: null }],
    ["bad date", { ...good, _embedded: { seasons: [{ number: 1, premiereDate: "2027-02-30" }] } }],
    ["season without a number", { ...good, _embedded: { seasons: [{ number: null }] } }],
    ["the same season twice", { ...good, _embedded: { seasons: [{ number: 1 }, { number: 1 }] } }],
  ])("%s is incomplete", (_name, raw) => {
    expect(parseDetail(raw, 7)).toMatchObject({ ok: false, code: "incomplete" });
  });
  it("another ID is a merge, not data (P3-20)", () => {
    expect(parseDetail({ ...good, id: 8 }, 7)).toMatchObject({ ok: false, code: "identity" });
  });
  it("accepts a good one", () => expect(parseDetail(good, 7).ok).toBe(true));
});
