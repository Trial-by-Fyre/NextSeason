// Matches MotN's seasons and first episodes to TVMaze's (#26 §4.2, F3, R1).
// MotN gives neither a number nor a documented order, so list position is never
// evidence. When in doubt a season stays unmatched, which means "unknown".

import type { Episode } from "../tvmaze/client";

export interface TvSeason {
  number: number;
  /** First and last air years. Null when no episode has a date. */
  years: [number, number] | null;
  /** Titles in episode order; [0] is episode 1. */
  titles: string[];
}

export type EpisodeEvidence = "title" | "close" | "generic";
export type SeasonEvidence = "number" | "title" | "manual";
export interface Candidate {
  season: number;
  by: SeasonEvidence;
  /** Which of MotN's entries is episode 1. Null when it can't be told. */
  first: { index: number; by: EpisodeEvidence } | null;
}

/** The fixed thresholds of rule 2, tested just above and below. */
export const CLOSE_SCORE = 80;
export const CLOSE_MARGIN = 25;
const CLOSE_LENGTH = 8;

export function tvSeasons(episodes: Episode[]): TvSeason[] {
  const bySeason = new Map<number, Episode[]>();
  for (const e of episodes) {
    if (e.season < 1 || e.number === null) continue;
    bySeason.set(e.season, [...(bySeason.get(e.season) ?? []), e]);
  }
  return [...bySeason].sort(([a], [b]) => a - b).map(([number, list]) => {
    list.sort((a, b) => a.number! - b.number!);
    const years = list.flatMap((e) => (e.airdate ? [Number(e.airdate.slice(0, 4))] : []));
    return {
      number,
      years: years.length ? [Math.min(...years), Math.max(...years)] : null,
      titles: list[0]!.number === 1 ? list.map((e) => e.name) : [],
    };
  });
}

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const ROMAN = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

/** "Chapter One: The Hellfire Club" → "hellfire club"; "Pilot, Part Two" and
 *  "Pilot (2)" → "pilot 2". */
export function normalizeTitle(title: string): string {
  let words = title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/^\s*chapter\s+[\p{L}\p{N}-]+\s*:\s*(?=\S)/u, "")
    .replace(/&/g, " and ").replace(/['’]|(?<=\d),(?=\d{3})/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ");
  words = words.map((w, i) => {
    const part = ["part", "pt"].includes(words[i - 1] ?? "");
    const n = part || words[i - 1] === "episode" || words[i - 1] === "chapter" ? WORDS.indexOf(w) : -1;
    if (n > 0) return String(n);
    return part && ROMAN.indexOf(w) > 0 ? String(ROMAN.indexOf(w)) : w;
  });
  return words.filter((w, i) => !["the", "a", "and"].includes(w) &&
    !(["part", "pt"].includes(w) && /^\d+$/.test(words[i + 1] ?? ""))).join(" ");
}

export function similarity(a: string, b: string): number {
  if (a === b) return 100;
  const longest = Math.max(a.length, b.length);
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return 100 - (100 * row[b.length]!) / longest;
}

const numbersIn = (s: string) => (s.match(/\d+/g) ?? []).sort().join(",");
export const isGeneric = (normalized: string) => normalized === "episode 1";

/** Which of MotN's `entries` is episode 1 of `season`. */
export function findFirstEpisode(season: TvSeason, entries: string[]): Candidate["first"] {
  const titles = entries.map(normalizeTitle);
  const wanted = normalizeTitle(season.titles[0] ?? "");
  const others = season.titles.slice(1).map(normalizeTitle);
  if (wanted !== "" && !isGeneric(wanted) && !others.includes(wanted)) {
    const exact = titles.flatMap((t, i) => (t === wanted ? [i] : []));
    if (exact.length === 1) return { index: exact[0]!, by: "title" };
    if (exact.length > 1) return null;
    if (wanted.length >= CLOSE_LENGTH) {
      const scores = titles.map((t, index) => ({ index, t, score: similarity(t, wanted) })).sort((a, b) => b.score - a.score);
      const best = scores[0];
      if (best && best.score >= CLOSE_SCORE && best.t.length >= CLOSE_LENGTH && numbersIn(best.t) === numbersIn(wanted) &&
          best.score - (scores[1]?.score ?? 0) >= CLOSE_MARGIN &&
          best.score - Math.max(0, ...others.map((o) => similarity(best.t, o))) >= CLOSE_MARGIN) {
        return { index: best.index, by: "close" };
      }
    }
  }
  const generic = titles.flatMap((t, i) => (isGeneric(t) ? [i] : []));
  return generic.length === 1 ? { index: generic[0]!, by: "generic" } : null;
}

/** The plain season number a title ends in: "Season 5", "Stranger Things 5".
 *  Not "Season 2026/27", "2024", or the part of a season. */
export function seasonNumber(title: string): number | null {
  if (/\d{4}|\d\s*[/–-]\s*\d/.test(title)) return null;
  const match = title.trim().match(/^(.*?)(\d{1,3})$/);
  if (!match || (match[1] !== "" && !/[\s:]$/.test(match[1]!))) return null;
  if (/\b(part|pt|volume|vol|book|cour|chapter|arc|episode)\.?\s*$/i.test(match[1]!)) return null;
  const n = Number(match[2]);
  return n >= 1 ? n : null;
}

const validYear = (y: unknown): y is number => typeof y === "number" && Number.isInteger(y) && y >= 1900;

/** The season's own years; without them its episodes'. A year of 0 says nothing. */
export function yearsOf(first: unknown, last: unknown, episodeYears: unknown[]): [number, number] | null {
  if (validYear(first)) return [first, validYear(last) && last >= first ? last : first];
  const years = episodeYears.filter(validYear);
  return years.length ? [Math.min(...years), Math.max(...years)] : null;
}

const overlaps = (a: [number, number] | null, b: [number, number] | null) => a !== null && b !== null && a[0] <= b[1] && b[0] <= a[1];

/** The TVMaze season one MotN season stands for, or null. `manual` holds the
 *  owner's own matches, by MotN title. */
export function matchSeason(
  motn: { title: string; years: [number, number] | null; episodes: string[] },
  tv: TvSeason[], manual: Record<string, number> = {},
): Candidate | null {
  const byHand = manual[motn.title];
  if (byHand !== undefined) {
    const season = tv.find((s) => s.number === byHand);
    return season ? { season: byHand, by: "manual", first: findFirstEpisode(season, motn.episodes) } : null;
  }
  if (/\bspecials?\b/i.test(motn.title)) return null;
  const possible = tv.filter((s) => overlaps(s.years, motn.years));
  const number = seasonNumber(motn.title);
  if (number !== null) {
    const season = possible.find((s) => s.number === number);
    return season ? { season: number, by: "number", first: findFirstEpisode(season, motn.episodes) } : null;
  }
  if (/\d/.test(motn.title)) return null;
  const named = possible.flatMap((s) => {
    const first = findFirstEpisode(s, motn.episodes);
    return first && first.by !== "generic" ? [{ season: s.number, by: "title" as const, first }] : [];
  });
  return named.length === 1 ? named[0]! : null;
}
