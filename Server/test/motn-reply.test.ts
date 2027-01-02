// Reading MotN's replies and matching its seasons (#26 §4.1, §4.2).

import { describe, expect, it } from "vitest";
import { fetchServices, fetchShow, readQuota } from "../src/motn/client";
import { Framer } from "../src/motn/frame";
import { findFirstEpisode, matchSeason, normalizeTitle, seasonNumber, similarity, tvSeasons, yearsOf, type TvSeason } from "../src/motn/match";

const encoder = new TextEncoder();

/** What the framer makes of `text`, cut into chunks; "error" if refused. */
function frame(text: string | Uint8Array, cut: (length: number) => number[] = () => [], maxPiece?: number): unknown {
  const bytes = typeof text === "string" ? encoder.encode(text) : text;
  const out: Record<string, unknown> = {};
  const framer = new Framer((key, value) => {
    if (key === "seasons") (out.seasons ??= [] as unknown[]) && (out.seasons as unknown[]).push(value);
    else out[key] = value;
  }, maxPiece);
  try {
    let from = 0;
    for (const to of [...cut(bytes.length), bytes.length]) {
      framer.push(bytes.slice(from, to));
      from = to;
    }
    framer.finish();
    return out;
  } catch {
    return "error";
  }
}
/** The same by JSON.parse. Repeated keys are refused by the framer only. */
function parsed(text: string): unknown {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return "error";
    if ("seasons" in value) {
      if (!Array.isArray(value.seasons) || value.seasons.some((s: unknown) => s === null || typeof s !== "object" || Array.isArray(s))) return "error";
      if (value.seasons.length === 0) delete value.seasons;
    }
    return value;
  } catch {
    return "error";
  }
}
let seed = 7;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

const SAMPLES = [
  `{"id":"6","title":"Señor \\"Ünï\\\\ \u{1F600} ][}{","n":-1.5e3,"t":true,"z":null,"seasons":[{"title":"Season 1","x":{"a":[1,"]"]}},{"title":"é"}],"after":[1,{"b":"}"}]}`,
  ` { "seasons" : [ ] , "a" : { } , "b" : 0 } `,
  `{}`,
];

describe("splitting large replies (P3-55, P3-96)", () => {
  it("reads any chunking, also inside UTF-8 characters, with seasons in any place", () => {
    for (const sample of SAMPLES) {
      const want = parsed(sample);
      expect(frame(sample)).toEqual(want);
      const size = encoder.encode(sample).length;
      for (let at = 1; at < size; at++) expect(frame(sample, () => [at]), `cut at ${at}`).toEqual(want);
      expect(frame(sample, (n) => Array.from({ length: n - 1 }, (_, i) => i + 1))).toEqual(want);
    }
  });

  it("refuses repeated keys anywhere, also written differently (ChatGPT's review)", () => {
    const season = (inner: string) => `{"id":"6","seasons":[{"title":"Season 1",${inner}}]}`;
    expect(frame(season(`"a":{"x":1},"b":{"x":":"},"c":[{"x":{}},{"x":null}],"__proto__":{"d":1}`))).not.toBe("error");
    for (const inner of [
      `"title":"Season 2"`, `"firstAirYear":2020,"firstAirYear":2021`, `"streamingOptions":{"us":[],"us":[]}`,
      `"episodes":[{"title":"One","title":"Two"}]`, `"episodes":[{"title":"One","t\\u0069tle":"Two"}]`,
      `"streamingOptions":{"us":[{"service":{"id":"a","id":"b"},"type":"buy"}]}`, `"__proto__":1,"__proto__":2`,
    ]) expect(frame(season(inner)), inner).toBe("error");
    expect(frame(`{"streamingOptions":{"us":[],"us":[]}}`)).toBe("error");
  });

  it("agrees with JSON.parse on damaged documents, wherever the damage is", () => {
    let refused = 0;
    for (let i = 0; i < 3000; i++) {
      const sample = SAMPLES[random(2)]!;
      const at = random(sample.length);
      const c = `{}[]",:\\0a `[random(11)]!;
      const text = [sample.slice(0, at), sample.slice(0, at) + sample.slice(at + 1), sample.slice(0, at) + c + sample.slice(at),
        sample.slice(0, at) + c + sample.slice(at + 1)][random(4)]!;
      if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) continue; // half a character can't be encoded
      const got = frame(text);
      if (got === "error" && parsed(text) !== "error") {
        // Only a repeated key may be refused in addition.
        const keys = [...text.matchAll(/"([^"\\]*)"\s*:/g)].map((m) => m[1]);
        expect(new Set(keys).size, text).toBeLessThan(keys.length);
      } else expect(got, text).toEqual(parsed(text));
      if (got === "error") refused++;
    }
    expect(refused).toBeGreaterThan(500);
  });

  it("refuses invalid UTF-8, repeated keys, oversized pieces and data after the end", () => {
    expect(frame(new Uint8Array([...encoder.encode(`{"a":"`), 0xc3, 0x28, ...encoder.encode(`"}`)]))).toBe("error");
    expect(frame(`{"a":1,"a":2}`)).toBe("error");
    expect(frame(`{"seasons":[],"seasons":[]}`)).toBe("error");
    expect(frame(`{"a":"${"x".repeat(200)}"}`, undefined, 100)).toBe("error");
    expect(frame(`{"a":"${"x".repeat(80)}"}`, undefined, 100)).not.toBe("error");
    expect(frame(`{"a":1}{`)).toBe("error");
    expect(frame(`{"a":1`)).toBe("error");
  });
});

