// Hosted-validation build (design §10). Deployed ONLY by validation/hosted.sh
// to throwaway `nextseason-dev` resources, with the owner's approval, and
// deleted afterwards. Never deployed to beta or prod. It is the normal Worker
// plus bearer-protected /__validate/* routes and test outbox handlers.

import { handlers, queue, scheduled, type Env } from "../src/index";
import { guardedBatch, openContext } from "../src/db/guarded";
import { NOW_MS, newId } from "../src/db/sql";
import { recordObservation } from "../src/events";
import { readJournalFlagsUncached, runJournaled } from "../src/journal";
import { dispatch } from "../src/outbox";
import { newTokenVersion } from "../src/tokens";

interface ValidationEnv extends Env {
  VALIDATION_TOKEN?: string;
}

handlers.validation_ok = async (deps, _ctx, row) => (condition) => [
  deps.db.prepare(
    `INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', ${NOW_MS} WHERE ${condition}
     ON CONFLICT (name) DO NOTHING`,
  ).bind(`validation:done:${row.id}`),
];
handlers.validation_fail = async () => {
  throw new Error("validation_transient");
};

const SHOW_ID = 999_999_001;
const json = (body: unknown, status = 200) => Response.json(body, { status });

async function authorized(request: Request, env: ValidationEnv): Promise<boolean> {
  const expected = env.VALIDATION_TOKEN;
  const given = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!expected || expected.length < 32) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function d1Semantics(env: ValidationEnv) {
  const db = env.DB;
  const name = `validation:d1:${newId()}`;
  const zeroInsert = await db.prepare(
    `INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', 0 WHERE 0`,
  ).bind(name).run();
  const ctx = await openContext(db);
  await guardedBatch(db, ctx, (g) => [
    db.prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', 0 WHERE ${g.where}`).bind(name),
  ]);
  const upsertFalse = await db.prepare(
    `INSERT INTO checkpoints (name, value_json, updated_at) VALUES (?, '2', 0)
     ON CONFLICT (name) DO UPDATE SET value_json = excluded.value_json WHERE 0`,
  ).bind(name).run();
  const returning = await db.prepare(
    `UPDATE checkpoints SET updated_at = 1 WHERE name = ? RETURNING name`,
  ).bind(name).all();
  const fenced = await guardedBatch(db, { ...ctx, fence: "not-the-fence" }, (g) => [
    db.prepare(`UPDATE checkpoints SET value_json = 'fenced' WHERE name = ? AND ${g.where}`).bind(name),
  ]);
  const expired = await guardedBatch(db, { ...ctx, deadline: ctx.start - 1 }, (g) => [
    db.prepare(`UPDATE checkpoints SET value_json = 'expired' WHERE name = ? AND ${g.where}`).bind(name),
  ]);
  const value = await db.prepare(`SELECT value_json FROM checkpoints WHERE name = ?`).bind(name).first<{ value_json: string }>();
  const clock = await db.prepare(`SELECT ${NOW_MS} AS now`).first<{ now: number }>();
  const seqReadable = await db.prepare(`SELECT name, seq FROM sqlite_sequence`).all().then(() => true, () => false);
  return {
    zero_row_insert_select_changes: zeroInsert.meta.changes,
    upsert_where_false_changes: upsertFalse.meta.changes,
    returning_rows: returning.results.length,
    fenced_batch: fenced,
    expired_batch: expired,
    value_unchanged: value?.value_json === "1",
    db_clock_minus_worker_clock_ms: (clock?.now ?? 0) - Date.now(),
    sqlite_sequence_readable: seqReadable,
    pass:
      zeroInsert.meta.changes === 0 && upsertFalse.meta.changes === 0 && returning.results.length === 1 &&
      !fenced.ok && fenced.reason === "fenced" && !expired.ok && expired.reason === "expired" &&
      value?.value_json === "1",
  };
}

