// The last check before sending and the text (#27 §3.3, §3.4, §5, §7.1).

import { describe, expect, it } from "vitest";
import { payloadFor } from "../src/push/apns";
import { decide, type Facts } from "../src/push/rules";
import { messageFor } from "../src/push/text";
import { snapshot } from "./push-world";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2027-01-10T12:00:00Z");
const PREMIERE = Date.parse("2027-01-21T02:00:00Z"); // January 20, 9 PM in New York

type Change = Omit<Partial<Facts>, "delivery" | "settings" | "installation" | "history"> & {
  history?: Partial<NonNullable<Facts["history"]>>;
  delivery?: Partial<Facts["delivery"]>; settings?: Partial<Facts["settings"]>; installation?: Partial<NonNullable<Facts["installation"]>>;
  payload?: Record<string, unknown>; seasons?: Parameters<typeof snapshot>[0];
};
function facts(kind: string, c: Change = {}): Facts {
  const { payload, seasons, delivery, settings, installation, history, ...rest } = c;
  const now = c.now ?? NOW;
  return {
    now,
    delivery: {
      id: "d", installation_id: "i", alert_key: "e:1", event_seq: 1, show_id: 1, season: kind === "series_ended" ? null : 2, kind, country: null, tracking_id: "t",
      premiere: kind === "season_premiering" ? 1 : 0, premiere_date: null, due_at: 0, expires_at: now + 20 * DAY, attempts: 0, ambiguous: 0, refusals: 0, counted_at: null, created_at: 0, ...delivery,
    },
    settings: { pushEnabled: true, pushSince: 0, restoredAt: 0, dailyLimit: 20, provisionalEnabled: false, remindersEnabled: true, reminderGapMs: 21 * DAY, ...settings },
    installation: { status: "active", generation: 1, country: "US", country_changed_at: 0, provisional_expires_at: null, projection_token: "p", in_rollout: 1, ...installation },
    token: { token: "aa", version: "v", registration: "r", registeredAt: 0, usable: true, failing: null },
    associations: [{ show_id: 1, state: "active", added_at: 1, validation: "valid", tracking_id: "t", monitoring_id: "m", monitored_since: 1 }],
    plan: { links: [], subscriptions: new Map(), approvedClaims: new Set(), restoreRefreshUntil: 0 } as unknown as Facts["plan"],
    events: [{ seq: 1, detectedAt: now - MINUTE, payload: { alert: true, newsSince: now - HOUR, season: 2, premiereDate: null, premiereAt: null, showName: "The Show", ...payload } }],
    tv: { snapshot: snapshot(seasons ?? [[1, "2020-01-01"], [2, null]]), seq: 1, validatedAt: now },
    motn: null, aliases: [], serviceNames: new Map([["netflix", "Netflix"], ["max", "HBO Max"]]), history: history ? { last_date: null, last_certain: 0, date_alert_at: null, reminding: null, reminded_by: null, alert_waiting: 0, ...history } : null, alertsToday: 0, premiereAlerts: [],
    ...rest,
  };
}
const said = (kind: string, c: Change = {}) => {
  const d = decide(facts(kind, c));
  return d.do === "send" ? d.message.body : d.do === "end" ? `${d.state}:${d.reason}` : `wait:${d.until - (c.now ?? NOW)}`;
};
const dated: Change = { seasons: [[1, "2020-01-01"], [2, "2027-01-20", PREMIERE]], payload: { premiereDate: "2027-01-20", premiereAt: PREMIERE } };

