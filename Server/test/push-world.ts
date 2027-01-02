// A simulated Apple push service and direct seeding for the push tests (#27).

import { env } from "cloudflare:workers";
import { env as testEnv } from "cloudflare:test";
import { openContext } from "../src/db/guarded";
import { handlers } from "../src/index";
import { consume, dispatch } from "../src/outbox";
import type { Keys } from "../src/push/apns";
import { pushScheduled, type PushEnv } from "../src/push";
import { runPush, type PushDeps, type PushSummary } from "../src/push/run";
import { deriveStatus, type ShowSnapshot } from "../src/tvmaze/seasons";
import { clearFlagCache } from "../src/config";
import { db, FakeQueue, journal, messageBatch, setFlag } from "./helpers";
import { seedAssociations, seedInstallation, seedToken } from "./world";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const dateIn = (ms: number) => new Date(Date.now() + ms).toISOString().slice(0, 10);

export type Reply =
  | { status: number; reason?: string; timestamp?: number; retryAfter?: number; id?: string | null; text?: string }
  | "timeout" | "down";
export interface Sent { url: string; token: string; headers: Headers; body: { aps: { alert: { title: string; body: string } }; showID: number; event: { epoch: number; seq: number } } }

export class FakeApns {
  /** Every request, and those about real alerts (without the probes). */
  all: Sent[] = [];
  get sent() { return this.all.filter((s) => s.headers.get("apns-collapse-id") !== "probe"); }
  get texts() { return this.sent.map((s) => s.body.aps.alert.body); }
  /** By device token, else for everyone. A list is used up one by one. */
  replies = new Map<string, Reply | Reply[]>();
  reply: Reply | Reply[] = { status: 200 };
  probe: Reply = { status: 400, reason: "BadDeviceToken" };
  /** Runs while the request is on its way. */
  during: ((request: Sent) => Promise<void> | void) | undefined;
  /** What went wrong in there, which the sender would take for a lost connection. */
  error: unknown;

  readonly fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    const request: Sent = { url, token: url.split("/").at(-1)!, headers, body: JSON.parse(init.body as string) };
    this.all.push(request);
    const isProbe = headers.get("apns-collapse-id") === "probe";
    if (!isProbe) {
      try { await this.during?.(request); } catch (error) { this.error ??= error; }
    }
    const chosen = isProbe ? this.probe : this.replies.get(request.token) ?? this.reply;
    const reply = Array.isArray(chosen) ? (chosen.length > 1 ? chosen.shift()! : chosen[0]!) : chosen;
    if (reply === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (reply === "down") throw new TypeError("connection lost");
    const answer = new Headers();
    const id = reply.id === undefined ? headers.get("apns-id") : reply.id;
    if (id !== null) answer.set("apns-id", id!);
    if (reply.retryAfter !== undefined) answer.set("retry-after", String(reply.retryAfter));
    const body = reply.text ?? (reply.reason ? JSON.stringify({ reason: reply.reason, ...(reply.timestamp ? { timestamp: reply.timestamp } : {}) }) : null);
    return new Response(body, { status: reply.status, headers: answer });
  };
}

let pem: string | undefined;
export async function testKeys(change: Partial<Keys> = {}): Promise<Keys> {
  if (!pem) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const data = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...data)).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
  }
  return { backend: "dev", keyId: "KEY0000001", teamId: "TEAM000001", topic: "com.example.app", privateKey: pem, ...change };
}

export async function run(apns: FakeApns, change: Partial<Keys> = {}, options: Partial<PushDeps> & { db?: D1Database } = {}): Promise<PushSummary> {
  const summary = await runPush({ db: options.db ?? db(), journal: journal() }, await openContext(db()), await testKeys(change),
    { fetcher: apns.fetcher, clock: options.clock ?? (() => Date.now()) });
  if (apns.error) throw apns.error;
  return summary;
}

export async function runWorker(apns: FakeApns, change: Partial<PushEnv> = {}): Promise<void> {
  const k = await testKeys();
  clearFlagCache();
  await pushScheduled({ BACKEND: "dev", DB: env.DB, JOURNAL: env.JOURNAL, TEAM_ID: k.teamId, BUNDLE_ID: k.topic, APNS_KEY_ID: k.keyId, APNS_PRIVATE_KEY: k.privateKey, ...change } as PushEnv,
    { fetcher: apns.fetcher, clock: () => Date.now() });
}

export async function pushOn(): Promise<void> {
  await setFlag("push_enabled", "1");
  await setFlag("push_rollout_percent", "100");
}