const tv = (number: number, years: [number, number], ...titles: string[]): TvSeason => ({ number, years, titles });
const motn = (title: string, years: [number, number] | null, ...episodes: string[]) => ({ title, years, episodes });

describe("matching seasons (P3-27, P3-86, P3-87)", () => {
  const seasons = [tv(1, [2016, 2016], "Chapter One: The Vanishing", "Two"), tv(5, [2025, 2025], "Chapter One: The Crawl", "Second")];

  it("by a plain number, if the air years overlap", () => {
    expect(matchSeason(motn("Stranger Things 5", [2025, 2025], "The Crawl"), seasons)).toEqual({ season: 5, by: "number", first: { index: 0, by: "title" } });
    expect(matchSeason(motn("Series 1", [2016, 2017]), seasons)).toMatchObject({ season: 1, first: null });
    // La Casa de Papel: MotN's season 3 is TVMaze's 5, and TVMaze's 3 aired earlier.
    expect(matchSeason(motn("Season 5", [2019, 2019], "The Crawl"), seasons)).toBeNull();
    expect(matchSeason(motn("Season 5", null, "The Crawl"), seasons)).toBeNull();
    expect(matchSeason(motn("Season 4", [2025, 2025], "The Crawl"), seasons)).toBeNull();
  });

  it("never by a year, a range, a part or as a special", () => {
    for (const title of ["Season 2026/27", "2025", "Season 2025", "Season 5/6", "Season 5 Part 2", "Volume 5", "Specials", "Season 5 Specials", "Season5"]) {
      expect(matchSeason(motn(title, [2025, 2025], "The Crawl"), seasons), title).toBeNull();
    }
    expect([seasonNumber("Season 5"), seasonNumber("Book 5"), seasonNumber("5"), seasonNumber("Season 0"), seasonNumber("Murder 1: Season 3")]).toEqual([5, null, 5, null, 3]);
  });

  it("without a number, only by a first episode title that one season has", () => {
    expect(matchSeason(motn("The Final Season", [2025, 2025], "The Crawl"), seasons)).toEqual({ season: 5, by: "title", first: { index: 0, by: "title" } });
    expect(matchSeason(motn("The Final Season", [2025, 2025], "Episode 1"), [tv(5, [2025, 2025], "Episode 1", "Episode 2")])).toBeNull();
    const twins = [tv(3, [2001, 2001], "Pilot"), tv(4, [2001, 2002], "Pilot")];
    expect(matchSeason(motn("Africa", [2001, 2001], "Pilot"), twins)).toBeNull();
    // Two seasons in one year are told apart by their titles.
    expect(matchSeason(motn("Africa", [2001, 2001], "Question of Trust"), [tv(3, [2001, 2002], "Question of Trust"), tv(4, [2002, 2002], "Back to the Beach")]))
      .toMatchObject({ season: 3 });
  });

  it("the owner's own match wins, and season 0 means never", () => {
    expect(matchSeason(motn("Season 3", [2021, 2021], "The Crawl"), seasons, { "Season 3": 5 })).toMatchObject({ season: 5, by: "manual", first: { index: 0 } });
    expect(matchSeason(motn("Season 1", [2016, 2016], "The Vanishing"), seasons, { "Season 1": 0 })).toBeNull();
  });

  it("an air year of 0 says nothing; the episodes' years do (P3-56)", () => {
    expect(yearsOf(0, 0, [0, 2025, 2026])).toEqual([2025, 2026]);
    expect(yearsOf(0, 2025, [])).toBeNull();
    expect(yearsOf(2024, 0, [])).toEqual([2024, 2024]);
  });

  it("TVMaze seasons: specials left out, years from the dates, no titles without an episode 1", () => {
    const e = (season: number, number: number | null, name: string, airdate: string | null) => ({ season, number, name, airdate });
    expect(tvSeasons([e(0, 1, "S", "2010-01-01"), e(2, 2, "B", "2021-01-08"), e(1, 2, "Y", "2020-12-30"), e(1, 1, "X", null), e(1, null, "Extra", "2023-01-01")]))
      .toEqual([tv(1, [2020, 2020], "X", "Y"), { number: 2, years: [2021, 2021], titles: [] }]);
  });
});

