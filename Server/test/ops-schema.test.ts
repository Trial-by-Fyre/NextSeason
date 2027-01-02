import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getFlags, KNOWN_BREAKING_SCHEMA, schemaCompatible, MIN_SCHEMA } from "../src/config";
import { openContext } from "../src/db/guarded";
import { purgeJournal } from "../src/journal";
import { log, sanitize } from "../src/log";
import { heartbeatFinish, heartbeatStart, flushUsage, watchdog } from "../src/ops";
import { purge, PURGE_BATCH } from "../src/retention";
import { newTokenVersion, sameTokenVersion } from "../src/tokens";
import { count, db, journal, setFlag, useFreshDatabases } from "./helpers";

useFreshDatabases();

describe("heartbeats and alerts (design §8)", () => {
  it("raises one deduplicated alert for a stale heartbeat, none in maintenance (P1-30)", async () => {
    const ctx = await openContext(db());
    await heartbeatStart(db(), ctx, "dispatch", 60_000);
    await heartbeatFinish(db(), ctx, "dispatch");
    const normal = { maintenance: false, dispatchEnabled: true };
    expect(await watchdog(db(), ctx, normal)).toEqual([]);
    await db().prepare(`UPDATE heartbeats SET last_success_at = 0`).run();
    expect(await watchdog(db(), ctx, { ...normal, maintenance: true })).toEqual([]);
    await watchdog(db(), ctx, normal);
    await watchdog(db(), ctx, normal);
    const alert = await db().prepare(`SELECT count, state FROM alerts WHERE key = 'heartbeat_stale:dispatch'`)
      .first<{ count: number; state: string }>();
    expect(alert).toEqual({ count: 2, state: "open" });
    expect(await count(`SELECT COUNT(*) FROM alerts`)).toBe(1);
  });

  it("no alert for a disabled dispatcher or an idle consumer; alert when work waits (F10, L7)", async () => {
    const ctx = await openContext(db());
    for (const name of ["dispatch", "consumer"]) {
      await heartbeatStart(db(), ctx, name, 60_000);
      await heartbeatFinish(db(), ctx, name);
    }
    await db().prepare(`UPDATE heartbeats SET last_success_at = 0`).run();
    expect(await watchdog(db(), ctx, { maintenance: false, dispatchEnabled: false })).toEqual([]);
    // Work waiting: an enqueued row older than 15 minutes.
    await db().prepare(
      `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at, expected_by)
       VALUES (?, 'k', 'r', 'enqueued', 0, 0, 0)`,
    ).bind(crypto.randomUUID()).run();
    expect(await watchdog(db(), ctx, { maintenance: false, dispatchEnabled: false })).toEqual(["consumer"]);
  });

  it("a first run with no success yet is not stale; a failed first run is (hosted drill)", async () => {
    const ctx = await openContext(db());
    const normal = { maintenance: false, dispatchEnabled: true };
    await heartbeatStart(db(), ctx, "maintenance", 300_000);
    expect(await watchdog(db(), ctx, normal)).toEqual([]);
    await db().prepare(`UPDATE heartbeats SET last_started_at = 0`).run();
    expect(await watchdog(db(), ctx, normal)).toEqual(["maintenance"]);
    await heartbeatStart(db(), ctx, "maintenance", 300_000);
    expect(await watchdog(db(), ctx, normal)).toEqual(["maintenance"]);
  });

  it("the provider Worker never started: alert, unless it is off or was just switched on (P3-125)", async () => {
    const ctx = await openContext(db());
    const on = { maintenance: false, dispatchEnabled: true, tvmazeEnabled: true };
    expect(await watchdog(db(), ctx, { ...on, tvmazeEnabled: false })).toEqual([]);
    expect(await watchdog(db(), ctx, { ...on, maintenance: true })).toEqual([]);
    expect(await watchdog(db(), ctx, on)).toEqual(["tvmaze"]);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'heartbeat_stale:tvmaze' AND state = 'open'`)).toBe(1);
    const switched = (value: string, ago: number) => db().prepare(`INSERT INTO config_ops (op_id, key, value, at) VALUES (?, 'tvmaze_enabled', ?, ?)`)
      .bind(crypto.randomUUID(), value, Date.now() - ago).run();
    await switched("1", 7 * 60_000);
    expect(await watchdog(db(), ctx, on)).toEqual(["tvmaze"]);
    await switched("1", 60_000);
    expect(await watchdog(db(), ctx, on)).toEqual([]);
    // Nor does a heartbeat from before it was switched off count against it yet.
    await heartbeatStart(db(), ctx, "tvmaze", 120_000);
    await db().prepare(`UPDATE heartbeats SET last_success_at = 0`).run();
    expect(await watchdog(db(), ctx, on)).toEqual([]);
    await db().prepare(`UPDATE config_ops SET at = 0`).run();
    expect(await watchdog(db(), ctx, on)).toEqual(["tvmaze"]);
    await heartbeatFinish(db(), ctx, "tvmaze");
    expect(await watchdog(db(), ctx, on)).toEqual([]);
  });

  it("meters D1 rows per component", async () => {
    const ctx = await openContext(db());
    await heartbeatStart(db(), ctx, "x", 1000);
    await flushUsage(db(), ctx, "cron:x", { providerCalls: 2 });
    const row = await db().prepare(`SELECT invocations, d1_rows_written, provider_calls FROM usage_daily`)
      .first<{ invocations: number; d1_rows_written: number; provider_calls: number }>();
    expect(row!.invocations).toBe(1);
    expect(row!.provider_calls).toBe(2);
    expect(row!.d1_rows_written).toBeGreaterThan(0);
  });
});

describe("retention (design §8)", () => {
  it("purges backlog in bounded batches and keeps shared events (P1-31)", async () => {
    const old = 0;
    const statements: D1PreparedStatement[] = [];
    for (let i = 0; i < PURGE_BATCH * 2 + 10; i++) {
      statements.push(db().prepare(
        `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at, done_at)
         VALUES (?, 'test', ?, 'done', 0, 0, ?)`,
      ).bind(crypto.randomUUID(), `r${i}`, old));
    }
    statements.push(db().prepare(
      `INSERT INTO events (event_key, show_id, kind, payload_json, detected_at, created_guard)
       VALUES ('e1', 1, 'k', '{}', 0, 'g')`,
    ));
    await db().batch(statements);
    const ctx = await openContext(db());
    const one = await purge(db(), ctx, { maxRounds: 1 });
    expect(one.outbox_done).toBe(PURGE_BATCH);
    const rest = await purge(db(), ctx);
    expect(rest.outbox_done).toBe(PURGE_BATCH + 10);
    expect(await count(`SELECT COUNT(*) FROM outbox`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM events`)).toBe(1);
  });

  it("keeps security_ops 40 days and counters 8 days (F2, L8)", async () => {
    const day = 86_400_000;
    const now = (await openContext(db())).start;
    await db().batch([
      db().prepare(`INSERT INTO security_ops (op_id, subject, action, committed_at, guard_id) VALUES ('a', 's', 'x', ?, 'g')`).bind(now - 41 * day),
      db().prepare(`INSERT INTO security_ops (op_id, subject, action, committed_at, guard_id) VALUES ('b', 's', 'x', ?, 'g')`).bind(now - 39 * day),
      db().prepare(`INSERT INTO counters (name, window_start, count) VALUES ('c', ?, 1)`).bind(now - 9 * day),
      db().prepare(`INSERT INTO counters (name, window_start, count) VALUES ('c', ?, 1)`).bind(now - 3 * day),
    ]);
    await purge(db(), await openContext(db()));
    expect(await count(`SELECT COUNT(*) FROM security_ops`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM counters`)).toBe(1);
  });

  it("purges resolved journal rows after 90 days; never pending or unreviewed uncertain ones (P1-40, F11)", async () => {
    const day = 86_400_000;
    const now = (await openContext(db())).start;
    const insert = (op: string, outcome: string, resolvedAt: number | null, reviewedAt: number | null = null) =>
      journal().prepare(
        `INSERT INTO journal (op_id, at, subject, action, payload_json, deadline, outcome, resolved_at, reviewed_at)
         VALUES (?, 0, ?, 'x', '{}', 0, ?, ?, ?)`,
      ).bind(op, op, outcome, resolvedAt, reviewedAt);
    await journal().batch([
      insert("old-committed", "committed", now - 91 * day),
      insert("old-uncertain-unreviewed", "uncertain", now - 400 * day),
      insert("old-uncertain-reviewed-recently", "uncertain", now - 400 * day, now - 10 * day),
      insert("old-uncertain-reviewed-long-ago", "uncertain", now - 400 * day, now - 91 * day),
      insert("recent", "failed", now - 89 * day),
      insert("pending", "pending", null),
    ]);
    expect(await purgeJournal(journal(), 1)).toBe(2);
    const left = await journal().prepare(`SELECT op_id FROM journal ORDER BY op_id`).all<{ op_id: string }>();
    expect(left.results.map((r) => r.op_id)).toEqual([
      "old-uncertain-reviewed-recently", "old-uncertain-unreviewed", "pending", "recent",
    ]);
  });

  it("folds old completed deliveries into compact summaries", async () => {
    await db().batch([
      db().prepare(`INSERT INTO installations (id, status, environment, created_at, last_contact_at) VALUES ('i1', 'active', 'dev', 0, 0)`),
      db().prepare(`INSERT INTO events (event_key, show_id, kind, payload_json, detected_at, created_guard) VALUES ('e1', 1, 'k', '{}', 0, 'g')`),
      db().prepare(`INSERT INTO deliveries (id, installation_id, alert_key, event_seq, show_id, kind, tracking_id, state, due_at, expires_at, created_at, updated_at)
        VALUES ('d1', 'i1', 'e:1', 1, 1, 'series_ended', 't', 'apns_accepted', 0, 0, 0, 0)`),
      db().prepare(`INSERT INTO delivery_attempts (id, delivery_id, attempt, apns_id, token_version, registration_id, setup, started_at) VALUES ('a1', 'd1', 1, 'x', 'v', 'r', 's', 0)`),
    ]);
    await purge(db(), await openContext(db()));
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM delivery_attempts`)).toBe(0);
    expect(await count(`SELECT count FROM delivery_summaries WHERE day = '1970-01-01' AND kind = 'series_ended' AND state = 'apns_accepted'`)).toBe(1);
  });
});

