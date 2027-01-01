// MotN HTTP client (#26 §4.1, §4.2). It reads one global lookup as a stream,
// keeps each matched season's offers and its first episode's, and refuses a
// reply that is damaged, cut short or over a limit. Such a reply is a failure,
// never a sign that something isn't available.

import type { Fetcher } from "../tvmaze/client";
import { Framer } from "./frame";
import { matchSeason, yearsOf, type SeasonEvidence, type EpisodeEvidence, type TvSeason } from "./match";

const BASE = "https://api.movieofthenight.com/v4";
const USER_AGENT = "NextSeason-server (+https://github.com/Trial-by-Fyre/NextSeason)";
const TIMEOUT_MS = 60_000;
export const REPLY_LIMIT = 400_000_000;

/** Offers by country (upper case): "service|type|addon", sorted. Links, prices,
 *  quality and languages are left out, so they can't cause events (§4.3). */
export type Offers = Record<string, string[]>;

export interface MotnSeason {
  title: string;
  years: [number, number] | null;
  offers: Offers;
  match: {
    season: number;
    by: SeasonEvidence;
    /** Null when episode 1 can't be identified: availability is unknown. */
    first: { title: string; by: EpisodeEvidence; offers: Offers } | null;
  } | null;
}

export interface MotnShow {
  id: string;
  imdb: string | null;
  firstAirYear: number | null;
  isSeries: boolean;
  seasons: MotnSeason[];
  /** Countries the reply mentions at any level. One that is missing says nothing (§4.5). */
  countries: string[];
}

/** `name`: what MotN calls it for people, if it says. */
export interface MotnService { id: string; name: string | null }

export interface QuotaHeaders { granted: number | null; used: number | null; resetAt: number | null }

export type MotnResult<T> = { quota: QuotaHeaders | null } & (
  | { ok: true; value: T }
  /** provider: MotN is in trouble. stop: the key or plan was refused. show: only this reply is unusable. */
  | { ok: false; scope: "provider" | "stop" | "show"; code: string; retryAfterMs?: number }
);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Exactly one non-negative integer, or nothing. */
export function readQuota(headers: Headers): QuotaHeaders {
  const integer = (name: string) => {
    const raw = headers.get(name);
    return raw !== null && /^\d{1,9}$/.test(raw.trim()) ? Number(raw) : null;
  };
  const reset = headers.get("x-quota-reset");
  const at = reset !== null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(reset.trim()) ? Date.parse(reset.trim()) : NaN;
  return { granted: integer("x-quota-granted"), used: integer("x-quota-used"), resetAt: Number.isFinite(at) ? at : null };
}

class Unusable extends Error {
  override name = "Unusable";
}

function readOffers(raw: unknown): Offers {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) throw new Unusable("offers");
  const out: Offers = {};
  for (const [country, list] of Object.entries(raw)) {
    if (!/^[a-z]{2}$/.test(country) || !Array.isArray(list)) throw new Unusable("offers");
    const keys = new Set<string>();
    for (const offer of list as unknown[]) {
      const service = isObject(offer) && isObject(offer.service) ? offer.service.id : null;
      const type = isObject(offer) ? offer.type : null;
      const addon = isObject(offer) && isObject(offer.addon) ? offer.addon.id : "";
      for (const part of [service, type, addon]) {
        if (typeof part !== "string" || !/^[\w.+-]{0,80}$/.test(part)) throw new Unusable("offers");
      }
      if (!service || !type) throw new Unusable("offers");
      keys.add(`${service}|${type}|${addon}`);
    }
    if (keys.size) out[country.toUpperCase()] = [...keys].sort();
  }
  return out;
}

/** Builds the show piece by piece. */
export class ShowReader {
  private readonly fields = new Map<string, unknown>();
  private readonly seasons: MotnSeason[] = [];
  private readonly countries = new Set<string>();

  constructor(private tv: TvSeason[], private manual: Record<string, number> = {}) {}

  value = (key: string, value: unknown): void => {
    if (key === "seasons") this.season(value);
    else if (key === "streamingOptions") for (const c of Object.keys(readOffers(value))) this.countries.add(c);
    else if (["id", "imdbId", "firstAirYear", "showType"].includes(key)) this.fields.set(key, value);
  };

  private season(raw: unknown): void {
    if (!isObject(raw) || typeof raw.title !== "string") throw new Unusable("season");
    const list = raw.episodes === undefined ? [] : raw.episodes;
    if (!Array.isArray(list) || !list.every((e) => isObject(e))) throw new Unusable("episodes");
    const episodes = list as Record<string, unknown>[];
    const titles = episodes.map((e) => (typeof e.title === "string" ? e.title : ""));
    const years = yearsOf(raw.firstAirYear, raw.lastAirYear, episodes.map((e) => e.airYear));
    const offers = readOffers(raw.streamingOptions);
    for (const c of Object.keys(offers)) this.countries.add(c);
    const found = matchSeason({ title: raw.title, years, episodes: titles }, this.tv, this.manual);
    this.seasons.push({
      title: raw.title, years, offers,
      match: found && {
        season: found.season, by: found.by,
        first: found.first && {
          title: titles[found.first.index]!, by: found.first.by,
          offers: readOffers(episodes[found.first.index]!.streamingOptions),
        },
      },
    });
  }

