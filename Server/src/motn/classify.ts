// Turns one MotN reply into availability and events (#26 §4.3–4.5). Pure: no I/O
// and no clock.
//
// An offer is recognized once the season and its identified first episode both
// list it, after the season's premiere. Not seeing an offer is enough to call its
// later arrival news, but never enough to record a removal: that needs two real
// negatives a day apart, and then `settle` with what other shows report.

import type { SemanticChange } from "../events";
import { DAY, latestStarted, premiereOf, startOf, type ShowSnapshot } from "../tvmaze/seasons";
import type { MotnShow, Offers } from "./client";
import { isGeneric, normalizeTitle } from "./match";

export const RENAME_HOLD = 7 * DAY;
/** A service this long on MotN's list isn't a new name for a lost one. Longer
 *  than a weekly check can be stretched. */
const RENAME_SUSPECT = 35 * DAY;

/** What the app shows: the last known offers. `stale` has those not seen in the
 *  latest replies, with the time they last were. A season that isn't listed is
 *  unknown, never unavailable. */
export interface MotnSnapshot {
  motnId: string;
  seasons: Record<string, {
    title: string;
    offers: Offers;
    stale?: Record<string, Record<string, { seen: number; state: "pending" | "unconfirmed" }>>;
  }>;
}

interface Miss {
  seen: number;
  /** First real negative, and the latest one at least a day after it. */
  no?: number;
  ready?: number;
  /** First reply that couldn't tell. */
  unsure?: number;
  unconfirmed?: true;
}

interface CountryState {
  /** An alert was created for this season here. */
  told?: true;
  /** Rises only when a removal is recorded, so a return gets a new key. */
  occurrence?: number;
  gone?: string[];
  missing?: Record<string, Miss>;
  /** New offers that may be an old service under a new ID. */
  renamed?: Record<string, { since: number; newsSince: number; retryAt?: number }>;
  /** Offers seen before the premiere (or before TVMaze had its date), and since when. */
  held?: Record<string, number>;
}

interface SeasonState {
  /** Which MotN season this is. Its place in the list says nothing. */
  id: { title: string; episode: string | null; year: number | null };
  /** Rises when the match is corrected. Never part of an event's key. */
  mapping: number;
  /** The last reply that could be read for this season. */
  readAt: number;
  countries: Record<string, CountryState>;
}

export interface MotnState {
  baselineAt: number;
  seasons: Record<string, SeasonState>;
  /** Records of MotN seasons that another one replaced and that aren't matched
   *  now. If one turns up under another number, its alert isn't repeated. */
  displaced?: SeasonState[];
  /** From the last reply, so that only changes are logged. */
  unmatched?: number;
  early?: number[];
  /** By "country|old|new": renames whose hold ran out without a decision. */
  waited?: string[];
  /** Occurrences already used by a season whose match moved to another number,
   *  so a later, real season under the old number gets new event keys. */
  retired?: Record<string, Record<string, number>>;
}

export interface Stored { snapshot: MotnSnapshot; state: MotnState }

/** MotN's own list of services, by "country|service". */
export interface ServiceList {
  /** When it was last fetched, or null if never. */
  fetchedAt: number | null;
  seen: Map<string, { first: number; last: number }>;
}
export interface Alias { country: string; old: string; new: string; approved: boolean }

export interface Input {
  showId: number;
  tv: ShowSnapshot;
  reply: MotnShow;
  stored: Stored | null;
  /** The last accepted reply before this one (#27 §7.1). */
  previousCheckAt?: number | null;
  now: number;
  /** When anyone first began monitoring the show, and when this backend took over MotN. */
  monitoredSince: number | null;
  activatedAt: number;
  /** Countries of the people who monitor it. Only these get events. */
  demand: Set<string>;
  services: ServiceList;
  aliases: Alias[];
  /** A service beside a loss isn't on the list, and the list couldn't be renewed. */
  listOutdated?: boolean;
}

