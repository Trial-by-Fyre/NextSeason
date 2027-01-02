// TVMaze HTTP client (#26 §2.3, §3.2). It validates a response completely
// before anything else sees it. A missing `seasons` array is incomplete, never
// an empty list.

const BASE = "https://api.tvmaze.com";
const USER_AGENT = "NextSeason-server (+https://github.com/Trial-by-Fyre/NextSeason)";
const TIMEOUT_MS = 15_000;
const DETAIL_LIMIT = 5_000_000;
const INDEX_LIMIT = 10_000_000;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const STATUSES = ["Running", "Ended", "To Be Determined", "In Development"] as const;
export type ShowStatus = (typeof STATUSES)[number];

export interface FirstEpisode {
  date: string;
  /** Epoch ms. Null when TVMaze lists no time: `airstamp` is filled in even
   *  then, so only `airtime` shows whether the time is real. */
  at: number | null;
}

export interface ShowDetail {
  id: number;
  updated: number;
  name: string;
  status: ShowStatus;
  broadcaster: { name: string; country: string | null; timezone?: string } | null;
  imdb: string | null;
  seasons: { number: number; premiereDate: string | null; endDate: string | null }[];
  nextEpisode: { season: number | null; number: number | null; airdate: string | null; at: number | null } | null;
}

/** provider: TVMaze itself is in trouble. show: only this show's answer is unusable. */
export type Failure =
  | { ok: false; scope: "provider"; code: string; retryAfterMs?: number }
  | { ok: false; scope: "show"; code: "not_found" | "identity" | "incomplete" | "too_large" | `http_${number}` };
export type Result<T> = { ok: true; value: T } | Failure;

export type IndexPeriod = "day" | "week" | "month" | "all";

const incomplete = { ok: false, scope: "show", code: "incomplete" } as const;

async function readLimited(response: Response, limit: number): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function retryAfter(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 24 * 3_600_000) : undefined;
}