describe("who is still to be told (P4-11, P4-12, P4-14, P4-15, P4-81)", () => {
  const own = facts("season_announced").associations[0]!;
  it.each<[string, Change, string]>([
    ["all well", {}, "Season 2 announced. Date to be confirmed."],
    ["push off", { settings: { pushEnabled: false } }, "suppressed:push_off"],
    ["suspended", { installation: { status: "suspended" } }, "suppressed:not_live"],
    ["provisional, switched off", { installation: { status: "provisional", provisional_expires_at: NOW + 1 } }, "suppressed:not_live"],
    ["provisional, over", { installation: { status: "provisional", provisional_expires_at: NOW }, settings: { provisionalEnabled: true } }, "suppressed:not_live"],
    ["provisional", { installation: { status: "provisional", provisional_expires_at: NOW + 1 }, settings: { provisionalEnabled: true } }, "Season 2 announced. Date to be confirmed."],
    ["outside the rollout", { installation: { in_rollout: 0 } }, "suppressed:not_in_rollout"],
    ["removed", { associations: [] }, "suppressed:show_removed"],
    ["removed and saved again", { associations: [{ ...own, tracking_id: "new" }] }, "suppressed:show_removed"],
    ["paused", { associations: [{ ...own, state: "paused" }] }, "suppressed:paused"],
    ["paused and resumed", { associations: [{ ...own, monitored_since: NOW }] }, "suppressed:not_news"],
    ["fourth show on Free", { associations: [1, 2, 3].map((n) => ({ ...own, show_id: 10 + n, added_at: 0 })).concat(own) }, "suppressed:not_eligible"],
    ["no token", { token: null }, "suppressed:no_token"],
    ["country changed, season news", { installation: { country_changed_at: NOW } }, "Season 2 announced. Date to be confirmed."],
    ["country changed, availability", { installation: { country_changed_at: NOW }, delivery: { country: "US", kind: "season_available" } }, "suppressed:country_changed"],
    ["detected before the switch", { settings: { pushSince: NOW } }, "suppressed:not_news"],
    ["over the limit", { alertsToday: 20 }, "suppressed:daily_limit"],
    ["counted before", { alertsToday: 20, delivery: { counted_at: 1 } }, "Season 2 announced. Date to be confirmed."],
  ])("%s", (_, change, expected) => expect(said("season_announced", change)).toBe(expected));
  it("a premiere is exempt from the limit (P4-20)", () =>
    expect(said("season_premiering", { ...dated, now: PREMIERE - 2 * HOUR, alertsToday: 99, delivery: { premiere: 1 } })).toMatch(/two hours/));
});

describe("is it still true?", () => {
  it("a date alert only while that date stands and isn't what they were told (P4-16, P4-17)", () => {
    expect(said("season_scheduled", dated)).toBe("Season 2 premieres January 20 on HBO.");
    expect(said("season_date_changed", dated)).toBe("New date: Season 2 now premieres January 20 on HBO.");
    expect(said("season_date_changed", { ...dated, seasons: [[2, "2027-02-20"]] })).toBe("suppressed:superseded");
    const history = (last_date: string | null, last_certain: number) => ({ history: { last_date, last_certain } });
    expect(said("season_date_changed", { ...dated, ...history("2027-01-20", 1) })).toBe("suppressed:already_told");
    expect(said("season_date_changed", { ...dated, ...history("2027-01-20", 0) })).toMatch(/^New date/);
    expect(said("season_date_changed", { ...dated, ...history(null, 1) })).toMatch(/^New date/);
    expect(said("season_announced", { seasons: dated.seasons })).toBe("suppressed:superseded");
    expect(said("season_date_withdrawn")).toBe("Season 2 no longer has a premiere date.");
    expect(said("season_date_withdrawn", { seasons: dated.seasons })).toBe("suppressed:superseded");
  });

  it("offers still listed, under their present names (P4-18, P4-77)", () => {
    const offers = [{ service: "netflix", type: "subscription" }, { service: "hbo", type: "addon", addon: "x" }, { service: "netflix", type: "buy" }];
    const available = (listed: string[] | null, change: Change = {}) => said("season_available", {
      payload: { offers }, delivery: { country: "US" }, motn: { offers: listed, matched: true, seq: 1 }, ...change });
    expect(available(["netflix|subscription|", "netflix|buy|", "hbo|addon|x"])).toBe("Season 2 is now available: Netflix (subscription, buy), a new service (add-on).");
    expect(available(["netflix|buy|"])).toBe("Season 2 is now available: Netflix (buy).");
    expect(available([])).toBe("suppressed:superseded");
    expect(available(["max|addon|x"])).toBe("suppressed:superseded");
    expect(available(["max|addon|x"], { aliases: [{ old: "hbo", new: "max" }] })).toBe("Season 2 is now available: HBO Max (add-on).");
    expect(available(["netflix|buy|"], { motn: { offers: null, matched: false, seq: 1 } })).toBe("suppressed:match_corrected");
  });

  it("the fallback after the premiere alert (P4-38)", () => {
    const now = PREMIERE + HOUR;
    const airing = (premiereAlerts: Facts["premiereAlerts"], payload = {}) =>
      said("season_airing", { ...dated, now, premiereAlerts, payload: { ...dated.payload, startedAt: PREMIERE, ...payload } });
    expect(airing([])).toBe("Season 2 premiered January 20 on HBO.");
    expect(airing([{ state: "apns_accepted", date: "2027-01-20" }])).toBe("suppressed:premiere_accepted");
    for (const state of ["pending", "submitting"]) expect(airing([{ state, date: "2027-01-20" }])).toBe(`wait:${5 * MINUTE}`);
    for (const state of ["apns_ambiguous", "apns_rejected", "expired", "suppressed"]) expect(airing([{ state, date: "2027-01-20" }])).toMatch(/premiered/);
    expect(airing([{ state: "apns_accepted", date: "2027-01-13" }])).toMatch(/premiered/);
    expect(airing([{ state: "apns_accepted", date: "2027-01-13" }], { earlierDates: ["2027-01-13"] })).toBe("suppressed:premiere_accepted");
  });

  it("the end, only if it still is one", () => {
    const ended = { tv: { snapshot: snapshot([[1, "2020-01-01"]], { status: "Ended", derived: { kind: "ended" } }), seq: 1, validatedAt: NOW } };
    expect(said("series_ended", ended)).toBe("This series has ended.");
    expect(said("series_ended")).toBe("suppressed:superseded");
  });
});