export interface Rename { country: string; old: string; new: string }
export interface Classified {
  snapshot: MotnSnapshot;
  state: MotnState;
  changes: SemanticChange[];
  unmatched: number;
  /** Seasons with offers that wait for the premiere. */
  early: number[];
  corrected: number[];
  renames: Rename[];
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const serviceOf = (offer: string) => offer.split("|", 1)[0]!;

export const listed = (list: ServiceList, country: string, service: string) =>
  list.fetchedAt !== null && list.seen.get(`${country}|${service}`)?.last === list.fetchedAt;

function change(
  show: { id: number; tv: ShowSnapshot }, season: number, country: string, kind: string, offers: string[],
  occurrence: number, alert: boolean, newsSince: number, previousCheckAt: number | null,
): SemanticChange {
  const premiere = premiereOf(show.tv, season);
  return {
    eventKey: `motn:${show.id}:S${season}:${country}:${kind}:${offers.join(",")}:${occurrence}`,
    kind, country,
    payload: {
      alert, newsSince, previousCheckAt, season, premiereDate: premiere?.date ?? null, premiereAt: premiere?.at ?? null, showName: show.tv.name,
      offers: offers.map((o) => {
        const [service, type, addon] = o.split("|");
        return { service, type, ...(addon ? { addon } : {}) };
      }),
    },
  };
}

type ReadSeason = MotnShow["seasons"][number] & { match: { season: number; first: { title: string; offers: Offers } } };

function identity(season: ReadSeason): SeasonState["id"] {
  const episode = normalizeTitle(season.match.first.title);
  return { title: season.title, episode: episode === "" || isGeneric(episode) ? null : episode, year: season.years?.[0] ?? null };
}

const sameSeason = (a: SeasonState["id"], b: SeasonState["id"]) =>
  a.episode !== null && b.episode !== null ? a.episode === b.episode : a.title === b.title;

/** Evidence for two seasons, not for one whose titles changed. */
const differs = (a: SeasonState["id"], b: SeasonState["id"]) =>
  (a.year !== null && b.year !== null && a.year !== b.year) || (a.episode !== null && b.episode !== null);

/** Offers in `country` that the season and its first episode agree on. */
const agreed = (s: ReadSeason, country: string) =>
  (s.offers[country] ?? []).filter((o) => s.match.first.offers[country]?.includes(o));

/** Carries offers over to a renamed service, with no events. */
function applyAliases(stored: Stored, aliases: Alias[]): void {
  for (const alias of aliases.filter((a) => a.approved)) {
    const rename = (o: string) => (serviceOf(o) === alias.old ? alias.new + o.slice(alias.old.length) : o);
    for (const [number, season] of Object.entries(stored.snapshot.seasons)) {
      for (const country of Object.keys(season.offers)) {
        if (alias.country !== "*" && alias.country !== country) continue;
        const offers = season.offers[country]!;
        if (!offers.some((o) => serviceOf(o) === alias.old)) continue;
        season.offers[country] = [...new Set(offers.map(rename))].sort();
        const state = stored.state.seasons[number]?.countries[country];
        if (state?.missing) for (const o of Object.keys(state.missing)) if (serviceOf(o) === alias.old) delete state.missing[o];
        if (state?.gone) state.gone = [...new Set(state.gone.map(rename))];
      }
    }
  }
}

function cantTell(miss: Miss, now: number): void {
  miss.unsure ??= now;
  if (now - miss.unsure >= DAY) miss.unconfirmed = true;
}

function negative(miss: Miss, now: number): void {
  delete miss.unsure;
  delete miss.unconfirmed;
  miss.no ??= now;
  if (now - miss.no >= DAY) miss.ready = now;
}

export function classify(input: Input): Classified {
  const { showId, tv, reply, now, demand, services } = input;
  const stored = input.stored && clone(input.stored);
  if (stored) applyAliases(stored, input.aliases);
  // Another MotN show altogether: everything about the old one is void, and
  // nothing found now can be called news.
  const replaced = stored !== null && stored.snapshot.motnId !== reply.id;
  const previous = replaced ? null : stored;
  const before = previous?.state.seasons ?? {};
  const known = previous?.snapshot.seasons ?? {};
  const state: MotnState = { baselineAt: previous?.state.baselineAt ?? now, seasons: {} };
  const snapshot: MotnSnapshot = { motnId: reply.id, seasons: {} };
  const newest = latestStarted(tv, now);
  if (previous?.state.waited) state.waited = previous.state.waited;
  if (previous?.state.retired) state.retired = previous.state.retired;
  // The account was with another backend since the last reply. What came out
  // meanwhile is a new baseline (N5).
  const away = previous !== null &&
    Math.max(previous.state.baselineAt, ...Object.values(before).map((s) => s.readAt)) < input.activatedAt;
  if (away) state.baselineAt = input.activatedAt;
  const out: Classified = { snapshot, state, changes: [], unmatched: 0, early: [], corrected: [], renames: [] };

  const readable = reply.seasons.filter((s): s is ReadSeason => s.match !== null && s.match.first !== null);
  out.unmatched = reply.seasons.length - readable.length;

  // --- Which earlier record belongs to each season (R6)
  const ids = new Map(readable.map((s) => [s, identity(s)]));
  const unchanged = new Set<ReadSeason>();
  const taken = new Set<string>();
  const present = (id: SeasonState["id"]) => [...ids.values()].some((x) => x.episode !== null && x.episode === id.episode);
  for (const s of readable) {
    const old = before[s.match.season]?.id;
    const id = ids.get(s)!;
    if (!old) continue;
    // A first episode that was only retitled: its old title is nowhere else.
    const retitled = old.title === id.title && old.year === id.year && !present(old) &&
      !Object.entries(before).some(([n, b]) => Number(n) !== s.match.season && b.id.episode !== null && b.id.episode === id.episode);
    if (sameSeason(old, id) || retitled) {
      unchanged.add(s);
      taken.add(String(s.match.season));
    }
  }

  // Services this show had in a country, which MotN no longer lists at all.
  const lostIn = new Map<string, string[]>();
  const findLost = (country: string) => [...new Set(Object.values(known).flatMap((s) => (s.offers[country] ?? []).map(serviceOf)))]
    .filter((service) => services.fetchedAt !== null &&
      !reply.seasons.some((s) => s.offers[country]?.some((o) => serviceOf(o) === service)));
  const lostServices = (country: string) => {
    const lost = lostIn.get(country) ?? findLost(country);
    lostIn.set(country, lost);
    return lost;
  };
  const renamedFrom = (country: string, service: string, isHeld: boolean): string | undefined => {
    const added = services.seen.get(`${country}|${service}`);
    if (added && !isHeld && added.first < now - RENAME_SUSPECT) return undefined;
    return lostServices(country).find((old) => {
      // Renamed, or simply new? Only a newer list can tell.
      const undecided = !added && input.listOutdated === true;
      if (listed(services, country, old) && !undecided) return false;
      if (input.aliases.some((a) => !a.approved && a.old === old && (a.new === service || a.new === "*") && ["*", country].includes(a.country))) return false;
      if (state.waited?.includes(`${country}|${old}|${service}`)) return false;
      const gone = services.seen.get(`${country}|${old}`);
      return !added || !gone || added.first > gone.last;
    });
  };

  // Records that now belong under another number, found before any is used, so
  // the order of MotN's list can't matter.
  const moved = new Set<string>();
  const sources = new Map<ReadSeason, SeasonState>();
  const displaced = [...(previous?.state.displaced ?? [])];
  for (const s of readable) {
    if (unchanged.has(s)) continue;
    const id = ids.get(s)!;
    const matches = (b: SeasonState) => b.id.year === id.year && sameSeason(b.id, id);
    const source = Object.entries(before).find(([n, b]) => !taken.has(n) && n !== String(s.match.season) && matches(b));
    if (!source) {
      const i = displaced.findIndex(matches);
      if (i >= 0) sources.set(s, displaced.splice(i, 1)[0]!);
      continue;
    }
    taken.add(source[0]);
    moved.add(source[0]);
    sources.set(s, source[1]);
  }
  // Applied after this reply, so that all of a service's offers are let go together.
  const waited = new Set<string>();
  for (const s of readable) {
    const number = s.match.season;
    const id = ids.get(s)!;
    const same = unchanged.has(s) ? before[number]! : null;
    let from: SeasonState | null = same;
    let retired = state.retired?.[number];
    let corrected = false;
    if (!same) {
      const source = sources.get(s);
      const here = before[number] ?? null;
      // A record that moved away, or that is about another MotN season, says
      // nothing about the season found here now.
      const another = here !== null && (moved.has(String(number)) || differs(here.id, id));
      from = source ?? (another ? null : here);
      corrected = from !== null;
      if (another) {
        retired = (state.retired ??= {})[number] = used(here!);
        if (!moved.has(String(number))) displaced.push(here!);
        if (!corrected) out.corrected.push(number);
      }
      if (source && here && !another) {
        // An alert under the right number counts too.
        from = clone(source);
        for (const [country, c] of Object.entries(here.countries)) if (c.told) (from.countries[country] ??= {}).told = true;
        for (const [country, c] of Object.entries(from.countries)) {
          c.occurrence = Math.max(c.occurrence ?? 0, here.countries[country]?.occurrence ?? 0);
        }
      }
    }
    if (corrected) out.corrected.push(number);

    const premiere = premiereOf(tv, number);
    const start = premiere && startOf(premiere);
    const released = start !== null && start <= now;
    const season: SeasonState = { id, mapping: (from?.mapping ?? 0) + (same ? 0 : 1), readAt: now, countries: {} };
    const offers: Offers = {};
    const stale: NonNullable<MotnSnapshot["seasons"][string]["stale"]> = {};
    const had = same ? known[number]?.offers ?? {} : {};

    // Is a first sighting news? (§4.3)
    let news: boolean;
    if (!released) news = false;
    else if (same) news = true;
    else if (previous) news = start > state.baselineAt;
    else news = !replaced && input.monitoredSince !== null && input.monitoredSince <= start && start > input.activatedAt;

    if (away && start !== null && start <= input.activatedAt) news = false;

    let early = false;
    const countries = new Set([...Object.keys(s.offers), ...Object.keys(had), ...Object.keys(from?.countries ?? {})]);
    for (const country of [...countries].sort()) {
      const c: CountryState = clone(from?.countries[country] ?? {});
      if (retired?.[country]) c.occurrence = Math.max(c.occurrence ?? 0, retired[country]);
      const listedNow = agreed(s, country);
      const recognized = had[country] ?? [];
      if (corrected) {
        delete c.missing;
        delete c.renamed;
      }

      // Known offers: seen, a real negative, or no way to tell (§4.5).
      for (const offer of recognized) {
        if (listedNow.includes(offer)) {
          delete c.missing?.[offer];
          continue;
        }
        const miss = ((c.missing ??= {})[offer] ??= { seen: same!.readAt });
        const half = s.offers[country]?.includes(offer) || s.match.first.offers[country]?.includes(offer);
        if (half || !reply.countries.includes(country)) cantTell(miss, now);
        else negative(miss, now);
      }

      let added = listedNow.filter((o) => !recognized.includes(o));
      if (added.length > 0 && !released) {
        early = true;
        c.held = Object.fromEntries(added.map((o) => [o, c.held?.[o] ?? now]));
        added = [];
      } else if (!released) delete c.held;
      let newsSince = same ? Math.max(same.readAt, start ?? 0) : start ?? now;
      // Offers that waited only for TVMaze's date: old ones stay silent, for the
      // others the news is as old as the first sighting.
      const baseline = new Set<string>();
      if (released) {
        for (const offer of added) {
          const since = c.held?.[offer];
          if (since === undefined) continue;
          if (start! <= state.baselineAt && since <= state.baselineAt) baseline.add(offer);
          else newsSince = Math.min(newsSince, Math.max(since, start!));
        }
        delete c.held;
      }
      const silent = added.filter((o) => baseline.has(o));
      added = added.filter((o) => !baseline.has(o));
      if (news && !corrected) {
        added = added.filter((offer) => {
          const held = c.renamed?.[offer];
          const old = renamedFrom(country, serviceOf(offer), held !== undefined);
          if (old !== undefined && held && now - held.since >= RENAME_HOLD) {
            for (const lost of lostServices(country)) waited.add(`${country}|${lost}|${serviceOf(offer)}`);
          } else if (old !== undefined) {
            const undecided = input.listOutdated === true && !services.seen.has(`${country}|${serviceOf(offer)}`);
            (c.renamed ??= {})[offer] = {
              since: held?.since ?? now, newsSince: held?.newsSince ?? newsSince,
              ...(undecided ? { retryAt: now + DAY } : {}), // with a new list
            };
            if (!listed(services, country, old) && !out.renames.some((r) => r.country === country && r.old === old && r.new === serviceOf(offer))) {
              out.renames.push({ country, old, new: serviceOf(offer) });
            }
            return false;
          }
          if (held) newsSince = Math.min(newsSince, held.newsSince);
          return true;
        });
      }
      for (const offer of Object.keys(c.renamed ?? {})) if (added.includes(offer) || !listedNow.includes(offer)) delete c.renamed![offer];

      if (added.length > 0) {
        const gone = c.gone ?? [];
        const kind = corrected ? "season_available"
          : added.some((o) => gone.includes(o)) || (recognized.length === 0 && gone.length > 0) ? "season_returned"
          : recognized.length > 0 ? "season_new_option" : "season_available";
        const alert = number === newest;
        // A corrected match only makes up for an alert nobody got.
        if (news && demand.has(country) && !(corrected && (c.told || !alert))) {
          out.changes.push(change({ id: showId, tv }, number, country, kind, added, (c.occurrence ?? 0) + 1, alert, newsSince, input.previousCheckAt ?? null));
          if (alert) c.told = true;
        }
        if (gone.length > 0) c.gone = gone.filter((o) => !added.includes(o));
      }

      const all = [...recognized, ...silent, ...added].sort();
      if (all.length > 0) offers[country] = all;
      tidy(c);
      if (Object.keys(c).length > 0) season.countries[country] = c;
      if (c.missing) stale[country] = staleOf(c.missing);
    }
    if (early) out.early.push(number);
    state.seasons[number] = season;
    snapshot.seasons[number] = { title: s.title, offers, ...(Object.keys(stale).length > 0 ? { stale } : {}) };
  }

  for (const number of moved) {
    if (state.seasons[number]) continue;
    (state.retired ??= {})[number] = used(before[number]!);
  }
  if (waited.size > 0) state.waited = [...new Set([...(state.waited ?? []), ...waited])];

  // --- Seasons this reply says nothing about: last known good stays
  for (const [number, season] of Object.entries(before)) {
    if (state.seasons[number] || moved.has(number)) continue;
    const kept = clone(season);
    const shown = clone(known[number] ?? { title: season.id.title, offers: {} });
    delete shown.stale;
    for (const [country, list] of Object.entries(shown.offers)) {
      const c = (kept.countries[country] ??= {});
      for (const offer of list) cantTell(((c.missing ??= {})[offer] ??= { seen: season.readAt }), now);
      if (c.missing) (shown.stale ??= {})[country] = staleOf(c.missing);
    }
    state.seasons[number] = kept;
    snapshot.seasons[number] = shown;
  }
  if (displaced.length > 0) state.displaced = displaced.slice(-10);
  state.unmatched = out.unmatched;
  state.early = out.early;
  return out;
}

/** One more than any event of this record has used. */
const used = (s: SeasonState): Record<string, number> =>
  Object.fromEntries(Object.entries(s.countries).map(([country, c]) => [country, (c.occurrence ?? 0) + 1]));

function tidy(c: CountryState): void {
  if (c.missing && Object.keys(c.missing).length === 0) delete c.missing;
  if (c.renamed && Object.keys(c.renamed).length === 0) delete c.renamed;
  if (c.gone?.length === 0) delete c.gone;
  if (!c.occurrence) delete c.occurrence;
}

const staleOf = (missing: Record<string, Miss>) => Object.fromEntries(Object.entries(missing)
  .map(([offer, m]) => [offer, { seen: m.seen, state: m.unconfirmed ? "unconfirmed" as const : "pending" as const }]));

/** The first confirmed negative of an offer, and the latest one. */
export interface Confirmed { country: string; service: string; first: number; latest: number }

/**
 * Records the removals that have two negatives a day apart and that `allowed`
 * lets through: MotN still lists the service, and it isn't one that many shows
 * lost at once. Runs after all of a run's replies, so their order can't matter.
 */
export function settle(
  showId: number, tv: ShowSnapshot, current: Stored, demand: Set<string>, allowed: (c: Confirmed) => boolean,
): { snapshot: MotnSnapshot; state: MotnState; changes: SemanticChange[]; removed: number } {
  const { snapshot, state } = clone(current);
  const changes: SemanticChange[] = [];
  let removed = 0;
  for (const [number, season] of Object.entries(state.seasons)) {
    const shown = snapshot.seasons[number];
    if (!shown) continue;
    for (const [country, c] of Object.entries(season.countries)) {
      const offers = Object.entries(c.missing ?? {}).flatMap(([offer, m]) =>
        m.ready !== undefined && !m.unconfirmed && allowed({ country, service: serviceOf(offer), first: m.no!, latest: m.ready }) ? [offer] : []).sort();
      if (offers.length === 0) continue;
      removed += offers.length;
      if (demand.has(country)) {
        const since = Math.min(...offers.map((o) => c.missing![o]!.seen));
        changes.push(change({ id: showId, tv }, Number(number), country, "offer_removed", offers, (c.occurrence ?? 0) + 1, false, since, null));
      }
      for (const o of offers) delete c.missing![o];
      c.gone = [...new Set([...(c.gone ?? []), ...offers])].sort();
      c.occurrence = (c.occurrence ?? 0) + 1;
      tidy(c);
      const left = (shown.offers[country] ?? []).filter((o) => !offers.includes(o));
      if (left.length > 0) shown.offers[country] = left;
      else delete shown.offers[country];
      if (shown.stale) {
        if (c.missing) shown.stale[country] = staleOf(c.missing);
        else delete shown.stale[country];
        if (Object.keys(shown.stale).length === 0) delete shown.stale;
      }
    }
  }
  return { snapshot, state, changes, removed };
}

/** `seen`: when a service with a negative was last there. */
export interface Presence { country: string; service: string; since: number | null; ready: number | null; seen: number | null }

/** Which services the show has where, for the check across shows (§4.5). */
export function presence(current: Stored): Presence[] {
  const rows = new Map<string, Presence>();
  for (const [number, season] of Object.entries(current.snapshot.seasons)) {
    for (const [country, offers] of Object.entries(season.offers)) {
      for (const offer of offers) {
        const service = serviceOf(offer);
        const key = `${country}|${service}`;
        const row = rows.get(key) ?? { country, service, since: null, ready: null, seen: null };
        const miss = current.state.seasons[number]?.countries[country]?.missing?.[offer];
        if (miss?.no !== undefined) {
          row.since = Math.min(row.since ?? Infinity, miss.no);
          row.seen = Math.max(row.seen ?? 0, miss.seen);
        }
        if (miss?.ready !== undefined) row.ready = Math.max(row.ready ?? 0, miss.ready);
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()];
}
