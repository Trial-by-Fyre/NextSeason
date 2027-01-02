// The alerts' English text (#27 §5), approved by the owner (D27-3).

import { HOUR, type Premiere, type ShowSnapshot } from "../tvmaze/seasons";
import type { Offer } from "./rules";
import { isDateEverywhere, localDate } from "./zones";

export interface Message { title: string; body: string }

export interface MessageInput {
  kind: string;
  show: ShowSnapshot;
  season: number | null;
  /** Announced seasons that still have no date. */
  seasons: number[];
  premiere: Premiere | null;
  offers: Offer[];
  /** MotN's display names by service ID. */
  names: Map<string, string>;
  country: string | null;
  now: number;
}

const segments = new Intl.Segmenter("en");
/** Removes control characters, and shortens by whole characters. */
export function clean(text: string, max: number): string {
  const all = [...segments.segment(text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim())].map((s) => s.segment);
  return all.length <= max ? all.join("") : `${all.slice(0, max - 1).join("").trimEnd()}…`;
}

/** "January 5", with the year if it is more than about 11 months away. */
export function dateText(date: string, now: number): string {
  const at = Date.parse(`${date}T12:00:00Z`);
  const far = Math.abs(at - now) > 335 * 24 * HOUR;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", ...(far ? { year: "numeric" } : {}) }).format(at);
}

/** "9:00 PM EST" where the show is broadcast. Null if that isn't known, or if it
 *  falls on another date there (a show listed for Friday that airs at 1 AM). */
function timeText(premiere: Premiere, zone: string | undefined): string | null {
  if (premiere.at === null || !zone) return null;
  try {
    if (localDate(premiere.at, zone) !== premiere.date) return null;
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short" })
      .format(premiere.at).replace(/\u202f/g, " ");
  } catch {
    return null; // a zone this runtime doesn't know
  }
}

const list = (items: string[]) => (items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

const TYPES: Record<string, string> = { subscription: "subscription", free: "free", buy: "buy", rent: "rent", addon: "add-on" };

/** "Netflix (subscription), Apple TV (buy, rent)": three services at most. */
function offersText(offers: Offer[], names: Map<string, string>): string {
  const services = new Map<string, string[]>();
  for (const o of offers) {
    const types = services.get(o.service) ?? [];
    // An add-on needs a second subscription, whatever type MotN gives it.
    const type = o.addon ? TYPES.addon : TYPES[o.type];
    if (type && !types.includes(type)) types.push(type);
    services.set(o.service, types);
  }
  const all = [...services].map(([id, types]) => {
    const name = clean(names.get(id) ?? "a new service", 40);
    return types.length > 0 ? `${name} (${types.join(", ")})` : name;
  });
  return all.length > 3 ? `${all.slice(0, 3).join(", ")} and ${all.length - 3} more` : all.join(", ");
}

export function messageFor(m: MessageInput): Message {
  const { premiere, now, season } = m;
  const on = m.show.broadcaster ? ` on ${clean(m.show.broadcaster.name, 60)}` : "";
  const date = premiere ? dateText(premiere.date, now) : "";
  const text = (body: string): Message => ({ title: clean(m.show.name, 200), body });
  switch (m.kind) {
    case "season_announced":
      return text(m.seasons.length === 1
        ? `Season ${m.seasons[0]} announced. Date to be confirmed.`
        : `Seasons ${list(m.seasons.map(String))} announced. Dates to be confirmed.`);
    case "season_scheduled": return text(`Season ${season} premieres ${date}${on}.`);
    case "season_date_changed": return text(`New date: Season ${season} now premieres ${date}${on}.`);
    case "season_date_withdrawn": return text(`Season ${season} no longer has a premiere date.`);
    case "season_premiering": {
      const time = timeText(premiere!, m.show.broadcaster?.timezone);
      const when = `${date}${time ? ` at ${time}` : ""}${on}`;
      const minutes = premiere!.at === null ? null : (premiere!.at - now) / 60_000;
      // Without a time beside it, "in two hours" would mislead whoever reads it late.
      if (time && minutes !== null && minutes >= 90 && minutes <= 150) return text(`Season ${season} premieres in two hours! ${when}.`);
      if (minutes === null && isDateEverywhere(m.country, premiere!.date, now)) return text(`Season ${season} premieres today, ${date},${on}!`.replace(",!", "!"));
      return text(`Season ${season} premieres ${when}.`);
    }
    case "season_reminder": return text(`Reminder: Season ${season} premieres ${date}${on}.`);
    case "season_airing": return text(`Season ${season} premiered ${date}${on}.`);
    case "series_ended": return text("This series has ended.");
    case "season_available": return text(`Season ${season} is now available: ${offersText(m.offers, m.names)}.`);
    case "season_new_option": return text(`New way to watch Season ${season}: ${offersText(m.offers, m.names)}.`);
    case "season_returned": return text(`Season ${season} is available again: ${offersText(m.offers, m.names)}.`);
    default: throw new Error(`no text for ${m.kind}`);
  }
}
