// Restore drill (design §2, matrix P1-R rows; ChatGPT criteria a and b).
// The runbook's own SQL files are executed here, so the scripts and the tests
// can't drift apart. A restore is simulated by rewinding every table,
// including sqlite_sequence, to a snapshot.

import { describe, expect, it } from "vitest";
import { guardedBatch, openContext, type WriteContext } from "../src/db/guarded";
import {
  clearJournalCache, journalBegin, readJournalFlagsUncached, replayOperation, resolvePending, runJournaled,
} from "../src/journal";
import { consume, consumeDeadLetters, dispatch, type Handler } from "../src/outbox";
import { commit, markDispatched, release, reserve, type QuotaPolicy } from "../src/quota";
import { checkRestoreCanary } from "../src/restore";
import { effectStatements } from "../src/security/catalog";
import { newTokenVersion } from "../src/tokens";
import { checkpointSelect } from "../scripts/restore/checkpoints.mjs";
import {
  count, db, FakeQueue, faulty, journal, messageBatch, restoreSnapshot, takeSnapshot, useFreshDatabases,
} from "./helpers";

useFreshDatabases();

const sqlFiles = import.meta.glob("../scripts/restore/sql/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

async function runSql(database: D1Database, file: string, values: Record<string, string | number> = {}) {
  let text = sqlFiles[`../scripts/restore/sql/${file}`];
  if (text === undefined) throw new Error(`missing ${file}`);
  for (const [k, v] of Object.entries(values)) text = text.replaceAll(`{{${k}}}`, String(v));
  const statements = text
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n")
    .split(";").map((s) => s.trim()).filter(Boolean);
  let last: Record<string, unknown>[] = [];
  for (const s of statements) last = (await database.prepare(s).all<Record<string, unknown>>()).results;
  clearJournalCache();
  return last;
}

const rand = () => crypto.randomUUID().replaceAll("-", "");

/** The database clock can't be mocked: move the drain start back instead. */
async function elapseDrain() {
  await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000 WHERE id = 1`).run();
}

/** Runbook helpers mirroring scripts/restore/runbook.sh (same SQL files). */
function runbook(restoreId: string) {
  return {
    step1: async () => {
      await runSql(journal(), "step1-journal.sql", { journal_fence: rand(), restore_id: restoreId });
      await runSql(db(), "step1-main.sql", { fence: rand() });
      await runSql(journal(), "step1b-journal.sql", { restore_id: restoreId });
    },
    step2: (options: { alreadyRestored?: boolean } = {}) =>
      runSql(journal(), options.alreadyRestored ? "step2-already-restored-journal.sql" : "step2-journal.sql",
        { bookmark: "bm", restore_id: restoreId }),
    replayList: () => runSql(journal(), "step4-list-replay.sql"),
    step3: () => runSql(journal(), "step3-journal.sql", { restore_id: restoreId }),
    requestReplay: () => runSql(journal(), "step4-request-replay.sql", { restore_id: restoreId }),
    replayReport: () => runSql(journal(), "step4-replay-report.sql", { restore_id: restoreId }),
    confirmReplayed: () => runSql(journal(), "step4-journal.sql", { restore_id: restoreId }),
    /** Phase 1 tests replay their own stand-in actions, so this helper marks
     *  the Worker's replay job done instead of running it (Phase 2 §4.3). */
    step4: async () => {
      await runSql(journal(), "step3-journal.sql", { restore_id: restoreId });
      await runSql(journal(), "step4-request-replay.sql", { restore_id: restoreId });
      await journal().prepare(`UPDATE flags SET replay_state = 'done' WHERE id = 1 AND replay_restore_id = ?`).bind(restoreId).run();
      return runSql(journal(), "step4-journal.sql", { restore_id: restoreId });
    },
    step5: async () => {
      const [row] = await runSql(journal(), "step5-journal.sql", { restore_id: restoreId });
      await runSql(db(), "step5-main.sql", { fence: rand(), epoch: Number(row!.event_epoch) });
      return row;
    },
    // runbook.sh parses wrangler's --json output to get these values; that
    // parsing is checked in the hosted validation (design §10), not here.
    step6: async () => {
      const cps = await journal().prepare(`SELECT * FROM quota_checkpoints`).all<Record<string, unknown>>();
      const canary = await db().prepare(`SELECT value FROM config WHERE key = 'restore_canary'`).first<{ value: string }>();
      const seq = await db().prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM events`).first<{ s: number }>();
      await runSql(db(), "step6-motn.sql");
      await runSql(db(), "step6-main.sql", { checkpoints: checkpointSelect(cps.results) });
      return runSql(journal(), "step6-journal.sql", { canary: canary!.value, events_seq: seq!.s, restore_id: restoreId });
    },
    step7: async () => {
      await runSql(db(), "step7-main.sql");
      return runSql(journal(), "step7-journal.sql", { restore_id: restoreId });
    },
  };
}