describe("redacting logger (P1-32, spec §3.4)", () => {
  it("drops unknown fields and redacts secrets in allowed ones", () => {
    const out = sanitize({
      code: "nsc_8f2c.abcDEF123_-xyz",
      reason: "Bearer eyJhbGciOi.eyJzdWIi.sig",
      kind: "a".repeat(64).replace(/a/g, "f"),
      token: "secret-token",
      watchlist: [1, 2, 3],
      authorization: "Bearer x",
      count: 3,
    });
    expect(out).toEqual({ code: "[redacted]", reason: "[redacted]", kind: "[redacted]", count: 3 });
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      log("x", { payload: { jws: "eyJ" }, stage: { nested: true } });
    } finally {
      console.log = original;
    }
    expect(lines[0]).toBe(JSON.stringify({ event: "x", stage: "[dropped]" }));
  });
});

describe("token versions (P1-R4 unit, design §2.4)", () => {
  it("are random 128-bit values compared only for equality", () => {
    const versions = new Set(Array.from({ length: 1000 }, newTokenVersion));
    expect(versions.size).toBe(1000);
    for (const v of versions) expect(v).toMatch(/^[0-9a-f]{32}$/);
    const [a, b] = [...versions];
    expect(sameTokenVersion(a!, a)).toBe(true);
    expect(sameTokenVersion(a!, b)).toBe(false);
    expect(sameTokenVersion(a!, null)).toBe(false);
  });
});