describe("finding episode 1 (P3-68, P3-97)", () => {
  const find = (title: string, entries: string[], others: string[] = []) => findFirstEpisode(tv(1, [2020, 2020], title, ...others), entries);

  it("normalizes punctuation, accents, articles, parts and chapter prefixes", () => {
    expect(normalizeTitle("Chapter One: The Hellfire Club")).toBe("hellfire club");
    expect(normalizeTitle("Pilot, Part Two")).toBe(normalizeTitle("Pilot (2)"));
    expect(normalizeTitle("Pilot, Part II")).toBe("pilot 2");
    expect(normalizeTitle("L’Été & Moi")).toBe("lete moi");
    expect(normalizeTitle("To You, After 2,000 Years")).toContain("2000");
    expect(normalizeTitle("Chapter One")).toBe("chapter 1");
    expect(normalizeTitle("Episode One")).toBe("episode 1");
  });

  it("by title wherever it is in the list; a special that comes first is passed over", () => {
    expect(find("The Church on Ruby Road", ["Joy to the World", "Church on Ruby Road", "Space Babies"])).toEqual({ index: 1, by: "title" });
    expect(find("Pilot", ["Pilot", "Pilot"])).toBeNull();
    expect(find("Pilot", ["Second", "Third"])).toBeNull();
  });

  it("a close title needs 80 of 100 points and a lead of 25", () => {
    expect(similarity("abcdefghij", "abcdefghXY")).toBe(80);
    expect(find("abcdefghij", ["abcdefghxy", "other"])).toEqual({ index: 0, by: "close" });
    expect(similarity("abcdefghijklmnopqrs", "abcdefghijklmnowxyz")).toBeCloseTo(78.9, 1);
    expect(find("abcdefghijklmnopqrs", ["abcdefghijklmnowxyz", "other"])).toBeNull();
    // 95 against 70 leads by 25; against 75 it doesn't.
    const t = "abcdefghijklmnopqrst";
    expect(find(t, [`${t.slice(0, 19)}z`, `${t.slice(0, 14)}zzzzzz`])).toEqual({ index: 0, by: "close" });
    expect(find(t, [`${t.slice(0, 19)}z`, `${t.slice(0, 15)}zzzzz`])).toBeNull();
    // As close to another episode of the season.
    expect(find(t, [`${t.slice(0, 19)}z`], [`${t.slice(0, 18)}yz`])).toBeNull();
    // Too short, or other numbers.
    expect(find("abcdefg", ["abcdefx"])).toBeNull();
    expect(find("The Long Goodbye Part 1", ["The Long Goodbye Part 2"])).toBeNull();
  });

  it("a generic title only inside a season, and only once", () => {
    expect(find("Episode 1", ["Episode 2", "Episode 1"])).toEqual({ index: 1, by: "generic" });
    expect(find("Real Title", ["Episode 1", "Episode 2"])).toEqual({ index: 0, by: "generic" });
    expect(find("Real Title", ["Episode 1", "Episode 1"])).toBeNull();
    expect(find("Real Title", ["Something", "Else"])).toBeNull(); // though both may have the offer (R1)
  });
});