/** A journaled security operation on an installation's status (stands in for #25). */
const setStatus = (ctx: WriteContext, installation: string, status: string) =>
  runJournaled({ db: db(), journal: journal() }, ctx, { subject: installation, action: "set_status", payload: { status } },
    (g) => [db().prepare(`UPDATE installations SET status = ? WHERE id = ? AND ${g.where}`).bind(status, installation)]);

const addInstallation = (id: string, status = "active") =>
  db().prepare(`INSERT INTO installations (id, status, environment, created_at, last_contact_at) VALUES (?, ?, 'dev', 0, 0)`)
    .bind(id, status).run();

const statusOf = async (id: string) =>
  (await db().prepare(`SELECT status FROM installations WHERE id = ?`).bind(id).first<{ status: string }>())?.status;

const writeMarker = (ctx: WriteContext, name: string) =>
  guardedBatch(db(), ctx, (g) => [
    db().prepare(`INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', 0 WHERE ${g.where}`).bind(name),
  ]);

const pastDrain = (ctx: WriteContext): WriteContext => ({ ...ctx, deadline: ctx.start - 1 });

describe("criterion (a): outstanding requests can't modify restored data", () => {
  it("P1-R1: a writer holding the pre-maintenance fence commits nothing, before or after the restore", async () => {
    const restorePoint = await takeSnapshot(db()); // fence F0 at the restore point
    const inFlight = await openContext(db()); // started before maintenance, also F0
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    expect(await writeMarker(inFlight, "before-restore")).toEqual({ ok: false, reason: "fenced" });

    await restoreSnapshot(db(), restorePoint); // fence is F0 again
    // Why the drain exists: with time left on its deadline, this writer would
    // pass the fence check against the restored database.
    expect((await writeMarker(inFlight, "would-pass-without-drain")).ok).toBe(true);
    await restoreSnapshot(db(), restorePoint);
    // After the 11-minute drain its deadline has passed on the database clock.
    expect(await writeMarker(pastDrain(inFlight), "after-drain")).toEqual({ ok: false, reason: "expired" });
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(0);
  });

  it("P1-R2: a writer that started after step 1 is fenced against the restored DB and after step 5", async () => {
    const restorePoint = await takeSnapshot(db());
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    const late = await openContext(db()); // read the step-1 fence (maintenance cache lag)
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    expect(await writeMarker(late, "x")).toEqual({ ok: false, reason: "fenced" });
    await rb.step4();
    await rb.step5();
    expect(await writeMarker(late, "x")).toEqual({ ok: false, reason: "fenced" });
    expect(await count(`SELECT COUNT(*) FROM checkpoints`)).toBe(0);
  });

  it("P1-R3: a pre-restore queue message is dropped; the restored row is re-dispatched and processed", async () => {
    const id = crypto.randomUUID();
    await db().prepare(`INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at) VALUES (?, 'test', 'r', 'pending', 0, 0)`).bind(id).run();
    const queue = new FakeQueue();
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    const restorePoint = await takeSnapshot(db()); // row is `enqueued` at the restore point
    const oldMessage = queue.sent[0]!.body;

    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    await rb.step4();
    await rb.step5();
    await rb.step6();
    await rb.step7(); // maintenance off; in-flight rows back to pending

    let calls = 0;
    const handler: Handler = async () => { calls++; };
    expect(await consume({ db: db(), journal: journal() }, messageBatch("q", [oldMessage]), { test: handler })).toEqual(["dropped"]);
    expect(calls).toBe(0);
    // The DLQ copy of the old message is dropped the same way and can't mark
    // the restored row dead (H3, F4).
    const dlq = messageBatch("q-dlq", [oldMessage]);
    expect(await consumeDeadLetters({ db: db(), journal: journal() }, dlq)).toEqual(["dropped"]);
    expect(dlq.messages[0]!.outcome).toBe("ack");
    expect(await count(`SELECT COUNT(*) FROM outbox WHERE state = 'dead'`)).toBe(0);
    const queue2 = new FakeQueue();
    await dispatch({ db: db(), queue: queue2.asQueue() }, await openContext(db()));
    expect(queue2.sent[0]!.body.fence).not.toBe(oldMessage.fence);
    expect(await consume({ db: db(), journal: journal() }, messageBatch("q", queue2.sent.map((m) => m.body)), { test: handler })).toEqual(["done"]);
    expect(calls).toBe(1);
  });

  it("P1-R3a: a consumer isolate with a stale cached fence still processes a current message", async () => {
    const id = crypto.randomUUID();
    await db().prepare(`INSERT INTO outbox (id, kind, ref_key, state, dispatch_id, next_attempt_at, created_at) VALUES (?, 'test', 'r', 'enqueued', 'a1', 0, 0)`).bind(id).run();
    // Fence changed (e.g. an aborted runbook) after this isolate last looked.
    await db().prepare(`UPDATE config SET value = 'changed' WHERE key = 'fence'`).run();
    let calls = 0;
    const outcomes = await consume({ db: db(), journal: journal() },
      messageBatch("q", [{ outboxId: id, kind: "test", fence: "changed", dispatchId: "a1" }]), { test: async () => { calls++; } });
    expect(outcomes).toEqual(["done"]); // fence is always read uncached
    expect(calls).toBe(1);
  });

  it("P1-R7a: a slow writer that commits after 2 minutes isn't pre-empted by the resolver", async () => {
    await addInstallation("i1");
    const ctx = await openContext(db());
    let resolverResult: unknown;
    const slowDb = faulty(db(), { beforeBatch: async () => {
      // While the main batch is slow, the resolver runs. The writer's deadline
      // hasn't passed, so the resolver leaves the row alone.
      resolverResult = await resolvePending(journal(), db());
    } });
    const outcome = await runJournaled({ db: slowDb, journal: journal() }, ctx,
      { subject: "i1", action: "set_status", payload: {} },
      (g) => [db().prepare(`UPDATE installations SET status = 'suspended' WHERE id = 'i1' AND ${g.where}`)]);
    expect(outcome.ok).toBe(true);
    expect(resolverResult).toEqual({ committed: 0, failed: 0 });
    expect(await journal().prepare(`SELECT outcome FROM journal`).first<{ outcome: string }>()).toEqual({ outcome: "committed" });
  });

  it("P1-R7: past the deadline plus margin, the resolver decides by the row's own operation ID", async () => {
    await addInstallation("i1");
    await addInstallation("i2");
    // Writer 1: main batch commits, then the journal finish fails (F2).
    const ctx1 = await openContext(db());
    const brokenFinish = new Proxy(journal(), {
      get(obj, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.trimStart().startsWith("UPDATE journal")) throw new Error("D1_ERROR: journal unavailable");
            return obj.prepare(sql);
          };
        }
        const v = Reflect.get(obj, prop);
        return typeof v === "function" ? v.bind(obj) : v;
      },
    });
    await expect(runJournaled({ db: db(), journal: brokenFinish }, ctx1, { subject: "i1", action: "set_status", payload: {} },
      (g) => [db().prepare(`UPDATE installations SET status = 'suspended' WHERE id = 'i1' AND ${g.where}`)])).rejects.toThrow();
    // Writer 2: crashes before its main batch.
    const flags = await readJournalFlagsUncached(journal());
    await journalBegin(journal(), await openContext(db()), flags.journalFence, crypto.randomUUID(),
      { subject: "i2", action: "set_status", payload: {} });
    // A third row whose writer could still commit is left alone.
    await journalBegin(journal(), await openContext(db()), flags.journalFence, crypto.randomUUID(),
      { subject: "i3", action: "set_status", payload: {} });
    // Age the first two past deadline + margin.
    await journal().prepare(`UPDATE journal SET deadline = 0 WHERE subject IN ('i1','i2')`).run();
    expect(await resolvePending(journal(), db())).toEqual({ committed: 1, failed: 1 });
    const outcomes = await journal().prepare(`SELECT subject, outcome FROM journal ORDER BY subject`).all();
    expect(outcomes.results).toEqual([
      { subject: "i1", outcome: "committed" }, { subject: "i2", outcome: "failed" }, { subject: "i3", outcome: "pending" },
    ]);
  });

  it("P1-R7b: a resolver run that started before maintenance can't write after the runbook begins", async () => {
    await journal().prepare(
      `INSERT INTO journal (op_id, at, subject, action, payload_json, deadline, outcome) VALUES ('op1', 0, 'i1', 'x', '{}', 0, 'pending')`,
    ).run();
    const rb = runbook(crypto.randomUUID());
    const tally = await resolvePending(journal(), db(), {
      beforeDecide: () => rb.step1(), // maintenance begins while this run is reading the main DB
    });
    expect(tally.failed).toBe(0);
    expect(await journal().prepare(`SELECT outcome FROM journal`).first()).toEqual({ outcome: "pending" });
    // The runbook-window resolver (step 1) may resolve it.
    expect((await resolvePending(journal(), db(), { runbookWindow: true })).failed).toBe(1);
  });

  it("journal writes are refused during maintenance", async () => {
    await addInstallation("i1");
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    expect(await setStatus(await openContext(db()), "i1", "suspended")).toEqual({ ok: false, reason: "journal_refused" });
    expect(await statusOf("i1")).toBe("active");
  });
});

