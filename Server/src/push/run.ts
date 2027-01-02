// One run of the sender (#27 §3.2): at most one at a time per backend. It takes
// due deliveries in groups of six, decides each from one consistent read,
// claims them only if nothing the decision used has changed, and sends.

import { Breaker, acquireRunner, releaseRunner } from "../breaker";
import { mustCommit, readAll, readBatch, type WriteContext } from "../db/guarded";
import { newId, NOW_MS, sqlId } from "../db/sql";
import { inRolloutSql, LIVE } from "../demand";
import { subscriptionFacts, subscriptionFactsSql, type LinkInput } from "../entitlements/plan";
import { linkAccountOkSql } from "../entitlements/links";
import { readJournalFlagsUncached, runJournaled } from "../journal";
import { errorCode, log } from "../log";
import { quietly, raiseAlert, resolveAlert } from "../ops";
import { effectStatements } from "../security/catalog";
import { endPending } from "../security/sql";
import type { ShowSnapshot } from "../tvmaze/seasons";
import {
  collapseId, openToken, payloadFor, READINESS_PAYLOAD, RENEW_AFTER, RENEW_NOT_BEFORE, sealToken, send, setupOf, signProviderToken,
  type Answer, type Fetcher, type Keys,
} from "./apns";
import { USABLE_TOKEN } from "./fanout";
import { acceptedSince, outcomeStatements, type Outcome, type Try } from "./outcome";
import { createReminders, dateNewsWaiting, REMINDER } from "./reminder";
import { decide, type DeliveryRow, type EventPayload, type Facts } from "./rules";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PROVIDER = "apns";
const GROUP = 6;
const DUE_PAGE = 50;
const RUN_MS = 50_000;
/** Each group costs about ten database calls of the 10,000 a run may make. */
const MAX_GROUPS = 200;
/** Longer than a run and its last requests. An unfinished try this old is dead. */
const LEASE_MS = 3 * MINUTE;
const CLAIM_TO_SEND_MS = 5000;
const WINDOW = 200;
const MAX_BAD = 10; // 5% of the window
const MAX_BAD_IN_ROW = 20;
const TRIAL_AFTER = 3;
const READINESS_EVERY = 6 * HOUR;
const READINESS_TRIES = 3;
const READINESS_RETRY = 15 * MINUTE;
/** Readiness is never valid for longer, so the app has looked again by then. */
const READINESS_LIMIT = 72 * HOUR;

export interface PushDeps {
  fetcher: Fetcher;
  /** Measures elapsed time only. Everything stored uses the database's clock. */
  clock: () => number;
}
export const defaultPushDeps: PushDeps = { fetcher: (url, init) => fetch(url, init), clock: () => Date.now() };

export interface Databases { db: D1Database; journal: D1Database }
export interface PushSummary {
  skipped?: string;
  requests: number; accepted: number; ambiguous: number; refused: number; suppressed: number; expired: number;
  reminders: number; background: number;
}

interface State {
  provider_token: string | null; provider_token_at: number | null; paused_until: number | null; pauses: number;
  recent: string; disabling_stopped_at: number | null; disabling_on: number; push_on: number; dispatch_on: number;
  fault_code: string | null; fault_setup: string | null; fault_at: number | null; fault_check_at: number | null; now: number;
}
interface Ready { id: string; due: number; before: number | null; token: string; registration: string }
interface Claimed extends Try { facts: Facts; premiere: boolean; push: Parameters<typeof send>[3] }

export async function runPush(dbs: Databases, ctx: WriteContext, keys: Keys | null, deps: PushDeps = defaultPushDeps): Promise<PushSummary> {
  const run = new Run(dbs, ctx, keys, deps);
  if (!(await acquireRunner(dbs.db, ctx, PROVIDER, LEASE_MS))) return { ...run.summary, skipped: "busy" };
  try {
    await run.all();
  } finally {
    await releaseRunner(dbs.db, ctx, PROVIDER);
  }
  return run.summary;
}

/** A registration that failed for an unclear reason is left alone for a while,
 *  unless our setup (?1) has changed since. */
const HELD = `(COALESCE(t.retry_at, 0) > ${NOW_MS} AND t.failing_registration_id = t.registration_id AND t.failing_setup = ?1)`;

/** The app registered after the moment since which Apple calls the token invalid. */
const outdated = (c: Claimed, a: Answer & { is: "gone" }) => a.since !== null && c.facts.token!.registeredAt > a.since;

class Run {
  readonly summary: PushSummary = { requests: 0, accepted: 0, ambiguous: 0, refused: 0, suppressed: 0, expired: 0, reminders: 0, background: 0 };
  private state!: State;
  private breaker!: Breaker;
  private token = "";
  private readonly started: number;
  private readonly setup: string;
  /** Renewed once in this run because Apple called the token expired. */
  private renewed = false;
  private stop = false;
  private readonly lost = new Map<string, number>();

  constructor(private dbs: Databases, private ctx: WriteContext, private keys: Keys | null, private deps: PushDeps) {
    this.started = deps.clock();
    this.setup = keys ? setupOf(keys) : "";
  }

  private get db() { return this.dbs.db; }
  private readonly lease = () => `EXISTS (SELECT 1 FROM provider_state WHERE provider = '${PROVIDER}'
    AND lease_owner = ${sqlId(this.ctx.owner)} AND lease_until > ${NOW_MS})`;

