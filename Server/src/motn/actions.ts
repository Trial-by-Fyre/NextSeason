// The owner's MotN actions (#26 §4.5–4.7): correcting the recorded count, moving
// the account between backends, limits, matches by hand, renamed services and
// confirmed losses. They run as journaled owner requests, like every other
// owner action. `effect` checks its conditions again inside the transaction.

import { NOW_MS } from "../db/sql";
import type { Env } from "../env";
import { monthlyPeriodKey, MOTN_POLICY } from "../quota";
import type { ActionDef, EffectContext, Payload } from "../security/catalog";
import { selfRecord } from "../security/self-record";

type Built = { ok: true; payload: Payload } | { ok: false; reason: string };

const OFF = `COALESCE((SELECT value FROM config WHERE key = 'motn_enabled'), '0') <> '1'`;
const IDLE = `NOT EXISTS (SELECT 1 FROM quota_reservations WHERE provider = 'motn' AND state IN ('reserved','dispatched'))`;
/** Written by these two effects only if they changed the count. The journal
 *  turns it into the new checkpoint (checkpointFromDetail). */
export const NEEDS_DETAIL = new Set(["quota_corrected", "motn_activated"]);

const num = (p: Payload, k: string): number => {
  const v = p[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error(`payload.${k} missing`);
  return v;
};
const str = (p: Payload, k: string): string => {
  const v = p[k];
  if (typeof v !== "string" || v === "") throw new Error(`payload.${k} missing`);
  return v;
};

function recordCheckpoint(c: EffectContext, periodKey: string, epoch: number): D1PreparedStatement {
  return c.db.prepare(
    `UPDATE security_ops SET detail_json = (
       SELECT json_object('checkpoint', json_object('provider', provider, 'periodKey', period_key, 'used', used,
                'provisional', provisional_used, 'hard', hard_limit, 'planning', planning_limit,
                'provisionalLimit', provisional_limit, 'epoch', correction_epoch, 'seen', provider_used_seen))
         FROM quota_buckets WHERE provider = 'motn' AND period_key = ?1 AND correction_epoch = ?2)
      WHERE op_id = ?3 AND ${c.where}`,
  ).bind(periodKey, epoch, c.opId);
}

/** Shows that may be affected are looked up again soon. */
const lookAgain = (c: EffectContext, showsSql: string, ...params: unknown[]) => c.db.prepare(
  `UPDATE motn_shows SET due_at = ${NOW_MS}, attempts = 0, backoff_until = NULL WHERE show_id IN (${showsSql}) AND ${c.where}`,
).bind(...params);

const resolveAlerts = (c: EffectContext, ...keys: string[]) => c.db.prepare(
  `UPDATE alerts SET state = 'resolved', resolved_at = ${NOW_MS} WHERE state = 'open' AND key IN (${keys.map(() => "?").join(", ")}) AND ${c.where}`,
).bind(...keys);

const record = (c: EffectContext) => selfRecord(c.db, c.where, c.subject, c.opId);

export const MOTN_ACTIONS: Record<string, ActionDef> = {
  // Not replayed after a restore: the checkpoint already carries the result.
  quota_corrected: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      if (c.mode === "replay") return record(c);
      const used = num(p, "used");
      return [
        c.db.prepare(
          `UPDATE quota_buckets SET used = ?1, provisional_used = MIN(provisional_used, ?1), provider_used_seen = ?1,
             counted_at_seen = ?1, correction_epoch = ?2, reading_since = NULL, recovering = 0, unsaved_used = NULL
            WHERE provider = 'motn' AND period_key = ?3 AND correction_epoch = ?2 - 1 AND reserved = 0
              AND used >= ?1 AND provider_used_seen <= ?1 AND COALESCE(unsaved_used, 0) <= ?1 AND ${OFF} AND ${IDLE} AND ${c.where}`,
        ).bind(used, num(p, "epoch"), str(p, "periodKey")),
        recordCheckpoint(c, str(p, "periodKey"), num(p, "epoch")),
        ...record(c),
      ];
    },
  },
  // This backend takes over the account. Its counts, like a correction, start a
  // new epoch; after a restore they come back from the checkpoint.
  motn_activated: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const activate = (condition: string) => c.db.prepare(
        // After a restore the account was here all along, so what came out
        // meanwhile is still news.
        `UPDATE provider_state SET activated_at = ${p.restored === true ? `COALESCE(restored_activation, ${NOW_MS})` : NOW_MS},
           restored_activation = NULL, resumed_at = ${NOW_MS}, stopped_reason = NULL, stopped_at = NULL,
           bad_headers = 0 WHERE provider = 'motn' AND activated_at IS NULL AND ${condition}`,
      );
      if (c.mode === "replay") return [activate(c.where).bind(), ...record(c)];
      const period = str(p, "periodKey");
      const epoch = num(p, "epoch");
      const ready = `${OFF} AND ${IDLE} AND (SELECT activated_at FROM provider_state WHERE provider = 'motn') IS NULL`;
      return [
        c.db.prepare(
          `INSERT INTO quota_buckets (provider, period_key, hard_limit, planning_limit, provisional_limit, used, provisional_used,
             correction_epoch, provider_used_seen, counted_at_seen)
           SELECT 'motn', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?5 WHERE ${ready} AND ${c.where}
           ON CONFLICT (provider, period_key) DO UPDATE SET
             used = MAX(used, excluded.used), provisional_used = MAX(provisional_used, excluded.provisional_used),
             correction_epoch = excluded.correction_epoch, provider_used_seen = MAX(provider_used_seen, excluded.provider_used_seen),
             counted_at_seen = MAX(used, excluded.used), confirmed_at = NULL, reading_since = NULL, recovering = 0, unsaved_used = NULL
             WHERE quota_buckets.correction_epoch = excluded.correction_epoch - 1`,
        ).bind(period, num(p, "hard"), num(p, "planning"), num(p, "provisionalLimit"), num(p, "used"), num(p, "provisional"), epoch,
          num(p, "seen")),
        activate(`EXISTS (SELECT 1 FROM quota_buckets WHERE provider = 'motn' AND period_key = ?1 AND correction_epoch = ?2) AND ${c.where}`)
          .bind(period, epoch),
        recordCheckpoint(c, period, epoch),
        resolveAlerts(c, "motn_waits_after_restore"),
        ...record(c),
      ];
    },
  },
  motn_deactivated: {
    applyWhenUncertain: () => true,
    effect: (c) => [
      c.db.prepare(`UPDATE config SET value = '0' WHERE key = 'motn_enabled' AND ${c.where}`),
      c.db.prepare(`UPDATE provider_state SET activated_at = NULL, restored_activation = NULL WHERE provider = 'motn' AND ${c.where}`),
      resolveAlerts(c, "motn_waits_after_restore"),
      ...record(c),
    ],
  },
  motn_limits: {
    applyWhenUncertain: (p) => ["hard", "planning", "provisional"].every((k) => num(p, k) <= num((p.previous ?? {}) as Payload, k)),
    effect(c, p) {
      const [hard, planning, provisional] = [num(p, "hard"), num(p, "planning"), num(p, "provisional")];
      return [
        ...Object.entries({ motn_hard_limit: hard, motn_planning_limit: planning, motn_provisional_limit: provisional }).map(([key, value]) =>
          c.db.prepare(
            `INSERT INTO config (key, value) SELECT ?1, ?2 WHERE ${c.where} ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          ).bind(key, String(value))),
        c.db.prepare(
          `UPDATE quota_buckets SET hard_limit = ?1, planning_limit = ?2, provisional_limit = ?3
            WHERE provider = 'motn' AND period_key = ?4 AND ${c.where}`,
        ).bind(hard, planning, provisional, str(p, "periodKey")),
        ...record(c),
      ];
    },
    missingRow: () => [],
  },
  // MotN's show for a TVMaze show, by hand. No ID: back to the IMDb ID.
  motn_show_matched: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const show = num(p, "showId");
      return [
        typeof p.lookupId === "string"
          ? c.db.prepare(
              `INSERT INTO motn_show_matches (show_id, lookup_id) SELECT ?1, ?2 WHERE ${c.where}
               ON CONFLICT (show_id) DO UPDATE SET lookup_id = excluded.lookup_id`,
            ).bind(show, p.lookupId)
          : c.db.prepare(`DELETE FROM motn_show_matches WHERE show_id = ? AND ${c.where}`).bind(show),
        c.db.prepare(`UPDATE motn_shows SET tv_revision = NULL WHERE show_id = ? AND ${c.where}`).bind(show),
        lookAgain(c, "?", show),
        ...record(c),
      ];
    },
    missingRow: () => [],
  },
  // A season by hand. Season 0: never match it. No season: back to automatic.
  motn_season_matched: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const show = num(p, "showId");
      return [
        typeof p.season === "number"
          ? c.db.prepare(
              `INSERT INTO motn_season_matches (show_id, title, season) SELECT ?1, ?2, ?3 WHERE ${c.where}
               ON CONFLICT (show_id, title) DO UPDATE SET season = excluded.season`,
            ).bind(show, str(p, "title"), num(p, "season"))
          : c.db.prepare(`DELETE FROM motn_season_matches WHERE show_id = ? AND title = ? AND ${c.where}`).bind(show, str(p, "title")),
        lookAgain(c, "?", show),
        ...record(c),
      ];
    },
    missingRow: () => [],
  },
  // Approved: the new service ID is the old one renamed. Rejected: it isn't.
  motn_alias_decided: {
    applyWhenUncertain: () => false,
    effect(c, p) {
      const [country, before, after] = [str(p, "country"), str(p, "oldService"), str(p, "newService")];
      return [
        c.db.prepare(
          `INSERT INTO motn_aliases (country, old_service, new_service, approved, decided_at) SELECT ?1, ?2, ?3, ?4, ${NOW_MS} WHERE ${c.where}
           ON CONFLICT (country, old_service, new_service) DO UPDATE SET approved = excluded.approved, decided_at = excluded.decided_at`,
        ).bind(country, before, after, num(p, "approved")),
        c.db.prepare(
          `UPDATE alerts SET state = 'resolved', resolved_at = ${NOW_MS} WHERE state = 'open' AND ${c.where}
             AND EXISTS (SELECT 1 FROM (SELECT CASE WHEN ?1 = '*' THEN substr(key, instr(key, ':') + 1, 2) ELSE ?1 END AS country)
               WHERE key = 'motn_service_gone:' || country || ':' || ?2 OR key = 'motn_rename:' || country || ':' || ?2 || ':' || ?3
                  OR (?3 = '*' AND substr(key, 1, length(?2) + 16) = 'motn_rename:' || country || ':' || ?2 || ':'))`,
        ).bind(country, before, after),
        lookAgain(c, `SELECT show_id FROM motn_presence WHERE service = ?1 AND (?2 = '*' OR country = ?2)`, before, country),
        ...record(c),
      ];
    },
    missingRow: () => [],
  },
  // The loss of a service that many shows lost at once is real.
  motn_freeze_confirmed: {
    applyWhenUncertain: () => false,
    effect: (c, p) => [
      c.db.prepare(
        `UPDATE motn_freezes SET resolution = 'confirmed', ends_at = MIN(ends_at, ${NOW_MS})
          WHERE country = ? AND service = ? AND resolution IS NULL AND ends_at > ${NOW_MS} AND ${c.where}`,
      ).bind(str(p, "country"), str(p, "service")),
      resolveAlerts(c, `motn_freeze:${str(p, "country")}:${str(p, "service")}`),
      ...record(c),
    ],
  },
};

const PERIOD = /^\d{4}-\d{2}@\d{1,2}$/;
const COUNTRY = /^([A-Z]{2}|\*)$/;
const SERVICE = /^[\w.+-]{1,80}$/;
const LOOKUP = /^(tt\d{5,12}|\d{1,12})$/;
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000;

interface Bucket {
  used: number; provisional_used: number; correction_epoch: number; provider_used_seen: number; unsaved_used: number | null;
}
interface State { period: string; bucket: Bucket | null; saved: { correction_epoch: number; provider_used_seen: number } | null; active: boolean; restored: boolean; on: boolean; open: boolean; limits: { hard: number; planning: number; provisional: number } }

async function readState(env: Env): Promise<State> {
  // Not the cached flags: the owner may have changed a value a moment ago.
  const { results } = await env.DB.prepare(`SELECT key, value FROM config WHERE key LIKE 'motn\\_%' ESCAPE '\\'`)
    .all<{ key: string; value: string }>();
  const config = new Map(results.map((r) => [r.key, r.value]));
  const row = await env.DB.prepare(
    `SELECT ${NOW_MS} AS now, NOT ${IDLE} AS open, (SELECT activated_at IS NOT NULL FROM provider_state WHERE provider = 'motn') AS active,
       (SELECT restored_activation IS NOT NULL FROM provider_state WHERE provider = 'motn') AS restored`,
  ).first<{ now: number; open: number; active: number; restored: number }>();
  const period = monthlyPeriodKey(row!.now, Number(config.get("motn_cycle_anchor_day") ?? 1));
  return {
    period, active: row!.active === 1, restored: row!.restored === 1, open: row!.open === 1, on: config.get("motn_enabled") === "1",
    limits: {
      hard: Number(config.get("motn_hard_limit") ?? MOTN_POLICY.hardLimit),
      planning: Number(config.get("motn_planning_limit") ?? MOTN_POLICY.planningLimit),
      provisional: Number(config.get("motn_provisional_limit") ?? MOTN_POLICY.provisionalLimit),
    },
    bucket: await env.DB.prepare(`SELECT used, provisional_used, correction_epoch, provider_used_seen, unsaved_used FROM quota_buckets WHERE provider = 'motn' AND period_key = ?`)
      .bind(period).first<Bucket>(),
    saved: await env.JOURNAL.prepare(`SELECT correction_epoch, provider_used_seen FROM quota_checkpoints WHERE provider = 'motn' AND period_key = ?`)
      .bind(period).first(),
  };
}

const epochsAgree = (s: State) => (s.bucket?.correction_epoch ?? 0) === (s.saved?.correction_epoch ?? 0);

/** Why a config-set may not be applied, or null. */
export async function motnConfigRefusal(env: Env, key: string, value: string): Promise<string | null> {
  if (key === "motn_cycle_anchor_day") {
    // Another day is another period, which would start counting at zero.
    if (!/^([1-9]|1\d|2[0-8])$/.test(value)) return "bad_config";
    return (await readState(env)).active ? "motn_active" : null;
  }
  if (key !== "motn_enabled" || value !== "1") return null;
  const state = await readState(env);
  if (!state.active) return "not_activated";
  const unfinished = await env.JOURNAL.prepare(
    `SELECT 1 AS u FROM journal WHERE subject = 'provider:motn' AND (outcome = 'pending' OR (outcome = 'uncertain' AND reviewed_at IS NULL)) LIMIT 1`,
  ).first();
  return unfinished || !epochsAgree(state) ? "correction_unresolved" : null;
}

export async function buildMotnPayload(env: Env, subject: string, action: string, args: Payload): Promise<Built> {
  const no = (reason: string): Built => ({ ok: false, reason });
  if (["quota_corrected", "motn_activated", "motn_deactivated", "motn_limits"].includes(action)) {
    if (subject !== "provider:motn") return no("bad_subject");
    const state = await readState(env);
    const epoch = (state.bucket?.correction_epoch ?? 0) + 1;
    if (action === "motn_limits") {
      const { hard, planning, provisional } = args;
      if (!count(hard) || !count(planning) || !count(provisional) || hard === 0) return no("bad_args");
      if (provisional > planning || planning > hard) return no("limits_out_of_order");
      return { ok: true, payload: { hard, planning, provisional, periodKey: state.period, previous: state.limits } };
    }
    if (state.on) return no("motn_is_on");
    if (state.open) return no("reservation_open");
    if (action === "motn_deactivated") return state.active || state.restored ? { ok: true, payload: {} } : no("not_activated");
    if (args.periodKey !== state.period) return no("not_the_current_period");
    if (!epochsAgree(state)) return no("correction_unresolved");
    if (!count(args.used)) return no("bad_args");
    const seen = Math.max(state.bucket?.provider_used_seen ?? 0, state.bucket?.unsaved_used ?? 0, state.saved?.provider_used_seen ?? 0);
    if (action === "quota_corrected") {
      if (!state.bucket || args.used > state.bucket.used) return no("higher_than_recorded");
      if (args.used < seen) return no("lower_than_provider");
      return { ok: true, payload: { periodKey: state.period, used: args.used, epoch } };
    }
    if (state.active) return no("already_activated");
    const restored = args.restored === true;
    if (restored && !state.restored) return no("not_restored");
    // Not a first time or a handover. To hand the account over, deactivate first.
    if (!restored && state.restored) return no("waits_after_restore");
    // `used` is the dashboard's figure. The record comes from the backend that
    // had the account. Without one, provisional counts as fully used.
    const given = args.record as Payload | null | undefined;
    let recordUsed = 0;
    // The checkpoint has the provisional count after a restore.
    let provisional = args.first === true || restored ? 0 : state.limits.provisional;
    if (given) {
      if (typeof given.periodKey !== "string" || !PERIOD.test(given.periodKey) || !count(given.used) || !count(given.provisional)) return no("bad_record");
      if (given.periodKey > state.period) return no("bad_record");
      const same = given.periodKey === state.period; // else that backend made no call this period
      recordUsed = same ? given.used : 0;
      provisional = same ? given.provisional : 0;
    }
    return { ok: true, payload: {
      periodKey: state.period, epoch, seen: args.used, ...(restored ? { restored: true } : {}),
      used: Math.max(args.used, recordUsed, state.bucket?.used ?? 0, seen),
      provisional: Math.max(provisional, state.bucket?.provisional_used ?? 0),
      hard: state.limits.hard, planning: state.limits.planning, provisionalLimit: state.limits.provisional,
    } };
  }

  const [kind, a, b] = subject.split(":");
  if (action === "motn_show_matched" || action === "motn_season_matched") {
    const showId = Number(a);
    if (kind !== "show" || !Number.isSafeInteger(showId) || showId < 1) return no("bad_subject");
    if (action === "motn_show_matched") {
      const lookupId = args.lookupId ?? null;
      return lookupId === null || (typeof lookupId === "string" && LOOKUP.test(lookupId))
        ? { ok: true, payload: { showId, lookupId } } : no("bad_args");
    }
    const { title } = args;
    const season = args.season ?? null;
    if (typeof title !== "string" || title === "" || title.length > 200 || !(season === null || count(season))) return no("bad_args");
    return { ok: true, payload: { showId, title, season } };
  }
  if (!COUNTRY.test(a ?? "") || !SERVICE.test(b ?? "")) return no("bad_subject");
  if (action === "motn_alias_decided" && kind === "motn-alias") {
    const { newService, approved } = args;
    // '*' with a rejection: the old service is simply gone.
    if (typeof newService !== "string" || !(SERVICE.test(newService) || (newService === "*" && approved === 0)) || (approved !== 0 && approved !== 1)) return no("bad_args");
    if (newService === b) return no("bad_args");
    return { ok: true, payload: { country: a, oldService: b, newService, approved } };
  }
  if (action === "motn_freeze_confirmed" && kind === "motn-freeze") {
    const active = await env.DB.prepare(
      `SELECT 1 AS f FROM motn_freezes WHERE country = ? AND service = ? AND resolution IS NULL AND ends_at > ${NOW_MS}`,
    ).bind(a, b).first();
    return active ? { ok: true, payload: { country: a, service: b } } : no("no_freeze");
  }
  return no("bad_subject");
}