describe("operation IDs, ordering and replay (F2)", () => {
  it("P1-R9: a second operation on a subject waits until the first is resolved", async () => {
    await addInstallation("i1");
    const flags = await readJournalFlagsUncached(journal());
    // Operation A is pending (its writer is slow or crashed).
    const a = await journalBegin(journal(), await openContext(db()), flags.journalFence, crypto.randomUUID(),
      { subject: "i1", action: "set_status", payload: { status: "suspended" } });
    expect(a.ok).toBe(true);
    // The reversing operation B is refused, so order can't invert.
    expect(await setStatus(await openContext(db()), "i1", "active")).toEqual({ ok: false, reason: "subject_busy" });
    // Another subject is unaffected.
    await addInstallation("i2");
    expect((await setStatus(await openContext(db()), "i2", "suspended")).ok).toBe(true);
    // After the resolver decides A (crashed: failed), B proceeds.
    await journal().prepare(`UPDATE journal SET deadline = 0 WHERE subject = 'i1'`).run();
    expect(await resolvePending(journal(), db())).toEqual({ committed: 0, failed: 1 });
    expect((await setStatus(await openContext(db()), "i1", "active")).ok).toBe(true);
  });

  it("P1-R10: replay after a restore applies missing operations in order, skips present ones, and keeps the newest decision", async () => {
    await addInstallation("i1");
    expect((await setStatus(await openContext(db()), "i1", "suspended")).ok).toBe(true); // op 1, before the restore point
    const restorePoint = await takeSnapshot(db());
    expect((await setStatus(await openContext(db()), "i1", "active")).ok).toBe(true); // op 2
    expect((await setStatus(await openContext(db()), "i1", "deleted")).ok).toBe(true); // op 3 (newest)

    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    expect(await statusOf("i1")).toBe("suspended");
    const [point] = await runSql(db(), "restored-point.sql");
    expect(Number(point!.latest_ms)).toBeGreaterThan(0);

    // Step 4 lists every recent row, including op 1, which the restored DB
    // already has; replay skips it by op_id.
    const rows = await rb.replayList();
    expect(rows.map((r) => r.outcome)).toEqual(["committed", "committed", "committed"]);
    const replayCtx = await openContext(db());
    const results = [];
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload_json)) as { status: string };
      results.push(await replayOperation(db(), replayCtx,
        { op_id: String(row.op_id), subject: String(row.subject), action: String(row.action) },
        (cond) => [db().prepare(`UPDATE installations SET status = ? WHERE id = ? AND ${cond}`).bind(payload.status, row.subject)]));
    }
    expect(results).toEqual(["skipped", "applied", "applied"]);
    expect(await statusOf("i1")).toBe("deleted");
    // Replaying again changes nothing (an older op can't undo the newest).
    const again = await replayOperation(db(), replayCtx,
      { op_id: String(rows[1]!.op_id), subject: "i1", action: "set_status" },
      (cond) => [db().prepare(`UPDATE installations SET status = 'active' WHERE id = 'i1' AND ${cond}`)]);
    expect(again).toBe("skipped");
    expect(await statusOf("i1")).toBe("deleted");
  });
});