async function seed(env: ValidationEnv, ok: number, fail: number) {
  const db = env.DB;
  const ctx = await openContext(db);
  const ids: Record<string, string[]> = { validation_ok: [], validation_fail: [] };
  await guardedBatch(db, ctx, (g) => {
    const statements: D1PreparedStatement[] = [];
    for (const [kind, n] of [["validation_ok", ok], ["validation_fail", fail]] as const) {
      for (let i = 0; i < n; i++) {
        const id = newId();
        ids[kind]!.push(id);
        statements.push(db.prepare(
          `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at)
           SELECT ?1, ?2, ?1, 'pending', ${NOW_MS}, ${NOW_MS} WHERE ${g.where}`,
        ).bind(id, kind));
      }
    }
    return statements;
  });
  const sent = await dispatch({ db, queue: env.DISPATCH }, ctx);
  return { ids, sent };
}

/** Simulates a lost message: in flight under an attempt no message carries. */
async function lose(env: ValidationEnv) {
  const db = env.DB;
  const ctx = await openContext(db);
  const id = newId();
  await guardedBatch(db, ctx, (g) => [
    db.prepare(
      `INSERT INTO outbox (id, kind, ref_key, state, dispatch_id, next_attempt_at, created_at, expected_by)
       SELECT ?1, 'validation_ok', ?1, 'enqueued', ?2, 0, ${NOW_MS}, 0 WHERE ${g.where}`,
    ).bind(id, newId()),
  ]);
  return { id };
}

async function status(env: ValidationEnv) {
  const db = env.DB;
  const all = async (sql: string) => (await db.prepare(sql).all()).results;
  return {
    outbox: await all(`SELECT kind, state, COUNT(*) AS n FROM outbox GROUP BY kind, state`),
    done_effects: (await db.prepare(`SELECT COUNT(*) AS n FROM checkpoints WHERE name LIKE 'validation:done:%'`).first<{ n: number }>())?.n,
    alerts: await all(`SELECT key, severity, count, state FROM alerts ORDER BY key`),
    heartbeats: await all(`SELECT name, runs, last_success_at, last_error_code FROM heartbeats ORDER BY name`),
    usage: await all(`SELECT * FROM usage_daily ORDER BY day, component`),
    config: await all(`SELECT key, value FROM config WHERE key IN ('fence','epoch_mirror','restore_canary')`),
    journal: await readJournalFlagsUncached(env.JOURNAL),
    events_max_seq: (await db.prepare(`SELECT COALESCE(MAX(seq),0) AS s FROM events`).first<{ s: number }>())?.s,
  };
}

/** A writer that opens its context now and writes after `wait` seconds. */
async function inflight(env: ValidationEnv, waitS: number, name: string) {
  const db = env.DB;
  const ctx = await openContext(db);
  await new Promise((r) => setTimeout(r, waitS * 1000));
  const writtenAtMs = Date.now();
  const outcome = await guardedBatch(db, ctx, (g) => [
    db.prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', ${NOW_MS} WHERE ${g.where}`)
      .bind(`validation:inflight:${name}`),
  ]);
  return { name, waited_s: waitS, opened_fence_prefix: ctx.fence.slice(0, 6), written_at_ms: writtenAtMs, outcome: outcome.ok ? "committed" : outcome.reason };
}

async function token(env: ValidationEnv, register: boolean) {
  const db = env.DB;
  const ctx = await openContext(db);
  if (register) {
    const version = newTokenVersion();
    const outcome = await guardedBatch(db, ctx, (g) => [
      db.prepare(
        `INSERT INTO installations (id, status, environment, created_at, last_contact_at)
         SELECT 'validation-installation', 'active', 'dev', 0, 0 WHERE ${g.where}
         ON CONFLICT (id) DO NOTHING`,
      ),
      db.prepare(
        `INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at)
         SELECT 'validation-installation', 'tok', 'h', ?1, 'authorized', ${NOW_MS} WHERE ${g.where}
         ON CONFLICT (installation_id) DO UPDATE SET token_version = excluded.token_version, disabled_version = NULL`,
      ).bind(version),
    ]);
    if (!outcome.ok) return { error: outcome.reason };
  }
  const row = await db.prepare(`SELECT token_version FROM apns_tokens WHERE installation_id = 'validation-installation'`)
    .first<{ token_version: string }>();
  return { version: row?.token_version ?? null };
}