async function getJson(fetcher: Fetcher, path: string, limit: number): Promise<Result<unknown>> {
  try {
    const response = await fetcher(`${BASE}${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      // A merged show may redirect to another ID. The server never follows it.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 429 || response.status >= 500) {
        const after = retryAfter(response);
        return { ok: false, scope: "provider", code: `http_${response.status}`, ...(after ? { retryAfterMs: after } : {}) };
      }
      if (response.status === 404) return { ok: false, scope: "show", code: "not_found" };
      if (response.status >= 300 && response.status < 400) return { ok: false, scope: "show", code: "identity" };
      return { ok: false, scope: "show", code: `http_${response.status}` };
    }
    const text = await readLimited(response, limit);
    if (text === null) return { ok: false, scope: "show", code: "too_large" };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return incomplete;
    }
  } catch (error) {
    // Undecodable bytes are this answer's fault; everything else is transport.
    if (error instanceof TypeError && /decod|utf/i.test(error.message)) return incomplete;
    return { ok: false, scope: "provider", code: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network" };
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** undefined: not a date TVMaze would send. */
export function parseDate(v: unknown): string | null | undefined {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(v) ? v : undefined;
}

function parseTime(episode: Record<string, unknown>): number | null {
  if (typeof episode.airtime !== "string" || episode.airtime === "" || typeof episode.airstamp !== "string") return null;
  const ms = Date.parse(episode.airstamp);
  return Number.isFinite(ms) ? ms : null;
}

const integerOrNull = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);

function broadcasterOf(raw: Record<string, unknown>): ShowDetail["broadcaster"] {
  // Network first, then streaming, name and country from the same one (as the app does).
  for (const source of [raw.network, raw.webChannel]) {
    if (isObject(source) && typeof source.name === "string") {
      const country = isObject(source.country) && typeof source.country.name === "string" ? source.country.name : null;
      const timezone = isObject(source.country) && typeof source.country.timezone === "string" ? source.country.timezone : undefined;
      return { name: source.name, country, ...(timezone ? { timezone } : {}) };
    }
  }
  return null;
}

export function parseDetail(raw: unknown, id: number): Result<ShowDetail> {
  if (!isObject(raw) || !Number.isSafeInteger(raw.id)) return incomplete;
  if (raw.id !== id) return { ok: false, scope: "show", code: "identity" };
  const { updated, name, status, _embedded: embedded } = raw;
  if (!Number.isSafeInteger(updated) || typeof name !== "string") return incomplete;
  if (!STATUSES.includes(status as ShowStatus)) return incomplete;
  if (!isObject(embedded) || !Array.isArray(embedded.seasons)) return incomplete;

  const seasons = new Map<number, ShowDetail["seasons"][number]>();
  for (const row of embedded.seasons as unknown[]) {
    if (!isObject(row) || !Number.isSafeInteger(row.number)) return incomplete;
    const premiereDate = parseDate(row.premiereDate);
    const endDate = parseDate(row.endDate);
    if (premiereDate === undefined || endDate === undefined) return incomplete;
    const number = row.number as number;
    if (number < 1) continue; // specials never count as a season
    if (seasons.has(number)) return incomplete; // two rows for one season: can't tell which is right
    seasons.set(number, { number, premiereDate, endDate });
  }

  let nextEpisode: ShowDetail["nextEpisode"] = null;
  const next = embedded.nextepisode;
  if (next !== undefined && next !== null) {
    if (!isObject(next)) return incomplete;
    const airdate = parseDate(next.airdate);
    if (airdate === undefined) return incomplete;
    nextEpisode = { season: integerOrNull(next.season), number: integerOrNull(next.number), airdate, at: parseTime(next) };
  }
  const imdb = isObject(raw.externals) && typeof raw.externals.imdb === "string" && raw.externals.imdb !== "" ? raw.externals.imdb : null;
  return {
    ok: true,
    value: {
      id, updated: updated as number, name, status: status as ShowStatus, broadcaster: broadcasterOf(raw), imdb,
      seasons: [...seasons.values()].sort((a, b) => a.number - b.number), nextEpisode,
    },
  };
}

export async function fetchDetail(fetcher: Fetcher, id: number): Promise<Result<ShowDetail>> {
  const raw = await getJson(fetcher, `/shows/${id}?embed[]=seasons&embed[]=nextepisode`, DETAIL_LIMIT);
  return raw.ok ? parseDetail(raw.value, id) : raw;
}

/** The season's first episode, or null when TVMaze doesn't list one (404). */
export async function fetchFirstEpisode(fetcher: Fetcher, id: number, season: number): Promise<Result<FirstEpisode | null>> {
  const raw = await getJson(fetcher, `/shows/${id}/episodebynumber?season=${season}&number=1`, DETAIL_LIMIT);
  if (!raw.ok) return raw.scope === "show" && raw.code === "not_found" ? { ok: true, value: null } : raw;
  const e = raw.value;
  if (!isObject(e) || e.season !== season || e.number !== 1) return incomplete;
  const date = parseDate(e.airdate);
  if (date === undefined) return incomplete;
  return { ok: true, value: date === null ? null : { date, at: parseTime(e) } };
}

export interface Episode { season: number; number: number | null; name: string; airdate: string | null }

/** Every regular episode, to match MotN's seasons with (#26 §4.2). */
export async function fetchEpisodes(fetcher: Fetcher, id: number): Promise<Result<Episode[]>> {
  const raw = await getJson(fetcher, `/shows/${id}/episodes`, INDEX_LIMIT);
  if (!raw.ok) return raw;
  if (!Array.isArray(raw.value)) return incomplete;
  const episodes: Episode[] = [];
  for (const e of raw.value as unknown[]) {
    if (!isObject(e) || !Number.isSafeInteger(e.season)) return incomplete;
    const airdate = parseDate(e.airdate);
    if (airdate === undefined) return incomplete;
    episodes.push({ season: e.season as number, number: integerOrNull(e.number), name: typeof e.name === "string" ? e.name : "", airdate });
  }
  return { ok: true, value: episodes };
}

/** Show ID → last update, in Unix seconds. */
export async function fetchIndex(fetcher: Fetcher, period: IndexPeriod): Promise<Result<Map<number, number>>> {
  const raw = await getJson(fetcher, period === "all" ? "/updates/shows" : `/updates/shows?since=${period}`, INDEX_LIMIT);
  if (!raw.ok) return raw;
  // A quiet period may be an empty array in PHP-style JSON.
  if (Array.isArray(raw.value) && raw.value.length === 0 && period !== "all") return { ok: true, value: new Map() };
  if (!isObject(raw.value)) return incomplete;
  const index = new Map<number, number>();
  for (const [key, value] of Object.entries(raw.value)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(value)) return incomplete;
    index.set(id, value as number);
  }
  return { ok: true, value: index };
}