describe("criterion (b): token versions are never reused after a restore", () => {
  async function registerToken(installation: string, version: string) {
    await db().prepare(
      `INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at, registration_id)
       VALUES (?1, 'tok', ?2, ?3, 'authorized', 0, 'r-' || ?3)
       ON CONFLICT (installation_id) DO UPDATE SET token_version = excluded.token_version, disabled_version = NULL, registration_id = excluded.registration_id`,
    ).bind(installation, `h-${installation}`, version).run();
  }
  const disableToken = (where: string, version: string) => effectStatements(
    { db: db(), where, opId: crypto.randomUUID(), subject: "inst:i1", backend: "dev", mode: "live" },
    "token_disabled", { installationId: "i1", tokenVersion: version, registrationId: `r-${version}` });

  it("P1-R4: versions issued after any restore never equal earlier ones; a delayed failure disables nothing", async () => {
    await db().prepare(`INSERT INTO installations (id, status, environment, created_at, last_contact_at) VALUES ('i1','active','dev',0,0)`).run();
    const restorePoint = await takeSnapshot(db());
    const issued: string[] = [];
    for (let i = 0; i < 5; i++) {
      const v = newTokenVersion();
      issued.push(v);
      await registerToken("i1", v);
    }
    // A restore outside the runbook (no epoch bump at all), then re-registration.
    await restoreSnapshot(db(), restorePoint);
    const after = newTokenVersion();
    await registerToken("i1", after);
    expect(issued).not.toContain(after);

    // A delayed APNs 410 for a pre-restore version disables nothing.
    const ctx = await openContext(db());
    for (const old of issued) {
      const outcome = await guardedBatch(db(), ctx, (g) => [...disableToken(g.where, old)]);
      expect(outcome.ok && outcome.results[0]!.meta.changes).toBe(0);
    }
    expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE disabled_version IS NULL`)).toBe(1);
  });

  it("P1-R4c: a delayed pre-restore APNs failure can't disable a token version the restore brought back", async () => {
    await addInstallation("i1");
    const v1 = newTokenVersion();
    await registerToken("i1", v1);
    const restorePoint = await takeSnapshot(db()); // the restored DB will hold v1 again
    // A delivery to v1 is in flight (consumer context opened before maintenance)...
    const inFlight = await openContext(db());
    // ...and the device re-registers after the restore point.
    const v2 = newTokenVersion();
    await registerToken("i1", v2);

    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    const disable = (ctx: WriteContext, version: string) =>
      guardedBatch(db(), ctx, (g) => [...disableToken(g.where, version)]);
    // Before step 5 the restored fence equals the in-flight writer's, but its
    // deadline has passed (the enforced drain): it commits nothing.
    expect(await disable(pastDrain(inFlight), v1)).toEqual({ ok: false, reason: "expired" });
    await rb.step4();
    await rb.step5();
    await rb.step6();
    await rb.step7();
    // After the runbook it is fenced outright.
    expect(await disable(inFlight, v1)).toEqual({ ok: false, reason: "fenced" });
    // A failure for the post-restore-point version v2, processed by a current
    // writer, matches nothing in the restored DB.
    const current = await disable(await openContext(db()), v2);
    expect(current.ok && current.results[0]!.meta.changes).toBe(0);
    const row = await db().prepare(`SELECT token_version, disabled_version FROM apns_tokens WHERE installation_id = 'i1'`)
      .first<{ token_version: string; disabled_version: string | null }>();
    expect(row).toEqual({ token_version: v1, disabled_version: null });
  });

  it("events.seq rewinds with a restore, which is why cursors pair it with the epoch", async () => {
    const ins = (k: string) => db().prepare(
      `INSERT INTO events (event_key, show_id, kind, payload_json, detected_at, created_guard) VALUES (?, 1, 'k', '{}', 0, 'g')`,
    ).bind(k).run();
    await ins("a");
    const restorePoint = await takeSnapshot(db());
    await ins("b");
    await restoreSnapshot(db(), restorePoint);
    await ins("c");
    expect(await count(`SELECT seq FROM events WHERE event_key = 'c'`)).toBe(2); // reused number
    const rb = runbook(crypto.randomUUID());
    const before = (await readJournalFlagsUncached(journal())).eventEpoch;
    await rb.step1();
    await rb.step5(); // aborted path still bumps the epoch exactly once
    await rb.step5();
    expect((await readJournalFlagsUncached(journal())).eventEpoch).toBe(before + 1);
    expect(await count(`SELECT CAST(value AS INTEGER) FROM config WHERE key = 'epoch_mirror'`)).toBe(before + 1);
  });
});

describe("restores outside the runbook: detection only (P1-R4a, F1)", () => {
  it("the canary detects a rewound main DB, turns maintenance on and raises a critical alert", async () => {
    const deps = { db: db(), journal: journal() };
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("ok");
    const restorePoint = await takeSnapshot(db());
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("ok");
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("ok");
    await restoreSnapshot(db(), restorePoint);
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("restore_detected");
    expect((await readJournalFlagsUncached(journal())).maintenanceMode).toBe(true);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'restore_detected_outside_runbook' AND severity = 'critical'`)).toBe(1);
  });

  it("P1-R4b: two overlapping maintenance runs don't cause a false detection (M2)", async () => {
    const deps = { db: db(), journal: journal() };
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("ok");
    let inner: string | undefined;
    const outer = await checkRestoreCanary(deps, await openContext(db()), {
      afterMarksRead: async () => {
        // A second run starts and finishes between this run's read and bump.
        inner = await checkRestoreCanary(deps, await openContext(db()));
      },
    });
    expect([inner, outer]).toEqual(["ok", "ok"]);
    expect((await readJournalFlagsUncached(journal())).maintenanceMode).toBe(false);
  });

  it("recovery: step 2 --already-restored marks pending operations uncertain; they are listed for step 4", async () => {
    await addInstallation("i1");
    const deps = { db: db(), journal: journal() };
    await checkRestoreCanary(deps, await openContext(db()));
    const restorePoint = await takeSnapshot(db());
    const restorePointMs = (await openContext(db())).start;
    await checkRestoreCanary(deps, await openContext(db()));
    // An operation is in flight when the unsupported restore happens.
    const flags = await readJournalFlagsUncached(journal());
    await journalBegin(journal(), await openContext(db()), flags.journalFence, crypto.randomUUID(),
      { subject: "i1", action: "revoke_credential", payload: {} });
    await restoreSnapshot(db(), restorePoint);
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("restore_detected");

    // A second pending row was already decided 'failed' by the resolver after
    // the last good canary run, i.e. possibly against the rewound DB.
    await journal().prepare(
      `INSERT INTO journal (op_id, at, subject, action, payload_json, deadline, outcome, resolved_at)
       VALUES (?, ?, 'i9', 'revoke_credential', '{}', 0, 'failed', ?)`,
    ).bind(crypto.randomUUID(), restorePointMs + 1, (await openContext(db())).start + 1).run();

    const rb = runbook(crypto.randomUUID());
    await rb.step1(); // allowed: maintenance already on, no runbook open
    // The step-1 resolver window must not decide rows against the rewound DB.
    await journal().prepare(`UPDATE journal SET deadline = 0`).run();
    expect(await resolvePending(journal(), db(), { runbookWindow: true })).toEqual({ committed: 0, failed: 0 });
    // The normal step 2 is refused (pending row, no drain), the recovery path isn't.
    await rb.step2();
    expect((await journal().prepare(`SELECT runbook_step FROM flags`).first<{ runbook_step: number }>())!.runbook_step).toBe(1);
    await rb.step2({ alreadyRestored: true });
    expect((await journal().prepare(`SELECT runbook_step FROM flags`).first<{ runbook_step: number }>())!.runbook_step).toBe(2);
    const outcomes = await journal().prepare(`SELECT DISTINCT outcome FROM journal`).all();
    expect(outcomes.results).toEqual([{ outcome: "uncertain" }]);
    const rows = await rb.replayList();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ action: "revoke_credential", outcome: "uncertain" });
    expect(rows.every((r) => r.outcome === "uncertain")).toBe(true);
    // The owner reviews each uncertain row; its retention starts only then.
    const [reviewed] = await runSql(journal(), "review-uncertain.sql",
      { op_id: String(rows[0]!.op_id), resolution: "applied" });
    expect(reviewed).toMatchObject({ outcome: "uncertain", review_resolution: "applied" });
    expect(reviewed!.reviewed_at).toBeGreaterThan(0);
    await rb.step4();
    await rb.step5();
    await rb.step6();
    await rb.step7();
    expect((await readJournalFlagsUncached(journal())).maintenanceMode).toBe(false);
    expect(await checkRestoreCanary(deps, await openContext(db()))).toBe("ok");
  });
});