describe("premieres", () => {
  it.each([
    [151, `wait:${31 * MINUTE}`], [150, "two"], [120, "two"], [90, "two"], [89, "plain"], [1, "plain"], [0, "expired:expired"],
  ])("%d minutes before (P4-19, P4-39)", (minutes, expected) => {
    const text = said("season_premiering", { ...dated, now: PREMIERE - minutes * MINUTE });
    expect(text).toBe({ two: "Season 2 premieres in two hours! January 20 at 9:00 PM EST on HBO.", plain: "Season 2 premieres January 20 at 9:00 PM EST on HBO." }[expected] ?? expected);
  });

  it("a later time takes the expiry along, another date ends it", () => {
    const now = PREMIERE - 2 * HOUR;
    const at = PREMIERE + 2.5 * HOUR;
    expect(decide(facts("season_premiering", { ...dated, now, seasons: [[2, "2027-01-20", at]] }))).toEqual({ do: "wait", until: at - 2 * HOUR, expiresAt: at });
    expect(said("season_premiering", { ...dated, now, seasons: [[2, "2027-01-27", at + 7 * DAY]] })).toBe("suppressed:superseded");
  });

  it("with a date only, says today where it is that day all over the country (P4-40)", () => {
    const now = Date.parse("2027-01-20T12:00:00Z");
    const only = (country: string | null) => said("season_premiering", { now, seasons: [[2, "2027-01-20"]], payload: { premiereDate: "2027-01-20" }, installation: { country } });
    expect(only("US")).toBe("Season 2 premieres today, January 20, on HBO!");
    for (const country of ["NZ", "RU", null]) expect(only(country)).toBe("Season 2 premieres January 20 on HBO.");
  });
});

describe("after a restore (§7.1, P4-37, P4-86)", () => {
  const restoredAt = NOW - 30 * MINUTE;
  it("news from before stays in the app, later news and premieres don't", () => {
    expect(said("season_announced", { settings: { restoredAt } })).toBe("suppressed:before_restore");
    expect(said("season_announced", { settings: { restoredAt }, payload: { newsSince: restoredAt } })).toMatch(/announced/);
    expect(said("season_premiering", { ...dated, now: PREMIERE - 2 * HOUR, settings: { restoredAt: PREMIERE - HOUR * 3 / 2 } })).toMatch(/two hours/);
  });
  it("availability goes by the reply before the one that found it", () => {
    const motn = (previousCheckAt: number | null, newsSince = NOW - DAY) => said("season_available", {
      settings: { restoredAt }, delivery: { country: "US" }, motn: { offers: ["netflix|buy|"], matched: true, seq: 1 },
      payload: { newsSince, previousCheckAt, offers: [{ service: "netflix", type: "buy" }] } });
    expect(motn(restoredAt + 1)).toMatch(/available/);
    expect(motn(restoredAt - 1)).toBe("suppressed:before_restore");
    expect(motn(null)).toBe("suppressed:before_restore");
    // Without an earlier reply newsSince is the premiere. After the restore, it can't be a repeat.
    expect(motn(null, restoredAt + 1)).toMatch(/available/);
  });
});

