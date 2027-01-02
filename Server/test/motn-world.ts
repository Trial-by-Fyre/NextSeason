// A MotN account for tests: a billing period far from its ends, owner requests,
// and a fake MotN with quota headers beside a fake TVMaze episode list.

import { monthlyPeriod } from "../src/quota";
import { runOwnerRequests } from "../src/security/owner-requests";
import type { MotnDeps } from "../src/motn/run";
import { apiEnv } from "./api";
import { db, journal, setFlag } from "./helpers";
import { runSqlFile } from "./sqlfiles";

const DAY = 86_400_000;

/** A billing day that keeps today at least five days from both ends. */
export const anchorDay = (() => {
  for (let day = 1; day <= 28; day++) {
    const p = monthlyPeriod(Date.now(), day);
    if (Date.now() - p.startsAt > 5 * DAY && p.endsAt - Date.now() > 12 * DAY) return day;
  }
  throw new Error("no day fits");
})();
export const period = () => monthlyPeriod(Date.now(), anchorDay);

export async function owner(action: string, subject: string, args: object = {}, requestId: string = crypto.randomUUID()) {
  await runSqlFile(journal(), "owner-request.sql", { request_id: requestId, op_id: crypto.randomUUID(), action, subject, args_json: JSON.stringify(args) });
  await runOwnerRequests(apiEnv());
  const row = await journal().prepare(`SELECT state, result_json FROM owner_requests WHERE request_id = ?`).bind(requestId)
    .first<{ state: string; result_json: string | null }>();
  const reason = (JSON.parse(row!.result_json ?? "{}") as { reason?: string }).reason;
  return reason ? `${row!.state}: ${reason}` : row!.state;
}
export const bucket = () => db().prepare(`SELECT * FROM quota_buckets WHERE provider = 'motn' AND period_key = ?`).bind(period().key).first<Record<string, number | null>>();
export const checkpoint = () => journal().prepare(`SELECT * FROM quota_checkpoints WHERE provider = 'motn' AND period_key = ?`).bind(period().key).first<Record<string, number>>();
export const state = () => db().prepare(`SELECT * FROM provider_state WHERE provider = 'motn'`).first<Record<string, unknown>>();
export const switchMotn = (on: boolean) => owner("config_set", "config:motn_enabled", { value: on ? "1" : "0" }).then(async (r) => {
  await setFlag("schema_version", "6"); // clears the flag cache
  return r;
});
/** The account, taken over with the dashboard showing `used`, and switched on. */
export async function activate(used = 0, args: object = { first: true }) {
  await setFlag("motn_cycle_anchor_day", String(anchorDay));
  const result = await owner("motn_activated", "provider:motn", { periodKey: period().key, used, ...args });
  return result === "done" ? switchMotn(true) : result;
}

type Offer = [service: string, type?: string];
export interface FakeSeason { title: string; year: number; offers: Record<string, Offer[]>; episodes?: string[]; first?: Record<string, Offer[]> }

export class FakeMotn {
  calls: string[] = [];
  used = 0;
  headers: Record<string, string | null> = {};
  status = 200;
  shows = new Map<string, { id: string; imdb: string; year: number; seasons: FakeSeason[]; listed?: string[]; type?: string; pad?: number }>();
  /** Display names, where MotN gives one. */
  names: Record<string, string> = {};
  services: Record<string, string[]> = { us: ["netflix", "apple", "hulu"], jp: ["netflix"] };
  episodes = new Map<number, [season: number, number: number, name: string, airdate: string][]>();
  onCall?: (path: string) => Promise<void>;

  get lookups() { return this.calls.filter((c) => c.startsWith("/v4/shows/")).map((c) => c.split("/")[3]!); }

  private readonly offers = (o: Record<string, Offer[]>) => Object.fromEntries(Object.entries(o).map(([c, list]) => [c, list.map(([id, type = "subscription"]) => ({ service: { id }, type }))]));

  deps: MotnDeps = {
    now: () => Date.now(),
    fetcher: async (url) => {
      const { host, pathname } = new URL(url);
      if (host === "api.tvmaze.com") {
        const list = this.episodes.get(Number(pathname.split("/")[2]));
        return list ? Response.json(list.map(([season, number, name, airdate]) => ({ season, number, name, airdate }))) : new Response("{}", { status: 503 });
      }
      this.calls.push(pathname);
      await this.onCall?.(pathname);
      const show = this.shows.get(pathname.split("/")[3] ?? "");
      const found = pathname === "/v4/countries" || show;
      if (found) this.used++;
      const base: Record<string, string | null> = { "x-quota-granted": "1000", "x-quota-used": String(this.used), "x-quota-reset": new Date(period().endsAt).toISOString(), ...this.headers };
      const headers = Object.fromEntries(Object.entries(base).filter((h): h is [string, string] => h[1] !== null));
      if (this.status !== 200) return new Response("{}", { status: this.status });
      if (!found) return new Response("{}", { status: 404, headers });
      if (!show) return Response.json(Object.fromEntries(Object.entries(this.services).map(([c, ids]) => [c, { countryCode: c, services: ids.map((id) => ({ id, ...(this.names[id] ? { name: this.names[id] } : {}) })) }])), { headers });
      return Response.json({
        showType: show.type ?? "series", id: show.id, imdbId: show.imdb, firstAirYear: show.year,
        streamingOptions: this.offers(Object.fromEntries((show.listed ?? []).map((c) => [c, [["other"]]]))), ...(show.pad ? { pad: "x".repeat(show.pad) } : {}),
        seasons: show.seasons.map((s) => ({
          title: s.title, firstAirYear: s.year, lastAirYear: s.year, streamingOptions: this.offers(s.offers),
          episodes: (s.episodes ?? ["Opening"]).map((title, i) => ({ title, airYear: s.year, streamingOptions: this.offers(i === 0 ? s.first ?? s.offers : s.offers) })),
        })),
      }, { headers });
    },
  };
}
