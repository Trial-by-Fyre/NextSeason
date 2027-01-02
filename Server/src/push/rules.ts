// What an event's payload holds, and whether an alert may still be sent
// (#27 §3.3, §3.4, §7.1). Pure: no I/O and no clock.

import type { PlanInputs } from "../entitlements/plan";
import { effectivePlan } from "../entitlements/plan";
import { eligibleShows } from "../projection";
import { alertClose, alertDue } from "../tvmaze/classify";
import { HOUR, premiereOf, type Premiere, type ShowSnapshot } from "../tvmaze/seasons";
import { FRESH_FOR, LATE_LIMIT, REMINDER } from "./reminder";
import { type Message, messageFor } from "./text";

export { alertClose };
const MINUTE = 60_000;

export interface EventPayload {
  alert: boolean;
  newsSince: number;
  /** MotN: the last accepted reply before the one that found the change. */
  previousCheckAt?: number | null;
  season: number | null;
  premiereDate: string | null;
  premiereAt: number | null;
  showName: string;
  groupKey?: string;
  replacesPremiere?: boolean;
  earlierDates?: string[];
  startedAt?: number;
  offers?: Offer[];
}
export interface Offer { service: string; type: string; addon?: string }

export const premiereIn = (p: EventPayload): Premiere | null => (p.premiereDate ? { date: p.premiereDate, at: p.premiereAt } : null);
export const DATE_KINDS = ["season_scheduled", "season_date_changed", "season_date_withdrawn"];
const AVAILABILITY = ["season_available", "season_new_option", "season_returned"];

export interface DeliveryRow {
  id: string; installation_id: string; alert_key: string; event_seq: number | null; show_id: number; season: number | null;
  kind: string; country: string | null; tracking_id: string; premiere: number; premiere_date: string | null; due_at: number; expires_at: number;
  attempts: number; ambiguous: number; refusals: number; counted_at: number | null; created_at: number;
}

/** Everything one decision depends on, read at one moment. */
export interface Facts {
  now: number;
  delivery: DeliveryRow;
  settings: { pushEnabled: boolean; pushSince: number; restoredAt: number; dailyLimit: number; provisionalEnabled: boolean;
    remindersEnabled: boolean; reminderGapMs: number };
  installation: {
    status: string; generation: number; country: string | null; country_changed_at: number | null;
    provisional_expires_at: number | null; projection_token: string | null; in_rollout: number;
  } | null;
  token: { token: string; version: string; registration: string; registeredAt: number; usable: boolean; failing: string | null } | null;
  associations: { show_id: number; state: string; added_at: number; validation: string | null; tracking_id: string | null;
    monitoring_id: string | null; monitored_since: number | null }[];
  plan: Omit<PlanInputs, "now">;
  /** The event, or the group's alerting members, in order. */
  events: { seq: number; detectedAt: number; payload: EventPayload }[];
  tv: { snapshot: ShowSnapshot; seq: number; validatedAt: number | null } | null;
  /** This season's stored offers in this country; null if MotN has none for the season. */
  motn: { offers: string[] | null; matched: boolean; seq: number } | null;
  /** Approved renames that apply in this country. */
  aliases: { old: string; new: string }[];
  serviceNames: Map<string, string>;
  history: { last_date: string | null; last_certain: number; date_alert_at: number | null; reminding: string | null; reminded_by: string | null;
    /** A date alert of the season is still to be created or sent. */
    alert_waiting: number } | null;
  /** Other alerts of this installation counted in the last 24 hours. */
  alertsToday: number;
  /** Alerts about this season's premiere, with the date each was about. */
  premiereAlerts: { state: string; date: string }[];
}

export type Decision =
  /** named: the events that the message is about (#28 §4.4). */
  | { do: "send"; message: Message; seq: number | null; named: number[]; expiresAt: number; validUntil: number | null }
  /** skipped: what it would have named, if the phone needn't say it either.
   *  Not for already_told and premiere_accepted: something else may have been
   *  announced since, also by the phone, so it has to decide for itself. */
  | { do: "end"; state: "suppressed" | "expired"; reason: string; skipped?: number[] }
  | { do: "wait"; until: number; expiresAt: number };

