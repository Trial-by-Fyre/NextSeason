// Season dates and status (#26 §3.2): a port of the app's NextSeasonCalculator.
// The intended difference is when a season starts: at its first episode's time
// when that is known, otherwise at 12:00 UTC on the premiere date. The app
// switches at 00:00 UTC, the afternoon or evening before in the US.
// test/fixtures/next-season-cases.json holds the shared cases.

import type { FirstEpisode, ShowDetail, ShowStatus } from "./client";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export type Derived =
  | { kind: "scheduled"; season: number; premiere: string }
  | { kind: "airing" | "announced"; season: number }
  | { kind: "returning" | "ended" };

/** Normalized, last-known-good state. Only content: no check times or counters. */
export interface ShowSnapshot {
  name: string;
  status: ShowStatus;
  broadcaster: ShowDetail["broadcaster"];
  imdb: string | null;
  seasons: { number: number; premiereDate: string | null; endDate: string | null }[];
  /** First episodes as last learned, by season. Kept once TVMaze's "next
   *  episode" has moved on, so a date can't seem to be withdrawn. */
  firstEpisodes: Record<string, FirstEpisode>;
  nextEpisode: { season: number | null; number: number | null; airdate: string | null } | null;
  derived: Derived;
}

/** Answers to direct first-episode lookups. A season without one is missing. */
export type Lookups = Record<number, FirstEpisode | null>;

type Dated = Pick<ShowSnapshot, "seasons" | "firstEpisodes">;

export const dayStart = (date: string) => Date.parse(`${date}T00:00:00Z`);
export const noon = (date: string) => dayStart(date) + 12 * HOUR;

export interface Premiere {
  date: string;
  /** Known start time, or null when only the date is known. */
  at: number | null;
}

/** The season row's date, else its first episode's. The time counts only when
 *  both dates agree. */
export function premiereOf(show: Dated, season: number): Premiere | null {
  const row = show.seasons.find((s) => s.number === season);
  const first = show.firstEpisodes[season];
  const date = row?.premiereDate ?? first?.date ?? null;
  if (date === null) return null;
  return { date, at: first?.date === date ? first.at : null };
}

export const startOf = (p: Premiere) => p.at ?? noon(p.date);

export function latestStarted(show: Dated, now: number): number {
  let latest = 0;
  for (const { number } of show.seasons) {
    const premiere = premiereOf(show, number);
    if (premiere && startOf(premiere) <= now) latest = Math.max(latest, number);
  }
  return latest;
}

/** 00:00 UTC on the day after the season's last day. */
export function endOf(show: Dated, season: number): number | null {
  const end = show.seasons.find((s) => s.number === season)?.endDate;
  return end ? dayStart(end) + DAY : null;
}

/** Priority: dated upcoming season, next-episode hint, season now airing,
 *  undated upcoming season, then the show's own status. */
export function deriveStatus(show: Omit<ShowSnapshot, "derived">, now: number): Derived {
  const latest = latestStarted(show, now);
  const upcoming = show.seasons.filter((s) => s.number > latest);
  const dated = upcoming
    .map((s) => ({ season: s.number, premiere: premiereOf(show, s.number) }))
    .filter((s): s is { season: number; premiere: Premiere } => s.premiere !== null && startOf(s.premiere) > now)
    .sort((a, b) => startOf(a.premiere) - startOf(b.premiere) || a.season - b.season);
  if (dated[0]) return { kind: "scheduled", season: dated[0].season, premiere: dated[0].premiere.date };

  // Any other episode of a later season proves that the season exists, not when
  // it starts. Episode 1's date is already in firstEpisodes.
  const next = show.nextEpisode;
  if (next?.season && next.season > latest) return { kind: "announced", season: next.season };

  if (show.status !== "Ended" && latest > 0) {
    const end = endOf(show, latest);
    if (end === null || now < end) return { kind: "airing", season: latest };
  }
  const undated = upcoming[0];
  if (undated) return { kind: "announced", season: undated.number };
  return { kind: show.status === "Ended" ? "ended" : "returning" };
}

/**
 * Builds the new snapshot from a response, the first episodes already known and
 * direct lookups by season (`null`: TVMaze lists no first episode).
 */
export function normalize(
  detail: ShowDetail,
  previous: ShowSnapshot | null,
  lookups: Lookups,
  now: number,
): ShowSnapshot {
  const seasons = detail.seasons.map((s) => ({ ...s }));
  const next = detail.nextEpisode;
  if (next?.season && next.season >= 1 && !seasons.some((s) => s.number === next.season)) {
    seasons.push({ number: next.season, premiereDate: null, endDate: null });
    seasons.sort((a, b) => a.number - b.number);
  }
  const firstEpisodes: Record<string, FirstEpisode> = {};
  const started = previous ? latestStarted(previous, now) : 0;
  for (const { number, premiereDate } of seasons) {
    const known = previous?.firstEpisodes[number];
    if (next?.season === number && next.number === 1) {
      if (next.airdate) firstEpisodes[number] = { date: next.airdate, at: next.at };
    } else if (lookups[number] !== undefined) {
      if (lookups[number]) firstEpisodes[number] = lookups[number];
    } else if (known && number >= started) {
      firstEpisodes[number] = known;
    }
    // A premiere that happened keeps its date. A date that merely passed doesn't
    // prove that it did: TVMaze still calls episode 1 the next one, or was asked
    // for it, which it only is until the season is announced as airing, and no
    // longer lists it.
    const notAired = (next?.season === number && next.number === 1) || lookups[number] === null;
    if (premiereDate === null && !firstEpisodes[number] && previous && !notAired) {
      const before = premiereOf(previous, number);
      if (before && startOf(before) <= now) firstEpisodes[number] = before;
    }
  }
  const content = {
    name: detail.name, status: detail.status, broadcaster: detail.broadcaster, imdb: detail.imdb, seasons, firstEpisodes,
    nextEpisode: next ? { season: next.season, number: next.number, airdate: next.airdate } : null,
  };
  return { ...content, derived: deriveStatus(content, now) };
}

/** Seasons whose first episode needs a direct lookup: they premiere within 8
 *  days, or only their first episode gave their date, and TVMaze's next episode
 *  isn't that episode. `unannounced`: the latest season counts even if its
 *  stored time has passed, because that time may be out of date. */
export function lookupSeasons(
  detail: ShowDetail, previous: ShowSnapshot | null, now: number, unannounced: (season: number) => boolean = () => false,
): number[] {
  const draft = normalize(detail, previous, {}, now);
  const out: number[] = [];
  const latest = latestStarted(draft, now);
  const next = detail.nextEpisode;
  for (const { number, premiereDate } of draft.seasons) {
    const premiere = premiereOf(draft, number);
    if (!premiere || number < latest || (number === latest && !unannounced(number))) continue;
    if (next?.season === number && next.number === 1) continue;
    if (premiereDate === null || startOf(premiere) - now <= 8 * DAY) out.push(number);
  }
  return out;
}

/** True if the season's date or time comes from its stored first episode. When
 *  that episode's lookup went unanswered, the premiere is only as fresh as the
 *  last check that did confirm it. */
export function reliesOnFirstEpisode(show: Dated, season: number): boolean {
  const { [season]: _, ...others } = show.firstEpisodes;
  return JSON.stringify(premiereOf(show, season)) !== JSON.stringify(premiereOf({ ...show, firstEpisodes: others }, season));
}