/** A journaled security operation, so the drill's replay list is not empty. */
async function securityOp(env: ValidationEnv) {
  const db = env.DB;
  const ctx = await openContext(db);
  const name = `validation:secop:${newId()}`;
  const outcome = await runJournaled(
    { db, journal: env.JOURNAL }, ctx,
    { subject: "validation-installation", action: "validation", payload: { name } },
    (g) => [db.prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', ${NOW_MS} WHERE ${g.where}`).bind(name)],
  );
  return { outcome: outcome.ok ? "ok" : outcome.reason, op_id: "opId" in outcome ? outcome.opId ?? null : null };
}

async function event(env: ValidationEnv) {
  const db = env.DB;
  const ctx = await openContext(db);
  await guardedBatch(db, ctx, (g) => [
    db.prepare(`INSERT INTO shows (id, validation, created_at) SELECT ?, 'valid', 0 WHERE ${g.where} ON CONFLICT (id) DO NOTHING`)
      .bind(SHOW_ID),
  ]);
  const current = await db.prepare(
    `SELECT revision, observed_version FROM provider_snapshots WHERE show_id = ? AND provider = 'validation' AND scope = ''`,
  ).bind(SHOW_ID).first<{ revision: number; observed_version: number }>();
  const version = (current?.observed_version ?? 0) + 1;
  const key = `validation:${newId()}`;
  const outcome = await recordObservation(db, ctx, {
    showId: SHOW_ID, provider: "validation", observedVersion: version, expectedRevision: current?.revision ?? null,
    snapshot: { version }, complete: true, changes: [{ eventKey: key, kind: "validation", payload: {} }],
  });
  const seq = await db.prepare(`SELECT seq FROM events WHERE event_key = ?`).bind(key).first<{ seq: number }>();
  // The fanout row it creates has no Phase 1 handler; park it immediately so
  // it doesn't clutter the queue checks.
  await guardedBatch(db, await openContext(db), (g) => [
    db.prepare(`UPDATE outbox SET state = 'parked', last_error_code = 'validation' WHERE kind = 'fanout' AND state = 'pending' AND ${g.where}`),
  ]);
  return { outcome: outcome.ok ? "ok" : outcome.reason, seq: seq?.seq ?? null };
}

const notFound = () => Response.json({ error: "not_found" }, { status: 404 });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/__validate/")) return notFound();
    if (env.BACKEND !== "dev" || !(await authorized(request, env))) return notFound();
    const route = url.pathname.slice("/__validate/".length);
    const n = (k: string, d: number) => Math.min(Math.max(Number(url.searchParams.get(k) ?? d) || 0, 0), 900);
    switch (route) {
      case "d1": return json(await d1Semantics(env));
      case "seed": return json(await seed(env, n("ok", 0), n("fail", 0)));
      case "lose": return json(await lose(env));
      case "status": return json(await status(env));
      case "inflight": {
        // Stream a space every 20 s so no proxy treats the long wait as idle;
        // the JSON result follows (leading whitespace is valid JSON).
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        const keepAlive = setInterval(() => void writer.write(enc.encode(" ")), 20_000);
        const run = inflight(env, n("wait", 60), url.searchParams.get("name")?.slice(0, 20) ?? "x")
          .then((r) => JSON.stringify(r), (e) => JSON.stringify({ error: String(e) }))
          .then(async (text) => {
            clearInterval(keepAlive);
            await writer.write(enc.encode(text));
            await writer.close();
          });
        ctx.waitUntil(run);
        return new Response(readable, { headers: { "content-type": "application/json" } });
      }
      case "token": return json(await token(env, request.method === "POST"));
      case "event": return json(await event(env));
      case "secop": return json(await securityOp(env));
      default: return notFound();
    }
  },
  async scheduled(controller, env): Promise<void> {
    await scheduled(controller.cron, env);
  },
  async queue(batch, env): Promise<void> {
    await queue(batch, env);
  },
} satisfies ExportedHandler<ValidationEnv, import("../src/outbox").DispatchMessage>;