  async all(): Promise<void> {
    await this.recover();
    await this.load();
    if (!this.state.push_on) {
      await mustCommit(this.db, this.ctx, (g) => [endPending(this.db, g.where, "push_off")]);
      this.summary.skipped = "push_off";
      // Phones still have to hear that their local alerts are needed again.
      if (!this.keys || !this.state.dispatch_on || (await this.ready(1)).length === 0) return;
    } else {
      if (this.state.disabling_stopped_at !== null && this.state.disabling_on) await this.journalStop();
      await this.expire();
    }
    if (!this.state.dispatch_on) { this.summary.skipped = "paused"; return; }
    if (this.state.push_on) {
      try {
        this.summary.reminders = await createReminders(this.db, this.ctx);
      } catch (error) {
        // Other alerts mustn't wait for a repair of this one.
        log("push_reminders_failed", { code: errorCode(error) });
        await quietly(() => raiseAlert(this.db, this.ctx, "push_defect:reminders", "warning"));
      }
    }
    if (!this.keys) {
      await raiseAlert(this.db, this.ctx, "push_key_missing", "critical");
      this.summary.skipped = "no_key";
      return;
    }
    await resolveAlert(this.db, this.ctx, "push_key_missing");
    if (this.state.paused_until !== null && this.state.paused_until > this.state.now) { this.summary.skipped = "token_updates"; return; }
    this.breaker = await Breaker.load(this.db, this.ctx, PROVIDER, 15 * MINUTE, 2 * HOUR);
    if (!this.breaker.allows(this.state.now)) this.summary.skipped = "outage";
    else {
      if (this.state.push_on) await this.sendAll();
      await quietly(() => this.sendReadiness());
    }
    await quietly(() => this.watchQueue());
  }

  // ------------------------------------------------------- before sending
  /** Tries of a run that died are like tries without an answer. */
  private async recover(): Promise<void> {
    const dead = await readAll<Try>(this.ctx, this.db.prepare(
      `SELECT a.id AS attemptId, d.id AS deliveryId, d.installation_id AS installationId, a.registration_id AS registrationId, a.setup
         FROM deliveries d JOIN delivery_attempts a ON a.id = d.attempt_id
        WHERE d.state = 'submitting' AND d.claimed_at < ${NOW_MS} - ${LEASE_MS} LIMIT 200`));
    if (dead.length === 0) return;
    await mustCommit(this.db, this.ctx, (g) => dead.flatMap((t) =>
      outcomeStatements(this.db, g.where, t, { is: "unknown", status: null, reason: "run_died" }, false)));
    this.summary.ambiguous += dead.length;
  }

  private async load(): Promise<void> {
    const on = (key: string) => `(SELECT value FROM config WHERE key = '${key}') = '1'`;
    this.state = (await this.db.prepare(
      `SELECT *, ${on("push_enabled")} AS push_on, ${on("dispatch_enabled")} AS dispatch_on, ${on("token_disabling_enabled")} AS disabling_on,
              ${NOW_MS} AS now FROM push_state WHERE id = 1`).first<State>())!;
  }