/** Seasons in one alert, so that its text and list always fit. Any others aren't
 *  named, so the phone announces them. */
export const MAX_NAMED = 20;

export function decide(f: Facts): Decision {
  const { now, delivery: d, settings, installation: i, tv } = f;
  const drop = (reason: string, skipped?: number[]): Decision => ({ do: "end", state: "suppressed", reason, ...(skipped ? { skipped } : {}) });

  // --- Is this person still to be told?
  if (!settings.pushEnabled) return drop("push_off");
  if (!i) return drop("not_live");
  const provisional = i.status === "provisional";
  if (!(i.status === "active" || (provisional && settings.provisionalEnabled && (i.provisional_expires_at ?? 0) > now))) return drop("not_live");
  if (!i.in_rollout) return drop("not_in_rollout");
  const own = f.associations.find((a) => a.show_id === d.show_id);
  if (!own || own.tracking_id !== d.tracking_id) return drop("show_removed");
  if (own.state !== "active") return drop("paused");
  const plan = effectivePlan({ ...f.plan, now });
  if (!eligibleShows(f.associations, plan.plan === "plus").includes(d.show_id) || own.validation === "invalid") return drop("not_eligible");
  if (own.monitored_since === null || own.monitoring_id === null) return drop("not_monitored");
  if (d.kind === REMINDER) return decideReminder(f, plan.validUntil);
  const events = f.events.filter((e) => e.payload.newsSince >= own.monitored_since! && e.detectedAt >= settings.pushSince);
  const event = events[0];
  if (!event) return drop("not_news");
  const payload = event.payload;
  if (d.country !== null && (i.country !== d.country || i.country_changed_at === null || i.country_changed_at > payload.newsSince)) return drop("country_changed");
  if (!f.token?.usable) return drop("no_token");
  if (!tv) return drop("superseded");
  const show = tv.snapshot;

  // --- Is it still true?
  const season = d.season === null ? null : show.seasons.find((s) => s.number === d.season);
  const premiere = d.season === null ? null : premiereOf(show, d.season);
  const sameDate = premiere !== null && premiere.date === payload.premiereDate;
  let expiresAt = d.expires_at;
  if (d.premiere && sameDate) {
    // A premiere that moved takes its alert along, within the 30 days.
    expiresAt = Math.min(alertClose(premiere), event.detectedAt + 30 * 24 * HOUR);
    if (d.kind === "season_premiering" && now < alertClose(premiere) && alertDue(premiere) - now > 30 * MINUTE) {
      return { do: "wait", until: alertDue(premiere), expiresAt };
    }
  }
  if (now >= expiresAt) return { do: "end", state: "expired", reason: "expired" };

  let named = [event.seq];
  let seasons: number[] = [];
  let offers: Offer[] = [];
  switch (d.kind) {
    case "season_announced": {
      const current = events.filter(({ payload: { season: n } }) => show.seasons.some((s) => s.number === n) && premiereOf(show, n!) === null)
        .slice(0, MAX_NAMED);
      if (current.length === 0) return drop("superseded");
      seasons = current.map((e) => e.payload.season!);
      named = current.map((e) => e.seq);
      break;
    }
    case "season_scheduled":
    case "season_date_changed":
      if (!sameDate) return drop("superseded");
      if (f.history?.last_certain === 1 && f.history.last_date === payload.premiereDate) return drop("already_told");
      break;
    case "season_date_withdrawn":
      if (!season || premiere !== null) return drop("superseded");
      break;
    case "season_premiering":
      if (!sameDate) return drop("superseded");
      break;
    case "season_airing": {
      if (!sameDate) return drop("superseded");
      const dates = [payload.premiereDate!, ...(payload.earlierDates ?? [])];
      const earlier = f.premiereAlerts.filter((p) => dates.includes(p.date));
      if (earlier.some((p) => p.state === "apns_accepted")) return drop("premiere_accepted");
      if (earlier.some((p) => p.state === "pending" || p.state === "submitting")) return { do: "wait", until: now + 5 * MINUTE, expiresAt };
      break;
    }
    case "series_ended":
      if (show.status !== "Ended" || show.derived.kind !== "ended") return drop("superseded");
      break;
    default: {
      if (!AVAILABILITY.includes(d.kind) || !f.motn) return drop("superseded");
      if (!f.motn.matched) return drop("match_corrected");
      const listed = new Set(f.motn.offers ?? []);
      offers = (payload.offers ?? []).flatMap((o) => {
        const service = currentName(o.service, f.aliases, (s) => listed.has(offerKey({ ...o, service: s })));
        return service === null ? [] : [{ ...o, service }];
      });
      if (offers.length === 0) return drop("superseded");
    }
  }

  // --- After a restore, old news stays in the app (§7.1). A premiere that is
  //     still ahead is announced even if that repeats an alert.
  const restored = settings.restoredAt;
  if (restored > 0 && !d.premiere) {
    const known = d.kind === "season_airing" ? payload.startedAt ?? 0
      : d.country !== null ? payload.previousCheckAt ?? payload.newsSince : payload.newsSince;
    if (known < restored) return drop("before_restore");
  }
  if (!d.premiere && d.counted_at === null && f.alertsToday >= settings.dailyLimit) return drop("daily_limit", named);

  return {
    do: "send", seq: named[0]!, named, expiresAt, validUntil: plan.validUntil,
    message: messageFor({ kind: d.kind, show, season: d.season, seasons, premiere, offers, names: f.serviceNames, country: i.country, now }),
  };
}