describe("quota after a restore (P1-R5, F3)", () => {
  const policy: QuotaPolicy = {
    provider: "motn", hardLimit: 12, planningLimit: 10, provisionalLimit: 4, maxUnitsPerReservation: 5,
  };
  const deps = () => ({ db: db(), journal: journal() });
  const bucket = (period: string) =>
    db().prepare(`SELECT * FROM quota_buckets WHERE provider = 'motn' AND period_key = ?`).bind(period)
      .first<Record<string, number>>();

  it("step 6 settles open reservations, raises both totals, and recreates a missing bucket", async () => {
    const ctx = await openContext(db());
    const early = await reserve(deps(), ctx, policy, "p1", 2, "normal"); // open at the restore point
    if (!early.ok) throw new Error();
    const restorePoint = await takeSnapshot(db());
    // After the restore point: more calls in p1, a provisional call, and a
    // brand-new period p2 (no bucket at the restore point).
    for (const [period, units, cls] of [["p1", 3, "normal"], ["p1", 2, "provisional"], ["p2", 4, "normal"]] as const) {
      const r = await reserve(deps(), ctx, policy, period, units, cls);
      if (!r.ok) throw new Error(r.reason);
      await markDispatched(db(), ctx, r.reservationId, { key: period, endsAt: Number.MAX_SAFE_INTEGER });
      // Crash after the provider call: never committed.
    }

    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    await rb.step4();
    await rb.step5();
    await rb.step6();

    // p1 checkpoint: 2 + 3 + 2 = 7 total, 2 provisional. The restored open
    // reservation (2) is settled as used inside that total, not on top of it.
    expect(await bucket("p1")).toMatchObject({ used: 7, reserved: 0, provisional_used: 2, provisional_reserved: 0 });
    expect(await bucket("p2")).toMatchObject({ used: 4, reserved: 0, hard_limit: 12, planning_limit: 10, provisional_limit: 4 });
    expect(await count(`SELECT COUNT(*) FROM quota_reservations WHERE state IN ('reserved','dispatched')`)).toBe(0);
    // Step 6 again (repeat) changes nothing: the journal side is gated on the
    // step and the main-DB upsert is idempotent (MAX).
    await rb.step6();
    expect(await bucket("p1")).toMatchObject({ used: 7 });
  });
});