  show(): MotnShow {
    const id = this.fields.get("id");
    if (typeof id !== "string" || id === "") throw new Unusable("id");
    const imdb = this.fields.get("imdbId");
    const year = this.fields.get("firstAirYear");
    // Two that claim one TVMaze season: neither can be trusted, unless the
    // owner chose one.
    const claims = new Map<number, MotnSeason[]>();
    for (const s of this.seasons) if (s.match) claims.set(s.match.season, [...(claims.get(s.match.season) ?? []), s]);
    for (const list of claims.values()) {
      const manual = list.filter((s) => s.match!.by === "manual");
      if (list.length > 1) for (const s of list) if (manual.length !== 1 || s !== manual[0]) s.match = null;
    }
    return {
      id, imdb: typeof imdb === "string" && imdb !== "" ? imdb : null,
      firstAirYear: typeof year === "number" && year >= 1900 ? year : null,
      isSeries: this.fields.get("showType") === "series",
      seasons: this.seasons, countries: [...this.countries].sort(),
    };
  }
}

async function request<T>(
  fetcher: Fetcher, key: string, path: string, read: (body: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<MotnResult<T>> {
  let quota: QuotaHeaders | null = null;
  try {
    const response = await fetcher(`${BASE}${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", "X-API-Key": key },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    quota = readQuota(response.headers);
    if (response.status !== 200) {
      await response.body?.cancel();
      const code = `http_${response.status}`;
      if (response.status === 401 || response.status === 403) return { ok: false, scope: "stop", code, quota };
      if (response.status === 429 || response.status >= 500) {
        const after = Number(response.headers.get("retry-after"));
        return { ok: false, scope: "provider", code, quota, ...(after > 0 ? { retryAfterMs: Math.min(after, 86_400) * 1000 } : {}) };
      }
      return { ok: false, scope: "show", code: response.status === 404 ? "not_found" : code, quota };
    }
    if (!response.body) return { ok: false, scope: "show", code: "incomplete", quota };
    return { ok: true, value: await read(response.body), quota };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TooLarge") return { ok: false, scope: "show", code: "too_large", quota };
    if (["FrameError", "SyntaxError", "Unusable"].includes(name) || (error instanceof TypeError && /decod|utf/i.test(error.message))) {
      return { ok: false, scope: "show", code: "incomplete", quota };
    }
    return { ok: false, scope: "provider", code: name === "TimeoutError" ? "timeout" : "network", quota };
  }
}

class TooLarge extends Error {
  override name = "TooLarge";
}

async function chunks(body: ReadableStream<Uint8Array>, limit: number, use: (bytes: Uint8Array) => void): Promise<void> {
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > limit) throw new TooLarge();
      use(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

/** `id`: an IMDb ID, or a MotN ID the owner recorded. Costs one unit, for all
 *  countries at once. */
export function fetchShow(
  fetcher: Fetcher, key: string, id: string, tv: TvSeason[], manual: Record<string, number> = {}, limit = REPLY_LIMIT,
): Promise<MotnResult<MotnShow>> {
  return request(fetcher, key, `/shows/${encodeURIComponent(id)}?series_granularity=episode`, async (body) => {
    const reader = new ShowReader(tv, manual);
    const framer = new Framer(reader.value);
    await chunks(body, limit, (bytes) => framer.push(bytes));
    framer.finish();
    return reader.show();
  });
}

/** Every country's services. One unit for all countries. */
export function fetchServices(fetcher: Fetcher, key: string): Promise<MotnResult<Record<string, MotnService[]>>> {
  return request(fetcher, key, "/countries", async (body) => {
    const raw: Record<string, unknown> = {};
    const framer = new Framer((country, value) => { raw[country] = value; });
    await chunks(body, 20_000_000, (bytes) => framer.push(bytes));
    framer.finish();
    if (Object.keys(raw).length === 0) throw new Unusable("countries");
    const out: Record<string, MotnService[]> = {};
    for (const [country, entry] of Object.entries(raw)) {
      if (!/^[a-z]{2}$/.test(country) || !isObject(entry) || !Array.isArray(entry.services)) throw new Unusable("countries");
      out[country.toUpperCase()] = (entry.services as unknown[]).map((s) => {
        if (!isObject(s) || typeof s.id !== "string" || s.id === "") throw new Unusable("countries");
        return { id: s.id, name: typeof s.name === "string" && s.name.trim() !== "" ? s.name.trim().slice(0, 60) : null };
      });
    }
    return out;
  });
}