export function snapshot(seasons: [number, string | null, (number | null)?][], change: Partial<ShowSnapshot> = {}): ShowSnapshot {
  const base = {
    name: "The Show", status: "Running" as const, imdb: null, nextEpisode: null,
    broadcaster: { kind: "network", id: 1, name: "HBO", country: "US", timezone: "America/New_York" } as unknown as ShowSnapshot["broadcaster"],
    seasons: seasons.map(([number, premiereDate]) => ({ number, premiereDate, endDate: null })),
    firstEpisodes: Object.fromEntries(seasons.filter(([, date, at]) => date && at).map(([n, date, at]) => [n, { date: date!, at: at! }])),
    ...change,
  };
  return { ...base, derived: change.derived ?? deriveStatus(base, Date.now()) };
}

export async function setShow(id: number, seasons: Parameters<typeof snapshot>[0], change: Partial<ShowSnapshot> = {}): Promise<void> {
  await db().batch([
    db().prepare(`INSERT INTO shows (id, validation, created_at, admitted_at) VALUES (?, 'valid', 0, 0) ON CONFLICT DO NOTHING`).bind(id),
    db().prepare(`INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, observed_at, last_good_at, last_checked_at, snapshot_hash)
      VALUES (?, 'tvmaze', '', 1, ?, 0, 0, 0, '') ON CONFLICT DO UPDATE SET snapshot_json = excluded.snapshot_json, write_seq = write_seq + 1`)
      .bind(id, JSON.stringify(snapshot(seasons, change))),
  ]);
}

export async function setOffers(id: number, season: number, offers: Record<string, string[]>): Promise<void> {
  await db().prepare(`INSERT INTO provider_snapshots (show_id, provider, scope, observed_version, snapshot_json, observed_at, last_good_at, last_checked_at, snapshot_hash)
      VALUES (?, 'motn', '', 1, ?, 0, 0, 0, '') ON CONFLICT DO UPDATE SET snapshot_json = excluded.snapshot_json, write_seq = write_seq + 1`)
    .bind(id, JSON.stringify({ motnId: "m", seasons: { [season]: { title: "S", offers } } })).run();
}

/** A phone that follows these shows, monitored since long ago. */
export async function follower(shows: number[], options: { country?: string; status?: string; id?: string; token?: string | null; since?: number } = {}) {
  const device = await seedInstallation({ status: options.status, id: options.id });
  const id = device.installationId;
  await seedAssociations(id, shows);
  await db().batch([
    db().prepare(`UPDATE installations SET country = ?, country_changed_at = 0 WHERE id = ?`).bind(options.country ?? "US", id),
    db().prepare(`UPDATE watchlist_associations SET eligible = 1, monitored_since = ?, monitoring_id = lower(hex(randomblob(16))) WHERE installation_id = ?`)
      .bind(options.since ?? 1, id),
  ]);
  const token = options.token === null ? null : await seedToken(id, options.token);
  return { ...device, id, token: token?.token ?? "" };
}

let events = 0;
/** An alerting event, as the classifiers write it. */
export async function event(showId: number, kind: string, payload: Record<string, unknown> = {}, options: { country?: string; detectedAt?: number } = {}): Promise<number> {
  const body = { alert: true, newsSince: Date.now() - HOUR, season: kind === "series_ended" ? null : 2, premiereDate: null, premiereAt: null, showName: "The Show", ...payload };
  const row = await db().prepare(
    `INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard) VALUES (?, ?, ?, ?, ?, ?, 'g') RETURNING seq`,
  ).bind(`k${++events}`, showId, kind, options.country ?? null, JSON.stringify(body), options.detectedAt ?? Date.now()).first<{ seq: number }>();
  await db().prepare(`INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at) VALUES (?, 'fanout', ?, 'pending', 0, 0)`)
    .bind(crypto.randomUUID(), String(row!.seq)).run();
  return row!.seq;
}

/** Runs all waiting fan-out rows through the real queue consumer. */
export async function fanOut(database: D1Database = db()): Promise<unknown[]> {
  const queue = new FakeQueue();
  await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
  return consume({ db: database, journal: testEnv.JOURNAL }, messageBatch("nextseason-dev-dispatch", queue.sent.map((m) => m.body)), handlers);
}

export const later = () => db().prepare(`UPDATE deliveries SET due_at = 0 WHERE state = 'pending'`).run();
export const deliveries = async () => (await db().prepare(
  `SELECT id, installation_id, kind, season, state, reason, attempts, ambiguous, refusals, due_at, expires_at, counted_at FROM deliveries ORDER BY created_at, rowid`,
).all<{ id: string; installation_id: string; kind: string; season: number | null; state: string; reason: string | null; attempts: number; ambiguous: number; refusals: number; due_at: number; expires_at: number; counted_at: number | null }>()).results;
export const states = async () => (await deliveries()).map((d) => d.reason === null ? d.state : `${d.state}:${d.reason}`);
export const outcomes = async () => (await db().prepare(`SELECT outcome FROM delivery_attempts ORDER BY rowid`).all<{ outcome: string | null }>()).results.map((r) => r.outcome);
export const openAlerts = async () => (await db().prepare(`SELECT key FROM alerts WHERE state = 'open' ORDER BY key`).all<{ key: string }>()).results.map((r) => r.key);