describe("quota over-count bound after a restore (ChatGPT follow-up 2)", () => {
  it("over-counts by at most the units released or unused since the checkpoint; never under-counts", async () => {
    const policy: QuotaPolicy = { provider: "motn", hardLimit: 20, planningLimit: 20, provisionalLimit: 0, maxUnitsPerReservation: 5 };
    const deps = { db: db(), journal: journal() };
    const ctx = await openContext(db());
    const restorePoint = await takeSnapshot(db());
    const P = { key: "p1", endsAt: Number.MAX_SAFE_INTEGER };
    // 3 units reserved, then released (no call): the checkpoint keeps 3.
    const a = await reserve(deps, ctx, policy, "p1", 3, "normal");
    if (!a.ok) throw new Error();
    await release(db(), ctx, a.reservationId);
    // 2 units actually used.
    const b = await reserve(deps, ctx, policy, "p1", 2, "normal");
    if (!b.ok) throw new Error();
    await markDispatched(db(), ctx, b.reservationId, P);
    await commit(deps, ctx, b.reservationId);
    const realUsed = 2;
    const released = 3;

    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await rb.step2();
    await restoreSnapshot(db(), restorePoint);
    await rb.step4();
    await rb.step5();
    await rb.step6();
    const used = (await db().prepare(`SELECT used FROM quota_buckets WHERE period_key = 'p1'`).first<{ used: number }>())!.used;
    expect(used).toBeGreaterThanOrEqual(realUsed);
    expect(used - realUsed).toBeLessThanOrEqual(released);
  });
});