  /** Premiere alerts are left to `decide`, because their premiere may have moved. */
  private async expire(): Promise<void> {
    const [done] = await mustCommit(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE deliveries SET state = CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'expired' END, reason = COALESCE(reason, 'expired'),
              updated_at = ${NOW_MS} WHERE state = 'pending' AND premiere = 0 AND expires_at <= ${NOW_MS} AND ${g.where}`)]);
    this.summary.expired += done!.meta.changes;
  }

  // -------------------------------------------------------- provider token
  private async loadToken(): Promise<void> {
    const { provider_token: sealed, provider_token_at: at, now } = this.state;
    const open = sealed !== null && at !== null ? await openToken(this.keys!, sealed, at) : null;
    if (open !== null && now - at! < RENEW_AFTER) this.token = open;
    else await this.renewToken(now);
  }

  private async renewToken(now: number): Promise<void> {
    const token = await signProviderToken(this.keys!, now);
    const sealed = await sealToken(this.keys!, token, now);
    await this.saveState(`provider_token = ?1, provider_token_at = ?2`, sealed, now);
    this.state.provider_token = sealed;
    this.state.provider_token_at = now;
    this.token = token;
  }

  private async saveState(set: string, ...params: unknown[]): Promise<void> {
    await mustCommit(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE push_state SET ${set} WHERE id = 1 AND ${this.lease()} AND ${g.where}`).bind(...params)]);
  }

  // --------------------------------------------------------------- sending
  private async sendAll(): Promise<void> {
    if (!this.token) await this.loadToken();
    const s = this.state;
    // A different key, host or topic may be the repair: look at once.
    const fault = s.fault_code !== null;
    if (fault && s.fault_setup === this.setup && (s.fault_check_at ?? 0) > s.now) { this.summary.skipped = "fault"; return; }
    if (fault && (await this.due(1)).length === 0) { this.summary.skipped = "fault"; return; }
    if (fault || !this.breaker.clean) {
      if (!(await this.probe())) return;
    }
    // After a fault only an accepted alert shows that it is over, and with many
    // failing registrations only one that our setup is right (§3.6, §3.7).
    let careful = fault || (await this.inTrial());
    for (let group = 0, tried = 0; group < MAX_GROUPS && !this.stop && this.deps.clock() - this.started < RUN_MS; group++) {
      if (careful && tried >= GROUP) break;
      const ids = await this.due(careful ? 1 : GROUP, careful);
      if (ids.length === 0) break;
      const claimed = await this.claim(ids);
      if (claimed.length === 0) continue;
      const before = this.summary.accepted;
      const unclear = await this.sendGroup(claimed);
      tried++;
      if (unclear && !careful && (await this.inTrial())) {
        careful = true;
        tried = 0;
        continue;
      }
      if (careful && this.summary.accepted > before) {
        careful = false;
        if (fault) await this.faultOver();
        await resolveAlert(this.db, this.ctx, "push_trial");
      }
    }
    if (fault && careful) await this.faultAgain(null);
  }

  /** Many registrations fail and Apple has accepted nothing lately, so nobody
   *  can say whether the tokens or our setup are wrong. */
  private async inTrial(): Promise<boolean> {
    const row = (await this.db.prepare(
      `SELECT (SELECT COUNT(*) FROM apns_tokens WHERE failing_registration_id = registration_id AND failing_setup = ?1 AND retry_at IS NOT NULL) AS failing,
              EXISTS (SELECT 1 FROM delivery_attempts WHERE setup = ?1 AND outcome = 'accepted' AND finished_at > ${NOW_MS} - ${DAY}) AS proven`,
    ).bind(this.setup).first<{ failing: number; proven: number }>())!;
    const trial = row.failing >= TRIAL_AFTER && !row.proven;
    if (trial) await raiseAlert(this.db, this.ctx, "push_trial", "critical");
    else await resolveAlert(this.db, this.ctx, "push_trial");
    return trial;
  }

  /** The next due alerts, premieres first, one per installation. `careful`:
   *  registrations that haven't failed come first and the others take turns, or
   *  a few dead tokens could be all that is ever tried. */
  private async due(limit: number, careful = false): Promise<string[]> {
    const turn = careful ? `CASE WHEN t.failing_registration_id = t.registration_id AND t.failing_setup = ?1 THEN COALESCE(t.retry_at, 1) ELSE 0 END, ` : "";
    const chosen = new Map<string, string>();
    // Again without those found, if one installation fills a whole page.
    for (let more = true; more && chosen.size < limit;) {
      const rows = await readAll<{ id: string; installation_id: string }>(this.ctx, this.db.prepare(
        `SELECT d.id, d.installation_id FROM deliveries d LEFT JOIN apns_tokens t ON t.installation_id = d.installation_id
          WHERE d.state = 'pending' AND d.due_at <= ${NOW_MS}
            AND NOT ${HELD} AND d.installation_id NOT IN (SELECT value FROM json_each(?2))
          ORDER BY ${turn}d.premiere DESC, d.due_at LIMIT ${DUE_PAGE}`).bind(this.setup, JSON.stringify([...chosen.keys()])));
      for (const r of rows) if (chosen.size < limit && !chosen.has(r.installation_id)) chosen.set(r.installation_id, r.id);
      more = rows.length === DUE_PAGE;
    }
    return [...chosen.values()];
  }

  /** Decides each alert and claims those to send (§3.2 steps 4 and 5). */
  private async claim(ids: string[]): Promise<Claimed[]> {
    const { facts, broken, dispatchOn, epoch, eventKeys } = await readFacts(this.db, this.ctx, ids);
    if (!dispatchOn) {
      this.stop = true;
      this.summary.skipped = "paused";
      return [];
    }
    const out: Claimed[] = [];
    const plans: ((where: string) => D1PreparedStatement[])[] = [];
    for (const f of facts) {
      const d = f.delivery;
      let decision: ReturnType<typeof decide>;
      try {
        decision = decide(f);
      } catch (error) {
        log("push_undecidable", { code: errorCode(error) });
        broken.push(d.id);
        continue;
      }
      const stillPending = `id = ?1 AND state = 'pending' AND ${this.lease()}`;
      if (decision.do === "wait") {
        plans.push((where) => [this.db.prepare(
          `UPDATE deliveries SET due_at = ?2, expires_at = ?3, updated_at = ${NOW_MS} WHERE ${stillPending} AND ${where}`,
        ).bind(d.id, decision.until, decision.expiresAt)]);
        continue;
      }
      if (decision.do === "end") {
        this.summary[decision.state]++;
        if (decision.reason === "daily_limit") await quietly(() => raiseAlert(this.db, this.ctx, "push_daily_limit", "warning"));
        plans.push((where) => [this.db.prepare(
          `UPDATE deliveries SET state = CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE ?2 END, reason = ?3, skipped_seqs = ?4, updated_at = ${NOW_MS}
            WHERE ${stillPending} AND ${where}`).bind(d.id, decision.state, decision.reason, decision.skipped ? JSON.stringify(decision.skipped) : null)]);
        continue;
      }
      const attemptId = newId();
      const token = f.token!;
      const claimed: Claimed = {
        attemptId, deliveryId: d.id, installationId: d.installation_id, registrationId: token.registration, setup: this.setup,
        facts: f, premiere: d.premiere === 1,
        push: {
          apnsId: newId(), deviceToken: token.token, expiresAt: decision.expiresAt,
          collapseId: await collapseId(d, eventKeys.get(d.event_seq!) ?? d.alert_key),
          payload: payloadFor(decision.message, d.show_id, decision.seq === null ? null
            : { epoch, seq: decision.seq, ...(decision.named.join() === String(decision.seq) ? {} : { seqs: decision.named }) }),
        },
      };
      out.push(claimed);
      const own = f.associations.find((a) => a.show_id === d.show_id)!;
      const config = (key: string) => `(SELECT value FROM config WHERE key = '${key}')`;
      // Nothing the decision used may have changed, by the database's clock.
      plans.push((where) => [
        this.db.prepare(
          `UPDATE deliveries SET state = 'submitting', attempt_id = ?2, attempts = attempts + 1, claimed_at = ${NOW_MS}, updated_at = ${NOW_MS}, expires_at = ?3
            WHERE ${stillPending} AND ?3 > ${NOW_MS} AND COALESCE(?4, ${NOW_MS} + 1) > ${NOW_MS}
              AND ${config("push_enabled")} = '1' AND ${config("dispatch_enabled")} = '1'
              AND CAST(${config("push_enabled_since")} AS INTEGER) = ?5 AND CAST(${config("push_restored_at")} AS INTEGER) = ?6
              AND EXISTS (SELECT 1 FROM installations i WHERE i.id = deliveries.installation_id AND i.projection_token IS ?7
                    AND ${LIVE} AND ${inRolloutSql("i.id")})
              AND EXISTS (SELECT 1 FROM watchlist_associations a WHERE a.installation_id = deliveries.installation_id AND a.show_id = deliveries.show_id
                    AND a.tracking_id = deliveries.tracking_id AND a.monitoring_id = ?8 AND a.monitored_since IS NOT NULL)
              AND EXISTS (SELECT 1 FROM apns_tokens t WHERE t.installation_id = deliveries.installation_id AND t.registration_id = ?9 AND ${USABLE_TOKEN})
              AND (SELECT write_seq FROM provider_snapshots WHERE show_id = deliveries.show_id AND provider = 'tvmaze' AND scope = '') = ?10
              AND (?11 IS NULL OR (SELECT write_seq FROM provider_snapshots WHERE show_id = deliveries.show_id AND provider = 'motn' AND scope = '') = ?11)
              AND (?12 = 0 OR (${config("reminder_enabled")} = '1' AND EXISTS (SELECT 1 FROM season_push_history h WHERE h.installation_id = deliveries.installation_id
                    AND h.show_id = deliveries.show_id AND h.season = deliveries.season AND h.date_alert_at = ?13
                    AND (h.reminding = deliveries.id OR h.reminded_by = deliveries.id) AND NOT ${dateNewsWaiting("h")})))
              AND ${where}`,
        ).bind(d.id, attemptId, decision.expiresAt, decision.validUntil, f.settings.pushSince, f.settings.restoredAt,
          f.installation!.projection_token, own.monitoring_id, token.registration, f.tv!.seq, f.motn?.seq ?? null,
          d.kind === REMINDER ? 1 : 0, f.history?.date_alert_at ?? null),
        this.db.prepare(
          `INSERT INTO delivery_attempts (id, delivery_id, attempt, apns_id, token_version, registration_id, setup, named_seqs, started_at)
           SELECT ?2, id, attempts, ?3, ?4, ?5, ?6, ?7, ${NOW_MS} FROM deliveries WHERE id = ?1 AND attempt_id = ?2 AND state = 'submitting' AND ${where}`,
        ).bind(d.id, attemptId, claimed.push.apnsId, token.version, token.registration, this.setup, JSON.stringify(decision.named)),
      ]);
    }
    if (broken.length > 0) {
      // Ours to repair. It mustn't keep the others waiting.
      await quietly(() => raiseAlert(this.db, this.ctx, "push_defect:undecidable", "warning"));
      plans.push((where) => [this.db.prepare(
        `UPDATE deliveries SET state = CASE WHEN expires_at > ${NOW_MS} THEN 'pending' WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'expired' END,
                reason = 'undecidable', due_at = ${NOW_MS} + ${HOUR}, updated_at = ${NOW_MS}
          WHERE id IN (SELECT value FROM json_each(?1)) AND state = 'pending' AND ${this.lease()} AND ${where}`).bind(JSON.stringify(broken))]);
    }
    const claimedAt = this.deps.clock();
    if (plans.length > 0) await mustCommit(this.db, this.ctx, (g) => plans.flatMap((p) => p(g.where)));
    const won = new Set((await readAll<{ id: string }>(this.ctx, this.db.prepare(
      `SELECT attempt_id AS id FROM deliveries WHERE id IN (SELECT value FROM json_each(?1)) AND state = 'submitting'`,
    ).bind(JSON.stringify(out.map((c) => c.deliveryId))))).map((r) => r.id));
    const mine = out.filter((c) => won.has(c.attemptId));

    // Something changed: decide again from fresh data, and after three times
    // leave it for a minute.
    const losers = out.filter((c) => !won.has(c.attemptId)).filter((c) => {
      const times = (this.lost.get(c.deliveryId) ?? 0) + 1;
      this.lost.set(c.deliveryId, times % 3);
      return times >= 3;
    }).map((c) => c.deliveryId);
    if (losers.length > 0) {
      await mustCommit(this.db, this.ctx, (g) => [this.db.prepare(
        `UPDATE deliveries SET due_at = ${NOW_MS} + ${MINUTE} WHERE state = 'pending' AND id IN (SELECT value FROM json_each(?1)) AND ${g.where}`,
      ).bind(JSON.stringify(losers))]);
    }
    if (mine.length === 0) return [];

    if (!(await this.maySend(claimedAt))) {
      await this.record(mine.map((c) => [c, { is: "put_back", status: null, reason: "not_sent" }]));
      return [];
    }
    return mine;
  }

  /** The last look before a request: no restore has begun, and the claim is fresh. */
  private async maySend(claimedAt: number): Promise<boolean> {
    const maintenance = (await readJournalFlagsUncached(this.dbs.journal)).maintenanceMode;
    this.stop ||= maintenance;
    return !maintenance && this.deps.clock() - claimedAt <= CLAIM_TO_SEND_MS;
  }

  private async databaseNow(): Promise<number> {
    return (await this.db.prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>())!.now;
  }

  private request(c: Claimed): Promise<Answer> {
    this.summary.requests++;
    return send(this.deps.fetcher, this.keys!, this.token, c.push);
  }

  /** True if Apple refused a token. */
  private async sendGroup(group: Claimed[]): Promise<boolean> {
    const answers = await Promise.all(group.map((c) => this.request(c)));
    const outcomes = answers.map((a, i): Outcome => {
      if (a.is === "token_expired" || a.is === "token_updates" || a.is === "fault") return { is: "put_back", status: a.status, reason: a.reason };
      // Old news about the token says nothing about its present registration.
      if (a.is === "gone" && outdated(group[i]!, a)) return { is: "defect", status: a.status, reason: a.reason };
      return a;
    });
    await this.record(group.map((c, i) => [c, outcomes[i]!]), answers);

    for (const a of answers) {
      if (a.is === "accepted") this.summary.accepted++;
      else if (a.is === "unknown") this.summary.ambiguous++;
      else {
        this.summary.refused++;
        log("push_refused", { code: a.reason, status: a.status });
      }
      if (a.is === "defect") await quietly(() => raiseAlert(this.db, this.ctx, `push_defect:${a.reason}`, "warning"));
    }
    await this.consequences(answers);
    for (const [i, a] of answers.entries()) {
      if (a.is === "bad_token" || (a.is === "gone" && a.since !== null && !outdated(group[i]!, a))) await quietly(() => this.disableToken(group[i]!));
    }
    return answers.some((a) => a.is === "bad_token");
  }

  /** What answers say about our setup and about Apple's service. */
  private async consequences(answers: Answer[]): Promise<void> {
    const expired = answers.some((a) => a.is === "token_expired");
    const mayRenew = expired && !this.renewed && this.state.now - this.state.provider_token_at! >= RENEW_NOT_BEFORE;
    const fault = answers.find((a) => a.is === "fault" || (a.is === "token_expired" && !mayRenew));
    if (fault && "reason" in fault) await this.faultAgain(fault.reason);
    else if (mayRenew) {
      // Our provider token is too old for Apple. With a new one the alerts given
      // back go through every check and a new claim, like any other.
      this.renewed = true;
      await this.renewToken(await this.databaseNow());
    }
    if (answers.some((a) => a.is === "token_updates")) await this.pause();
    else if (answers.some((a) => a.is === "accepted") && this.state.pauses > 0) {
      await this.saveState("pauses = 0");
      this.state.pauses = 0;
    }
    await this.noteHealth(answers);
  }

  // ------------------------------------------- "check your readiness" (§6)
  private wake(group: Ready[]): Promise<Answer[]> {
    return Promise.all(group.map((w) => {
      this.summary.requests++;
      return send(this.deps.fetcher, this.keys!, this.token, { apnsId: newId(), deviceToken: w.token, collapseId: null, expiresAt: 0, payload: READINESS_PAYLOAD });
    }));
  }

  /** Installations to wake. Push may be off and their provisional time over,
   *  since those are reasons for it. */
  private ready(limit: number): Promise<Ready[]> {
    return readAll<Ready>(this.ctx, this.db.prepare(
      `SELECT i.id, i.readiness_push_due_at AS due, i.readiness_pushed_at AS before, t.token, t.registration_id AS registration
         FROM installations i JOIN apns_tokens t ON t.installation_id = i.id
        WHERE i.readiness_push_due_at <= ${NOW_MS} AND i.readiness_push_due_at > ${NOW_MS} - ${READINESS_LIMIT}
          AND COALESCE(i.readiness_retry_at, 0) <= ${NOW_MS} AND COALESCE(i.readiness_pushed_at, 0) <= ${NOW_MS} - ${READINESS_EVERY}
          AND i.status IN ('active','provisional') AND t.registration_id IS NOT NULL AND ${USABLE_TOKEN} AND NOT ${HELD}
        ORDER BY i.readiness_push_due_at LIMIT ?2`).bind(this.setup, limit));
  }

  /** Background pushes, after all alerts. Best effort: the limit on readiness is
   *  what really protects people. Each mark is taken before its request, so a
   *  run that dies sends none twice. */
  private async sendReadiness(): Promise<void> {
    await mustCommit(this.db, this.ctx, (g) => [this.db.prepare(
      `UPDATE installations SET readiness_push_due_at = NULL WHERE readiness_push_due_at <= ${NOW_MS} - ${READINESS_LIMIT} AND ${g.where}`)]);
    if (this.stop || (await this.ready(1)).length === 0) return;
    const fault = this.state.fault_code !== null;
    if (fault && this.state.fault_setup === this.setup && (this.state.fault_check_at ?? 0) > this.state.now) return;
    if (!this.token) await this.loadToken();
    // After an outage somebody's push mustn't be what shows that it is over.
    if (!this.breaker.clean && !(await this.probe())) return;
    // While our setup is in doubt, one push, and more only if Apple accepts it.
    let careful = fault || (await this.inTrial());
    for (let group = 0; group < MAX_GROUPS && !this.stop && this.deps.clock() - this.started < RUN_MS; group++) {
      const waiting = await this.ready(careful ? 1 : GROUP);
      if (waiting.length === 0) return;
      const claimedAt = this.deps.clock();
      const results = await mustCommit(this.db, this.ctx, (g) => waiting.map((w) => this.db.prepare(
        `UPDATE installations SET readiness_push_due_at = NULL, readiness_pushed_at = ${NOW_MS},
                readiness_tries = CASE WHEN readiness_tried = ?2 THEN readiness_tries + 1 ELSE 1 END, readiness_tried = ?2
          WHERE id = ?1 AND readiness_push_due_at = ?2 AND status IN ('active','provisional') AND ${this.lease()}
            AND (SELECT value FROM config WHERE key = 'dispatch_enabled') = '1'
            AND EXISTS (SELECT 1 FROM apns_tokens t WHERE t.installation_id = ?1 AND t.registration_id = ?3 AND ${USABLE_TOKEN}) AND ${g.where}`,
      ).bind(w.id, w.due, w.registration)));
      const mine = waiting.filter((_, i) => results[i]!.meta.changes === 1);
      if (mine.length === 0) return; // changed just now: the next run looks again
      const go = await this.maySend(claimedAt);
      const answers = go ? await this.wake(mine) : [];
      await mustCommit(this.db, this.ctx, (g) => mine.map((w, i) => this.readinessDone(g.where, w, answers[i])));
      if (!go) return;
      this.summary.background += answers.filter((a) => a.is === "accepted").length;
      for (const a of answers) if (a.is !== "accepted") log("push_readiness_failed", { code: a.reason, status: a.status });
      await this.consequences(answers);
      // Perhaps our host or topic is wrong, so this run uses up no more marks.
      if (answers.every((a) => a.is === "bad_token")) return fault && !this.stop ? this.faultAgain(null) : undefined;
      if (careful) {
        if (answers[0]!.is !== "accepted") return fault && !this.stop ? this.faultAgain(null) : undefined;
        if (fault) await this.faultOver();
        careful = false;
      }
    }
  }

  /** Without an answer: not sent, so nothing counts. A mark set meanwhile stays. */
  private readinessDone(where: string, w: Ready, answer: Answer | undefined): D1PreparedStatement {
    const change = (set: string, ...params: unknown[]) => this.db.prepare(`UPDATE installations SET ${set} WHERE id = ?1 AND ${where}`).bind(w.id, ...params);
    if (!answer || ["token_expired", "token_updates", "fault"].includes(answer.is)) {
      return change(`readiness_push_due_at = COALESCE(readiness_push_due_at, ?2), readiness_pushed_at = ?3, readiness_tries = MAX(readiness_tries - 1, 0)`, w.due, w.before);
    }
    if (answer.is === "refused" || answer.is === "bad_token") {
      // The same mark again, or the newer one, which has all its tries left.
      const again = `(readiness_push_due_at IS NOT NULL OR readiness_tries < ${READINESS_TRIES})`;
      return change(`readiness_push_due_at = COALESCE(readiness_push_due_at, CASE WHEN ${again} THEN ?2 END),
        readiness_pushed_at = CASE WHEN ${again} THEN ?3 ELSE readiness_pushed_at END, readiness_retry_at = ${NOW_MS} + ?4`,
      w.due, w.before, Math.max(READINESS_RETRY, answer.is === "refused" ? answer.retryAfterMs : 0));
    }
    return change(`readiness_retry_at = NULL`);
  }

  /** An outage is three answers in a row that are missing or Apple's own errors. */
  private async noteHealth(answers: Answer[]): Promise<void> {
    const down = answers.filter((a) => a.is === "unknown" || (a.is === "refused" && a.status >= 500));
    if (down.length < answers.length) return this.breaker.success();
    const now = await this.databaseNow();
    for (let i = 0; i < down.length && !this.stop; i++) {
      await this.breaker.failure(now, { code: "no_answer" });
      if (this.breaker.openUntil !== null) this.stop = true;
    }
  }

  // ------------------------------------------------------------- recording
  /** Acceptances first, since they show that other tokens are at fault. A batch
   *  reported as failed may have committed, and doing it again changes nothing. */
  private async record(results: [Claimed, Outcome][], answers: Answer[] = []): Promise<void> {
    const ordered = [...results].sort((a, b) => Number(b[1].is === "accepted") - Number(a[1].is === "accepted"));
    const tally = this.tally(results, answers);
    const mayDisable = this.state.disabling_on === 1 && this.state.disabling_stopped_at === null && !tally.stop;
    const build = (where: string) => [
      ...(tally.recent === this.state.recent && !tally.stop ? [] : [this.db.prepare(
        // The owner may have cleared it meanwhile: then these answers don't count.
        `UPDATE push_state SET recent = ?1, disabling_stopped_at = CASE WHEN ?3 = 1 THEN COALESCE(disabling_stopped_at, ${NOW_MS}) ELSE disabling_stopped_at END
          WHERE id = 1 AND recent = ?2 AND ${this.lease()} AND ${where}`).bind(tally.recent, this.state.recent, tally.stop ? 1 : 0)]),
      ...ordered.flatMap(([c, o]) => outcomeStatements(this.db, where, c, o, mayDisable)),
    ];
    try {
      await mustCommit(this.db, this.ctx, (g) => build(g.where));
    } catch (error) {
      log("push_record_retry", { code: errorCode(error) });
      await mustCommit(this.db, this.ctx, (g) => build(g.where));
    }
    const stops = tally.stop && this.state.disabling_stopped_at === null;
    await this.load();
    if (stops && this.state.disabling_stopped_at !== null) {
      await quietly(() => raiseAlert(this.db, this.ctx, "push_token_disabling_stopped", "critical"));
      if (this.state.disabling_on) await this.journalStop();
    }
  }

  /** The spec's safeguard (§6.2): more than 5% bad answers among the last 200,
   *  or 20 in a row. Each registration counts once until Apple accepts it, and
   *  a fault in our setup only when it begins. */
  private tally(results: [Claimed, Outcome][], answers: Answer[]): { recent: string; stop: boolean } {
    let recent = this.state.recent;
    for (const [i, answer] of answers.entries()) {
      const { token } = results[i]![0].facts;
      if (answer.is === "accepted") recent += "0";
      else if (answer.is === "bad_token") recent += token!.failing === token!.registration ? "" : "1";
      else if (answer.is === "fault" && this.state.fault_code === null && !answers.slice(0, i).some((a) => a.is === "fault")) recent += "1";
    }
    recent = recent.slice(-WINDOW);
    const inRow = recent.length - 1 - recent.lastIndexOf("0");
    const bad = [...recent].filter((c) => c === "1").length;
    return { recent, stop: recent !== this.state.recent && (bad > MAX_BAD || inRow >= MAX_BAD_IN_ROW) };
  }

  /** Keeps the stop across a restore, like every other switch. */
  private async journalStop(): Promise<void> {
    await quietly(async () => {
      const key = "token_disabling_enabled";
      const subject = `config:${key}`;
      const payload = { key, value: "0", previous: "1" };
      const outcome = await runJournaled(this.dbs, this.ctx, [{ subject, action: "config_set", payload }], (g, opIds) =>
        effectStatements({ db: this.db, where: g.where, opId: opIds[0]!, subject, backend: this.keys?.backend ?? "", mode: "live" }, "config_set", payload));
      if (outcome.ok) this.state.disabling_on = 0;
    });
  }

  /** Journaled, and only for the very registration that failed (§3.6). */
  private async disableToken(c: Claimed): Promise<void> {
    const token = c.facts.token!;
    if (this.state.disabling_on !== 1 || this.state.disabling_stopped_at !== null) return;
    const bad = await this.db.prepare(`SELECT 1 AS bad FROM delivery_attempts WHERE id = ? AND outcome = 'token_bad'`).bind(c.attemptId).first();
    if (!bad) return;
    const payload = { installationId: c.installationId, tokenVersion: token.version, registrationId: token.registration };
    const subject = `inst:${c.installationId}`;
    await runJournaled(this.dbs, this.ctx, [{ subject, action: "token_disabled", payload }], (g, opIds) =>
      effectStatements({ db: this.db, where: g.where, opId: opIds[0]!, subject, backend: this.keys!.backend, mode: "live" }, "token_disabled", payload), {
      installation: {
        id: c.installationId, generation: c.facts.installation!.generation, allowedStatuses: ["active", "provisional", "reset", "suspended", "quarantined"],
        extraWhere: `EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ? AND token_version = ? AND registration_id = ?)
          AND NOT ${acceptedSince("?")}
          AND (SELECT value FROM config WHERE key = 'token_disabling_enabled') = '1' AND (SELECT disabling_stopped_at FROM push_state WHERE id = 1) IS NULL`,
        extraParams: [c.installationId, token.version, token.registration, c.attemptId],
      },
    });
  }

  // ------------------------------------------------- faults and outages (§3.7)
  /** A request to a made-up token. True if Apple answered and didn't object to
   *  our configuration. It uses nobody's alert. */
  private async probe(): Promise<boolean> {
    this.summary.requests++;
    const deviceToken = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const answer = await send(this.deps.fetcher, this.keys!, this.token, {
      apnsId: newId(), deviceToken, collapseId: "probe", expiresAt: 0, payload: payloadFor({ title: "NextSeason", body: "Test" }, 0, { epoch: 0, seq: 0 }),
    });
    log("push_probe", { outcome: answer.is });
    if (answer.is === "unknown" || (answer.is === "refused" && answer.status >= 500)) {
      await this.breaker.failure(this.state.now, { code: "no_answer" });
      this.summary.skipped = "outage";
      this.stop = true;
      return false;
    }
    await this.breaker.success();
    if (answer.is === "fault" || answer.is === "token_expired") {
      await this.faultAgain(answer.reason);
      return false;
    }
    if (answer.is === "token_updates") {
      await this.pause();
      return false;
    }
    return true;
  }

  /** Sending stops. The next look is in 15 minutes, and hourly after a day. */
  private async faultAgain(code: string | null): Promise<void> {
    this.stop = true;
    this.summary.skipped = "fault";
    await this.saveState(
      `fault_code = COALESCE(?1, fault_code), fault_setup = ?2, fault_at = COALESCE(fault_at, ${NOW_MS}),
       fault_check_at = ${NOW_MS} + CASE WHEN COALESCE(fault_at, ${NOW_MS}) < ${NOW_MS} - ${DAY} THEN ${HOUR} ELSE ${15 * MINUTE} END`, code, this.setup);
    await raiseAlert(this.db, this.ctx, "push_configuration", "critical");
  }

  private async faultOver(): Promise<void> {
    await this.saveState(`fault_code = NULL, fault_setup = NULL, fault_at = NULL, fault_check_at = NULL`);
    this.state.fault_code = null;
    await resolveAlert(this.db, this.ctx, "push_configuration");
  }

  private async pause(): Promise<void> {
    this.stop = true;
    await this.saveState(`paused_until = ${NOW_MS} + ${RENEW_NOT_BEFORE}, pauses = pauses + 1`);
    if (this.state.pauses > 0) await raiseAlert(this.db, this.ctx, "push_token_updates", "warning");
  }

  /** Alerts waiting longer than they should. */
  private async watchQueue(): Promise<void> {
    const late = await this.db.prepare(
      `SELECT 1 AS late FROM deliveries d LEFT JOIN apns_tokens t ON t.installation_id = d.installation_id
        WHERE d.state = 'pending' AND d.due_at < ${NOW_MS} - CASE WHEN d.premiere = 1 THEN ${10 * MINUTE} ELSE ${30 * MINUTE} END AND NOT ${HELD} LIMIT 1`,
    ).bind(this.setup).first();
    if (late) await raiseAlert(this.db, this.ctx, "push_waiting", "warning");
    else await resolveAlert(this.db, this.ctx, "push_waiting");
  }
}