describe("schema (design §9)", () => {
  it("an older schema puts the Worker in read-only mode (P1-27)", async () => {
    expect(schemaCompatible(await getFlags(db(), 0))).toBe(true);
    await setFlag("schema_version", String(MIN_SCHEMA - 1));
    expect(schemaCompatible(await getFlags(db(), 0))).toBe(false);
  });

  it("an additive migration applied before deploy keeps the running code writable (P1-27a)", async () => {
    await setFlag("schema_version", String(MIN_SCHEMA + 1));
    expect(schemaCompatible(await getFlags(db(), 0))).toBe(true);
    await setFlag("breaking_schema_version", String(KNOWN_BREAKING_SCHEMA + 1));
    expect(schemaCompatible(await getFlags(db(), 0))).toBe(false);
  });

  it("migrations re-apply as a no-op and pass FK and integrity checks (P1-28)", async () => {
    await applyD1Migrations(env.DB, env.MAIN_MIGRATIONS);
    const fk = await db().prepare(`PRAGMA foreign_key_check`).all();
    expect(fk.results).toEqual([]);
    const integrity = await db().prepare(`PRAGMA quick_check`).first<Record<string, string>>();
    expect(Object.values(integrity!)[0]).toBe("ok");
  });

  it("every job scan uses an index (P1-29)", async () => {
    const scans: [string, string][] = [
      ["outbox claim pending", `SELECT id FROM outbox WHERE state = 'pending' AND next_attempt_at <= 0 ORDER BY next_attempt_at LIMIT 50`],
      ["outbox claim leased", `SELECT id FROM outbox WHERE state = 'leased' AND lease_until < 0 ORDER BY lease_until LIMIT 50`],
      ["outbox sweep", `SELECT id FROM outbox WHERE state = 'enqueued' AND expected_by < 0 LIMIT 200`],
      ["outbox done purge", `SELECT id FROM outbox WHERE state = 'done' AND done_at < 0 LIMIT 500`],
      ["work claim", `SELECT id FROM work_items WHERE kind = 'k' AND state = 'idle' AND due_at <= 0`],
      ["expired reservations", `SELECT id FROM quota_reservations WHERE state IN ('reserved','dispatched') AND expires_at < 0 LIMIT 100`],
      ["work claim leased", `SELECT id FROM work_items WHERE kind = 'k' AND state = 'leased' AND lease_until < 0 ORDER BY lease_until LIMIT 5`],
      ["work claim parked", `SELECT id FROM work_items WHERE kind = 'k' AND state = 'parked' AND due_at <= 0 ORDER BY due_at LIMIT 5`],
      ["consumer waiting", `SELECT 1 FROM outbox WHERE state = 'enqueued' AND expected_by < 0 LIMIT 1`],
      ["security_ops purge", `SELECT op_id FROM security_ops WHERE committed_at < 0 LIMIT 500`],
      ["counters purge", `SELECT rowid FROM counters WHERE window_start < 0 LIMIT 500`],
      ["journal subject busy", `SELECT 1 FROM journal WHERE subject = 's' AND outcome = 'pending' LIMIT 1`],
      ["journal replay list", `SELECT seq FROM journal INDEXED BY journal_at WHERE outcome IN ('committed','uncertain') AND at >= 0 ORDER BY seq`],
      ["journal purge", `SELECT seq FROM journal WHERE outcome IN ('committed','failed') AND resolved_at < 0 LIMIT 500`],
      ["journal purge reviewed", `SELECT seq FROM journal WHERE outcome = 'uncertain' AND reviewed_at < 0 LIMIT 500`],
      ["event by key", `SELECT seq FROM events WHERE event_key = 'k'`],
      ["deliveries purge", `SELECT id FROM deliveries WHERE state IN ('apns_accepted','apns_ambiguous','apns_rejected','expired','suppressed') AND updated_at < 0 LIMIT 500`],
      ["deliveries due", `SELECT id FROM deliveries WHERE state = 'pending' AND due_at <= 0 ORDER BY premiere DESC, due_at LIMIT 50`],
      ["deliveries expiry", `SELECT id FROM deliveries WHERE state = 'pending' AND premiere = 0 AND expires_at <= 0`],
      ["reminders due", `SELECT season FROM season_push_history WHERE reminder_at <= 0`],
      ["reminders open", `SELECT season FROM season_push_history WHERE reminding IS NOT NULL`],
      ["reminders by season", `SELECT season FROM season_push_history WHERE show_id = 1 AND season = 1`],
      ["readiness due", `SELECT id FROM installations WHERE readiness_push_due_at <= 0`],
      ["deliveries recovery", `SELECT id FROM deliveries WHERE state = 'submitting' AND claimed_at < 0`],
      ["attempts purge", `SELECT id FROM delivery_attempts WHERE started_at < 0 LIMIT 500`],
      ["journal pending", `SELECT seq FROM journal WHERE outcome = 'pending' AND deadline + 1 < 0`],
    ];
    for (const [name, sql] of scans) {
      const database = name.startsWith("journal") ? env.JOURNAL : env.DB;
      const plan = await database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail).join(" | ");
      expect(details, name).not.toMatch(/(^|\| )SCAN (outbox|work_items|quota_reservations|events|deliveries|delivery_attempts|journal|security_ops|counters|season_push_history|installations)\b(?! USING)/m);
      expect(details, name).toMatch(/USING (COVERING )?INDEX|PRIMARY KEY|INTEGER PRIMARY KEY/);
    }
  });
});

describe("write discipline (P1-33)", () => {
  it("only src/db and the journal write to D1 directly", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    // Phase 2: replay and owner requests write only their own bookkeeping
    // in the JOURNAL database; main-DB effects go through journal.ts.
    const allowed = [
      "../src/db/guarded.ts", "../src/journal.ts", "../src/restore.ts",
      "../src/security/replay.ts", "../src/security/owner-requests.ts",
    ];
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (allowed.includes(file)) continue;
      // A direct write is a prepared statement executed with .run(), any
      // .batch()/.exec() call, or a write statement executed with
      // .first()/.all()/.raw() (e.g. with RETURNING).
      if (/\.run\(|\.(batch|exec)\(/.test(text)) offenders.push(file);
      for (const segment of text.split(/\.prepare\(/).slice(1)) {
        const sql = /^\s*`([^`]*)`/.exec(segment)?.[1] ?? "";
        const executed = /^[\s\S]*?\.(first|all|raw)\s*[<(]/.exec(segment.split(/\bprepare\(/)[0] ?? "");
        if (/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) && executed) offenders.push(`${file}: ${sql.slice(0, 40)}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(Object.keys(sources).length).toBeGreaterThan(10);
  });
});