describe("runbook ordering (P1-R6)", () => {
  const step = async () => (await journal().prepare(`SELECT runbook_step FROM flags`).first<{ runbook_step: number }>())!.runbook_step;

  it("refuses steps out of order and a second concurrent runbook", async () => {
    const aId = crypto.randomUUID();
    const a = runbook(aId);
    await a.step2();
    expect(await step()).toBe(0);
    await a.step1();
    const b = runbook(crypto.randomUUID());
    await b.step1(); // another runbook can't take over
    expect((await journal().prepare(`SELECT runbook_restore_id FROM flags`).first<{ runbook_restore_id: string }>())!.runbook_restore_id)
      .toBe(aId);
    await elapseDrain();
    await b.step2();
    expect(await step()).toBe(1);
    await a.step7(); // can't finish from step 1
    expect(await step()).toBe(1);
  });

  it("step 2 is refused before the 11-minute drain has run (H1)", async () => {
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await rb.step2();
    expect(await step()).toBe(1);
    await elapseDrain();
    await rb.step2();
    expect(await step()).toBe(2);
  });

  it("step 2 is refused while journal rows are still pending", async () => {
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await elapseDrain();
    await journal().prepare(`INSERT INTO journal (op_id, at, subject, action, payload_json, deadline, outcome) VALUES ('op', 0,'i','x','{}',0,'pending')`).run();
    await rb.step2();
    expect(await step()).toBe(1);
  });

  it("step 6's journal SQL does nothing unless the runbook is at step 5 (M4)", async () => {
    await checkRestoreCanary({ db: db(), journal: journal() }, await openContext(db()));
    const marks = await journal().prepare(`SELECT COUNT(*) AS n FROM canary`).first<{ n: number }>();
    await runSql(journal(), "step6-journal.sql", { canary: 0, events_seq: 0, restore_id: crypto.randomUUID() });
    expect(await journal().prepare(`SELECT COUNT(*) AS n FROM canary`).first<{ n: number }>()).toEqual(marks);
    expect(await step()).toBe(0);
  });

  it("the aborted path (1 → 5 → 6 → 7) returns to normal operation", async () => {
    const rb = runbook(crypto.randomUUID());
    await rb.step1();
    await rb.step5();
    await rb.step6();
    await rb.step7();
    expect(await step()).toBe(0);
    expect((await readJournalFlagsUncached(journal())).maintenanceMode).toBe(false);
    expect(await checkRestoreCanary({ db: db(), journal: journal() }, await openContext(db()))).toBe("ok");
  });
});