/** The rest for a reminder, which has no event (§4). */
function decideReminder(f: Facts, validUntil: number | null): Decision {
  const { now, delivery: d, settings, tv, history } = f;
  const drop = (reason: string): Decision => ({ do: "end", state: "suppressed", reason });
  if (!settings.remindersEnabled) return drop("reminders_off");
  if (!f.token?.usable) return drop("no_token");
  const premiere = tv ? premiereOf(tv.snapshot, d.season!) : null;
  if (!premiere || premiere.date !== d.premiere_date) return drop("superseded");
  // Somewhere the premiere can be before midnight UTC.
  const expiresAt = Math.min(d.expires_at, premiere.at ?? d.expires_at);
  if (now >= expiresAt) return { do: "end", state: "expired", reason: "expired" };
  // Its own unclear try counts as the reminder, and still gets its extra try.
  if (!history || (history.reminding !== d.id && history.reminded_by !== d.id)) return drop("already_told");
  if (history.alert_waiting) return { do: "wait", until: now + 5 * MINUTE, expiresAt };
  if (history.date_alert_at === null || now - history.date_alert_at < settings.reminderGapMs) return drop("already_told");
  if (d.created_at < settings.pushSince) return drop("push_off");
  if (d.created_at < settings.restoredAt) return drop("before_restore");
  if ((tv!.validatedAt ?? 0) <= now - FRESH_FOR) {
    return now - d.created_at > LATE_LIMIT ? drop("stale") : { do: "wait", until: now + 15 * MINUTE, expiresAt };
  }
  if (d.counted_at === null && f.alertsToday >= settings.dailyLimit) return drop("daily_limit");
  return {
    do: "send", seq: null, named: [], expiresAt, validUntil,
    message: messageFor({ kind: d.kind, show: tv!.snapshot, season: d.season, seasons: [], premiere, offers: [], names: f.serviceNames, country: null, now }),
  };
}

/** An offer as MotN's snapshot holds it: "netflix|subscription|". */
const offerKey = (o: Offer) => `${o.service}|${o.type}|${o.addon ?? ""}`;

/** The service's present ID, following approved renames until one is listed. */
function currentName(service: string, aliases: { old: string; new: string }[], listed: (service: string) => boolean): string | null {
  const seen = new Set<string>();
  for (let next = [service]; next.length > 0;) {
    const at = next.shift()!;
    if (seen.has(at)) continue;
    seen.add(at);
    if (listed(at)) return at;
    next = next.concat(aliases.filter((a) => a.old === at).map((a) => a.new));
  }
  return null;
}
