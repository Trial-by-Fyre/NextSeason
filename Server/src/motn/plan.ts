// When a show is next worth one of the month's MotN lookups (#26 §4.6). Pure.

import { DAY, endOf, latestStarted, premiereOf, startOf, type ShowSnapshot } from "../tvmaze/seasons";
import { RENAME_HOLD, type Stored } from "./classify";

export const DAILY = DAY;
export const WEEKLY = 7 * DAY;
const MONTHLY = 30 * DAY;
/** Intervals may stretch this far before the free plan no longer fits. */
export const MAX_STRETCH = (interval: number) => (interval <= DAILY ? 3 : 4);

export interface Plan {
  interval: number;
  /** The premiere nearest to now, to order new shows. */
  premiereAt: number | null;
  /** A moment that needs a new answer, whatever the interval. */
  dueAt: number | null;
}

/** `found`: MotN knows the show. `askedAt`: the last answer. */
export function planShow(
  tv: ShowSnapshot, stored: Stored | null, found: boolean, demand: Set<string>, askedAt: number | null, now: number,
): Plan {
  const starts = tv.seasons.flatMap(({ number }) => {
    const premiere = premiereOf(tv, number);
    return premiere ? [startOf(premiere)] : [];
  });
  const premiereAt = starts.length ? starts.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a)) : null;
  const near = (before: number, after: number) => starts.some((s) => s >= now - before && s <= now + after);
  if (!found) return { interval: near(180 * DAY, 60 * DAY) ? WEEKLY : MONTHLY, premiereAt, dueAt: null };

  const latest = latestStarted(tv, now);
  const premiere = latest > 0 ? premiereOf(tv, latest) : null;
  const lastAired = premiere ? Math.min(now, Math.max(endOf(tv, latest) ?? 0, startOf(premiere))) : null;
  const offers = stored?.snapshot.seasons[latest]?.offers ?? {};
  const waiting = lastAired !== null && lastAired >= now - 180 * DAY && [...demand].some((country) => !offers[country]);

  const moments = askedAt === null ? [] : [
    ...starts,
    ...Object.values(stored?.state.seasons ?? {}).flatMap((s) => Object.values(s.countries))
      .flatMap((c) => Object.values(c.renamed ?? {})).map((r) => Math.min(r.retryAt ?? Infinity, r.since + RENAME_HOLD)),
  ].filter((at) => at > askedAt);
  return {
    interval: near(45 * DAY, 14 * DAY) || waiting ? DAILY : WEEKLY,
    premiereAt, dueAt: moments.length ? Math.min(...moments) : null,
  };
}