// ---------------------------------------------------------------- one picture
/** Reads everything about these deliveries in one batch (§3.2 step 4). */
export async function readFacts(db: D1Database, ctx: WriteContext, ids: string[]): Promise<{
  facts: Facts[];
  /** Deliveries whose stored data can't be read. */
  broken: string[]; dispatchOn: boolean; epoch: number; eventKeys: Map<number, string>;
}> {
  const chosen = `(SELECT value FROM json_each(?1))`;
  const people = `(SELECT installation_id FROM deliveries WHERE id IN ${chosen})`;
  const q = (sql: string) => db.prepare(sql).bind(JSON.stringify(ids));
  const [clock, config, deliveries, installations, tokens, associations, links, subscriptions, claims, events, tv, motn, aliases, names, history, today, premieres] =
    await readBatch(db, ctx, [
      db.prepare(`SELECT ${NOW_MS} AS now`),
      db.prepare(`SELECT key, value FROM config`),
      q(`SELECT * FROM deliveries WHERE id IN ${chosen}`),
      q(`SELECT i.id, i.status, i.credential_generation AS generation, i.country, i.country_changed_at, i.provisional_expires_at, i.projection_token,
                ${inRolloutSql("i.id")} AS in_rollout FROM installations i WHERE i.id IN ${people}`),
      q(`SELECT t.installation_id, t.token, t.token_version, t.registration_id, t.failing_registration_id, t.updated_at, ${USABLE_TOKEN} AS usable
           FROM apns_tokens t WHERE t.installation_id IN ${people}`),
      q(`SELECT a.installation_id, a.show_id, a.state, a.added_at, a.tracking_id, a.monitoring_id, a.monitored_since, s.validation
           FROM watchlist_associations a LEFT JOIN shows s ON s.id = a.show_id WHERE a.installation_id IN ${people}`),
      q(`SELECT l.installation_id, l.entitlement_kind AS kind, l.entitlement_id AS entitlementId, l.state
           FROM entitlement_links l JOIN installations i ON i.id = l.installation_id
          WHERE l.installation_id IN ${people} AND ${linkAccountOkSql("l", "i")}`),
      q(subscriptionFactsSql(`SELECT DISTINCT entitlement_id AS value FROM entitlement_links WHERE entitlement_kind = 'subscription' AND installation_id IN ${people}`)),
      q(`SELECT id FROM complimentary_claims WHERE status = 'approved' AND revoked_at IS NULL
            AND id IN (SELECT entitlement_id FROM entitlement_links WHERE entitlement_kind = 'complimentary' AND installation_id IN ${people})`),
      q(`SELECT d.id AS delivery, e.seq, e.event_key, e.payload_json, e.detected_at FROM deliveries d JOIN events e
             ON e.seq = d.event_seq OR (d.alert_key GLOB 'g:*' AND e.show_id = d.show_id AND e.kind = d.kind
                  AND 'g:' || json_extract(e.payload_json, '$.groupKey') = d.alert_key AND json_extract(e.payload_json, '$.alert') = 1)
          WHERE d.id IN ${chosen} ORDER BY e.seq`),
      q(`SELECT show_id, snapshot_json, write_seq, last_validated_at FROM provider_snapshots WHERE provider = 'tvmaze' AND scope = ''
            AND show_id IN (SELECT show_id FROM deliveries WHERE id IN ${chosen})`),
      // Only this season and country: a whole MotN snapshot can be large.
      q(`SELECT d.id AS delivery, p.write_seq, json_type(p.snapshot_json, '$.seasons."' || d.season || '"') IS NOT NULL AS matched,
                json_extract(p.snapshot_json, '$.seasons."' || d.season || '".offers.' || d.country) AS offers
           FROM deliveries d JOIN provider_snapshots p ON p.show_id = d.show_id AND p.provider = 'motn' AND p.scope = ''
          WHERE d.id IN ${chosen} AND d.country IS NOT NULL`),
      db.prepare(`SELECT country, old_service, new_service FROM motn_aliases WHERE approved = 1`),
      q(`SELECT country, service, name FROM motn_services WHERE name IS NOT NULL AND country IN (SELECT country FROM deliveries WHERE id IN ${chosen})`),
      q(`SELECT d.id AS delivery, h.last_date, h.last_certain, h.date_alert_at, h.reminding, h.reminded_by, ${dateNewsWaiting("h")} AS alert_waiting FROM deliveries d JOIN season_push_history h
             ON h.installation_id = d.installation_id AND h.show_id = d.show_id AND h.season = d.season WHERE d.id IN ${chosen}`),
      q(`SELECT d.id AS delivery, COUNT(o.id) AS n FROM deliveries d LEFT JOIN deliveries o
             ON o.installation_id = d.installation_id AND o.id <> d.id AND o.counted_at > ${NOW_MS} - ${DAY} WHERE d.id IN ${chosen} GROUP BY d.id`),
      q(`SELECT d.id AS delivery, o.state, json_extract(e.payload_json, '$.premiereDate') AS date FROM deliveries d JOIN deliveries o
             ON o.installation_id = d.installation_id AND o.show_id = d.show_id AND o.season = d.season AND o.premiere = 1
           JOIN events e ON e.seq = o.event_seq WHERE d.id IN ${chosen} AND d.kind = 'season_airing'`),
    ]) as { [key: string]: any }[][];

  const now = clock![0]!.now as number;
  const settings = new Map(config!.map((r) => [r.key as string, r.value as string]));
  const number = (key: string, fallback = 0) => Number(settings.get(key) ?? fallback);
  const subs = subscriptionFacts(subscriptions!);
  const approvedClaims = new Set(claims!.map((r) => r.id as string));
  const factsOf = (d: DeliveryRow): Facts => {
    const mine = (rows: { [key: string]: any }[]) => rows.filter((r) => r.installation_id === d.installation_id);
    const about = (rows: { [key: string]: any }[]) => rows.filter((r) => r.delivery === d.id);
    const token = mine(tokens!)[0];
    const show = tv!.find((r) => r.show_id === d.show_id);
    const offers = about(motn!)[0];
    return {
      now, delivery: d,
      settings: {
        pushEnabled: settings.get("push_enabled") === "1", pushSince: number("push_enabled_since"), restoredAt: number("push_restored_at"),
        dailyLimit: number("push_daily_limit", 20), provisionalEnabled: settings.get("provisional_enabled") === "1",
        remindersEnabled: settings.get("reminder_enabled") === "1", reminderGapMs: number("reminder_gap_days", 21) * DAY,
      },
      installation: (installations!.find((r) => r.id === d.installation_id) as Facts["installation"] | undefined) ?? null,
      token: token ? {
        token: token.token, version: token.token_version, registration: token.registration_id, registeredAt: token.updated_at,
        usable: token.usable === 1 && token.registration_id !== null, failing: token.failing_registration_id,
      } : null,
      associations: mine(associations!) as Facts["associations"],
      plan: { links: mine(links!) as unknown as LinkInput[], subscriptions: subs, approvedClaims, restoreRefreshUntil: number("restore_refresh_until") },
      events: about(events!).map((e) => ({ seq: e.seq, detectedAt: e.detected_at, payload: JSON.parse(e.payload_json) as EventPayload })),
      tv: show ? { snapshot: JSON.parse(show.snapshot_json) as ShowSnapshot, seq: show.write_seq, validatedAt: show.last_validated_at } : null,
      motn: offers ? { matched: offers.matched === 1, offers: offers.offers ? JSON.parse(offers.offers) as string[] : null, seq: offers.write_seq } : null,
      aliases: aliases!.filter((a) => a.country === "*" || a.country === d.country).map((a) => ({ old: a.old_service, new: a.new_service })),
      serviceNames: new Map(names!.filter((r) => r.country === d.country).map((r) => [r.service, r.name])),
      history: (about(history!)[0] as Facts["history"] | undefined) ?? null,
      alertsToday: about(today!)[0]?.n ?? 0,
      premiereAlerts: about(premieres!) as unknown as Facts["premiereAlerts"],
    };
  };
  const facts: Facts[] = [];
  const broken: string[] = [];
  for (const d of deliveries as unknown as DeliveryRow[]) {
    try {
      facts.push(factsOf(d));
    } catch (error) {
      log("push_undecidable", { code: errorCode(error) });
      broken.push(d.id);
    }
  }
  return { facts, broken, dispatchOn: settings.get("dispatch_enabled") === "1", epoch: number("epoch_mirror", 1), eventKeys: new Map(events!.map((e) => [e.seq, e.event_key])) };
}