describe("text", () => {
  const message = (name: string) => messageFor({
    kind: "season_scheduled", show: snapshot([[2, "2028-03-01"]], { name }), season: 2, seasons: [], premiere: { date: "2028-03-01", at: null }, offers: [], names: new Map(), country: "US", now: NOW });
  it("has the year when it is far away", () => expect(message("x").body).toBe("Season 2 premieres March 1, 2028 on HBO."));
  it("stays under 4,096 bytes with any name, and is whole characters (P4-69)", () => {
    for (const name of ["👨‍👩‍👧‍👦".repeat(400), "مسلسل طويل ".repeat(400), "a\u0000b\nc", "x".repeat(9000)]) {
      const json = payloadFor(message(name), 1, { epoch: 1, seq: 1 });
      expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(4096);
      const { title } = JSON.parse(json).aps.alert as { title: string };
      expect(title).not.toMatch(/\p{Cc}/u);
      expect(title.isWellFormed()).toBe(true);
      if (name.startsWith("👨")) expect(title.replaceAll("👨‍👩‍👧‍👦", "")).toMatch(/^…?$/);
    }
  });
  it("names three services at most", () => {
    const offers = ["a", "b", "c", "d", "e"].map((service) => ({ service, type: "free" }));
    const names = new Map(offers.map((o) => [o.service, o.service.toUpperCase()]));
    expect(messageFor({ kind: "season_new_option", show: snapshot([]), season: 2, seasons: [], premiere: null, offers, names, country: "US", now: NOW }).body)
      .toBe("New way to watch Season 2: A (free), B (free), C (free) and 2 more.");
  });
  it("leaves out a time that falls on another day there", () => {
    const at = Date.parse("2027-01-21T06:00:00Z"); // 1 AM on the 21st, listed for the 20th
    expect(said("season_premiering", { now: at - 2 * HOUR, seasons: [[2, "2027-01-20", at]], payload: { premiereDate: "2027-01-20", premiereAt: at } }))
      .toBe("Season 2 premieres January 20 on HBO.");
  });
  it("without the broadcaster's time zone gives the date, never just \"in two hours\"", () => {
    const tv = (broadcaster: object | null) => ({ tv: { snapshot: snapshot([[2, "2027-01-20", PREMIERE]], { broadcaster: broadcaster as never }), seq: 1, validatedAt: NOW } });
    const text = (b: object | null) => said("season_premiering", { ...dated, now: PREMIERE - 2 * HOUR, ...tv(b) });
    expect(text({ kind: "web", id: 1, name: "Netflix", country: null, timezone: null })).toBe("Season 2 premieres January 20 on Netflix.");
    expect(text({ kind: "web", id: 1, name: "Netflix", country: null, timezone: "Mars/Base" })).toBe("Season 2 premieres January 20 on Netflix.");
    expect(text(null)).toBe("Season 2 premieres January 20.");
  });
  it("tells an add-on from a subscription to the service itself (B4)", () => {
    const text = (offers: { service: string; type: string; addon?: string }[]) => messageFor({
      kind: "season_available", show: snapshot([]), season: 2, seasons: [], premiere: null, offers, names: new Map([["prime", "Prime Video"]]), country: "US", now: NOW }).body;
    const own = { service: "prime", type: "subscription" };
    const addon = { service: "prime", type: "subscription", addon: "hbomax" };
    expect(text([own])).toBe("Season 2 is now available: Prime Video (subscription).");
    expect(text([addon])).toBe("Season 2 is now available: Prime Video (add-on).");
    expect(text([own, addon, { ...addon, type: "addon", addon: "starz" }])).toBe("Season 2 is now available: Prime Video (subscription, add-on).");
  });
  it("keeps the whole notification under the limit when the body is too large as well", () => {
    const big = "e\u0301".repeat(3000);
    for (const m of [{ title: "x", body: big }, { title: big, body: big }, { title: "e" + "\u0301".repeat(5000), body: "ok" }]) {
      const json = payloadFor(m, 1, { epoch: 1, seq: 1 });
      expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(4096);
      const { title, body } = (JSON.parse(json) as { aps: { alert: { title: string; body: string } } }).aps.alert;
      expect(body).not.toBe("");
      expect(title + body).not.toMatch(/e(?!\u0301)(?=e)/); // no character cut in half
    }
  });
});