describe("the client", () => {
  const option = (service: string, type = "subscription", addon?: string) => ({
    service: { id: service, name: service }, type, link: "https://x", quality: "uhd", price: { amount: "1" }, ...(addon ? { addon: { id: addon } } : {}),
  });
  const show = (seasons: unknown[], extra = {}) => ({ itemType: "show", showType: "series", id: "6", imdbId: "tt1", title: "T", firstAirYear: 2020, streamingOptions: {}, seasons, ...extra });
  const s1 = { title: "Season 1", firstAirYear: 2020, lastAirYear: 2020, streamingOptions: { us: [option("netflix"), option("netflix"), option("apple", "addon", "mgm")] },
    episodes: [{ title: "Pilot", airYear: 2020, streamingOptions: { us: [option("netflix")] } }] };
  const seen: { url?: string; init?: RequestInit } = {};
  const get = (reply: () => Response | Promise<Response>, limit?: number) =>
    fetchShow(async (url, init) => { Object.assign(seen, { url, init }); return reply(); }, "secret", "tt1", [tv(1, [2020, 2020], "Pilot")], {}, limit);
  const headers = { "x-quota-granted": "1000", "x-quota-used": "37", "x-quota-reset": "2027-02-01T00:00:00Z" };
  const quota = { granted: 1000, used: 37, resetAt: Date.UTC(2027, 1, 1) };

  it("one global lookup by ID; keeps only what offers are identified by", async () => {
    const result = await get(() => Response.json(show([s1]), { headers }));
    expect(seen.url).toBe("https://api.movieofthenight.com/v4/shows/tt1?series_granularity=episode");
    expect(new Headers(seen.init!.headers).get("X-API-Key")).toBe("secret");
    expect(result).toEqual({ ok: true, quota, value: {
      id: "6", imdb: "tt1", firstAirYear: 2020, isSeries: true, countries: ["US"], seasons: [{
        title: "Season 1", years: [2020, 2020], offers: { US: ["apple|addon|mgm", "netflix|subscription|"] },
        match: { season: 1, by: "number", first: { title: "Pilot", by: "title", offers: { US: ["netflix|subscription|"] } } },
      }],
    } });
  });

  it("two MotN seasons for one TVMaze season are both unmatched", async () => {
    const result = await get(() => Response.json(show([s1, { ...s1, title: "Season 1" }])));
    expect(result.ok && result.value.seasons.map((s) => s.match)).toEqual([null, null]);
  });

  it("a cut, damaged, oversized or odd reply is a failure, never an empty answer (P3-37, P3-47, P3-55)", async () => {
    const text = JSON.stringify(show([s1]));
    const bad = { ok: false, scope: "show", code: "incomplete" };
    expect(await get(() => new Response(text.slice(0, -5)))).toMatchObject(bad);
    expect(await get(() => new Response("<html>"))).toMatchObject(bad);
    expect(await get(() => Response.json(show([{ ...s1, streamingOptions: { us: "none" } }])))).toMatchObject(bad);
    expect(await get(() => Response.json(show([{ ...s1, streamingOptions: { us: [{ type: "buy" }] } }])))).toMatchObject(bad);
    expect(await get(() => Response.json(show([{ ...s1, episodes: "x" }])))).toMatchObject(bad);
    expect(await get(() => Response.json({ ...show([s1]), id: 6 }))).toMatchObject(bad);
    expect(await get(() => new Response(text), 100)).toMatchObject({ ok: false, scope: "show", code: "too_large" });
    expect(await get(() => new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode(text.slice(0, 50))); c.error(new Error("reset")); } }))))
      .toMatchObject({ ok: false, scope: "provider", code: "network" });
  });

  it("tells outages, refusals and unknown shows apart, and keeps the headers", async () => {
    const status = (code: number, h = {}) => get(() => new Response("{}", { status: code, headers: h }));
    expect(await status(404, headers)).toEqual({ ok: false, scope: "show", code: "not_found", quota });
    expect(await status(401)).toMatchObject({ scope: "stop", code: "http_401" });
    expect(await status(403)).toMatchObject({ scope: "stop" });
    expect(await status(429, { "retry-after": "90" })).toMatchObject({ scope: "provider", retryAfterMs: 90_000 });
    expect(await status(503)).toMatchObject({ scope: "provider", code: "http_503" });
    expect(await get(() => { throw new DOMException("t", "TimeoutError"); })).toMatchObject({ scope: "provider", code: "timeout", quota: null });
  });

  it("reads each header strictly (P3-95)", () => {
    const read = (h: Record<string, string>) => readQuota(new Headers(h));
    expect(read(headers)).toEqual(quota);
    expect(read({})).toEqual({ granted: null, used: null, resetAt: null });
    expect(read({ "x-quota-granted": "1e3", "x-quota-used": "-1", "x-quota-reset": "tomorrow" })).toEqual({ granted: null, used: null, resetAt: null });
    expect(read({ "x-quota-used": "37, 38", "x-quota-reset": "2027-02-01" })).toMatchObject({ used: null, resetAt: null });
  });

  it("the services list, or a failure if any of it is odd", async () => {
    const list = (body: unknown) => fetchServices(async () => Response.json(body), "k");
    expect(await list({ us: { countryCode: "us", services: [{ id: "netflix", name: "Netflix" }, { id: "hulu" }] } })).toMatchObject({ ok: true, value: { US: [{ id: "netflix", name: "Netflix" }, { id: "hulu", name: null }] } });
    for (const text of [`{"us":{"services":[]},"us":{"services":[]}}`, `{"us":{"services":[{"id":"a","id":"b"}]}}`]) {
      expect(await fetchServices(async () => new Response(text), "k")).toMatchObject({ ok: false, scope: "show" });
    }
    for (const body of [{}, [], { us: {} }, { us: { services: [{}] } }]) expect(await list(body)).toMatchObject({ ok: false, scope: "show" });
  });
});
