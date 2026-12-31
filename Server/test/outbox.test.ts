import { describe, expect, it } from "vitest";
import { GuardFailedError, openContext } from "../src/db/guarded";
import {
  consume, consumeDeadLetters, dispatch, outboxHealth, PermanentError, replay, sweep,
  type DispatchMessage, type Handler,
} from "../src/outbox";
import { count, db, FakeQueue, faulty, journal, messageBatch, setMaintenance, useFreshDatabases } from "./helpers";

useFreshDatabases();

async function addRow(kind = "test", ref = crypto.randomUUID()): Promise<string> {
  const id = crypto.randomUUID();
  await db().prepare(
    `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at) VALUES (?, ?, ?, 'pending', 0, 0)`,
  ).bind(id, kind, ref).run();
  return id;
}

/** Puts a row in flight under a known attempt, as dispatch would. */
async function inFlight(id: string, dispatchId = crypto.randomUUID()): Promise<DispatchMessage> {
  await db().prepare(`UPDATE outbox SET state = 'enqueued', dispatch_id = ? WHERE id = ?`).bind(dispatchId, id).run();
  const ctx = await openContext(db());
  return { outboxId: id, kind: "test", fence: ctx.fence, dispatchId };
}

const state = (id: string) =>
  db().prepare(`SELECT state, attempts, sweeps, expected_by, dispatch_id, run_owner FROM outbox WHERE id = ?`).bind(id)
    .first<{ state: string; attempts: number; sweeps: number; expected_by: number | null; dispatch_id: string | null; run_owner: string | null }>();

/** `calls` counts external effects; the returned statement is the handler's
 *  database effect, committed with `done` under the execution claim (F6). */
function effectHandler(calls: { n: number }, fail?: () => Error | undefined, during?: () => Promise<void>): Handler {
  return async (deps, _ctx, row) => {
    calls.n++;
    await during?.();
    const error = fail?.();
    if (error) throw error;
    return (condition) => [
      deps.db.prepare(
        `INSERT INTO checkpoints (name, value_json, updated_at) SELECT ?, '1', 0 WHERE ${condition}`,
      ).bind(`effect:${row.id}`),
    ];
  };
}

const deps = () => ({ db: db(), journal: journal() });
const effects = () => count(`SELECT COUNT(*) FROM checkpoints WHERE name LIKE 'effect:%'`);

describe("dispatch and consume (design §5)", () => {
  it("dispatches pending rows with an attempt ID and the consumer marks them done", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    const ctx = await openContext(db());
    expect((await dispatch({ db: db(), queue: queue.asQueue() }, ctx)).sent).toBe(1);
    const row = await state(id);
    expect(row?.state).toBe("enqueued");
    expect(queue.sent[0]!.body).toEqual({ outboxId: id, kind: "test", fence: ctx.fence, dispatchId: row!.dispatch_id });

    const calls = { n: 0 };
    const batch = messageBatch("nextseason-dev-dispatch", queue.sent.map((m) => m.body));
    expect(await consume(deps(), batch, { test: effectHandler(calls) })).toEqual(["done"]);
    expect(batch.messages[0]!.outcome).toBe("ack");
    expect(await state(id)).toMatchObject({ state: "done", run_owner: null });
    expect(await effects()).toBe(1);
  });

  it("a crash between commit and enqueue is recovered by the sweeper (P1-4)", async () => {
    const id = await addRow(); // committed, never sent
    const queue = new FakeQueue();
    const result = await sweep({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    expect(result.sent).toBe(1);
    expect((await state(id))?.state).toBe("enqueued");
  });

  it("a queue outage leaves rows pending with backoff; nothing lost (P1-5)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    queue.failNext = 1;
    expect((await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()))).sent).toBe(0);
    expect(await state(id)).toMatchObject({ state: "pending", attempts: 1, dispatch_id: null });
    await db().prepare(`UPDATE outbox SET next_attempt_at = 0`).run();
    expect((await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()))).sent).toBe(1);
  });

  it("send succeeds but marking fails: re-sent under a new attempt; the old message is stale (P1-6)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    // Batch 1 = claim, batch 2 = mark enqueued (fails after the send).
    const failing = faulty(db(), { fault: (i) => (i === 2 ? "error" : undefined) });
    await expect(dispatch({ db: failing, queue: queue.asQueue() }, await openContext(db()))).rejects.toThrow();
    expect((await state(id))?.state).toBe("leased");
    await db().prepare(`UPDATE outbox SET lease_until = 0`).run(); // lease expires
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    expect(queue.sent).toHaveLength(2);
    expect(queue.sent[0]!.body.dispatchId).not.toBe(queue.sent[1]!.body.dispatchId);

    const calls = { n: 0 };
    const outcomes = [];
    for (const m of queue.sent) {
      outcomes.push(...(await consume(deps(), messageBatch("q", [m.body]), { test: effectHandler(calls) })));
    }
    expect(outcomes).toEqual(["skipped", "done"]);
    expect(calls.n).toBe(1);
    expect(await effects()).toBe(1);
  });

  it("a consumer that finishes before the dispatcher marks enqueued is never regressed (P1-6a)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    const calls = { n: 0 };
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()), {
      afterSend: async () => {
        await consume(deps(), messageBatch("q", queue.sent.map((m) => m.body)), { test: effectHandler(calls) });
      },
    });
    expect((await state(id))?.state).toBe("done");
  });

  it("a duplicate delivery while the first is running waits; DB effects apply once (P1-7, F6)", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    const calls = { n: 0 };
    let duplicate: ReturnType<typeof messageBatch> | undefined;
    const handler = effectHandler(calls, undefined, async () => {
      if (duplicate) return;
      // The same message is redelivered while this execution holds the claim.
      duplicate = messageBatch("q", [body]);
      expect(await consume(deps(), duplicate, { test: handler })).toEqual(["busy"]);
    });
    expect(await consume(deps(), messageBatch("q", [body]), { test: handler })).toEqual(["done"]);
    expect(duplicate!.messages[0]!.outcome).toBe("retry");
    expect(duplicate!.messages[0]!.retryDelay).toBeGreaterThanOrEqual(30);
    expect(calls.n).toBe(1);
    // When the duplicate comes back, the row is done.
    expect(await consume(deps(), messageBatch("q", [body], 2), { test: handler })).toEqual(["skipped"]);
    expect(await effects()).toBe(1);
  });

  it("truly concurrent duplicates produce one DB effect and one done row (P1-7)", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    const calls = { n: 0 };
    await Promise.all([
      consume(deps(), messageBatch("q", [body]), { test: effectHandler(calls) }),
      consume(deps(), messageBatch("q", [body]), { test: effectHandler(calls) }),
    ]);
    expect(await effects()).toBe(1);
    expect((await state(id))?.state).toBe("done");
  });

  it("a lost message is re-enqueued once expected_by passes (P1-8)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    queue.sent = []; // the message is lost
    expect((await sweep({ db: db(), queue: queue.asQueue() }, await openContext(db()))).reset).toBe(0);
    await db().prepare(`UPDATE outbox SET expected_by = 0`).run();
    const result = await sweep({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    expect(result).toMatchObject({ reset: 1, sent: 1 });
    expect(await state(id)).toMatchObject({ state: "enqueued", sweeps: 1 });
  });

  it("a message inside its retry schedule is neither resent nor parked (P1-8a)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    const ctx = await openContext(db());
    await dispatch({ db: db(), queue: queue.asQueue() }, ctx);
    const calls = { n: 0 };
    const batch = messageBatch("q", [queue.sent[0]!.body], 4); // 4th attempt: 1 h retry
    await consume(deps(), batch, { test: effectHandler(calls, () => new Error("transient")) });
    expect(batch.messages[0]).toMatchObject({ outcome: "retry", retryDelay: 3600 });
    const row = await state(id);
    expect(row!.expected_by! - ctx.start).toBeGreaterThanOrEqual(3 * 60 * 60 * 1000);
    expect(row!.run_owner).toBeNull(); // claim released for the retry
    // Sweeping now (well before expected_by) touches nothing.
    expect((await sweep({ db: db(), queue: queue.asQueue() }, await openContext(db()))).reset).toBe(0);
  });

  it("old main and DLQ messages are stale after the sweeper re-dispatched the row (P1-8b, F4)", async () => {
    const id = await addRow();
    const queue = new FakeQueue();
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    const old = queue.sent[0]!.body;
    await db().prepare(`UPDATE outbox SET expected_by = 0`).run();
    await sweep({ db: db(), queue: queue.asQueue() }, await openContext(db())); // new attempt sent
    const current = queue.sent[1]!.body;
    expect(current.dispatchId).not.toBe(old.dispatchId);

    const calls = { n: 0 };
    expect(await consume(deps(), messageBatch("q", [old]), { test: effectHandler(calls) })).toEqual(["skipped"]);
    const dlq = messageBatch("nextseason-dev-dispatch-dlq", [old]);
    expect(await consumeDeadLetters(deps(), dlq)).toEqual(["skipped"]);
    expect(dlq.messages[0]!.outcome).toBe("ack");
    expect((await state(id))?.state).toBe("enqueued"); // not dead
    expect(await consume(deps(), messageBatch("q", [current]), { test: effectHandler(calls) })).toEqual(["done"]);
    expect(calls.n).toBe(1);
  });

  it("a run that finishes after the DLQ marked its attempt dead still records done", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    const calls = { n: 0 };
    const handler = effectHandler(calls, undefined, async () => {
      await consumeDeadLetters(deps(), messageBatch("x-dlq", [body]));
      expect((await state(id))?.state).toBe("dead");
    });
    expect(await consume(deps(), messageBatch("q", [body]), { test: handler })).toEqual(["done"]);
    expect((await state(id))?.state).toBe("done");
  });

  it("transient failure retries with backoff, then succeeds once (P1-9)", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    let fail = true;
    const calls = { n: 0 };
    const handler = effectHandler(calls, () => (fail ? new Error("timeout") : undefined));
    const first = messageBatch("q", [body], 1);
    await consume(deps(), first, { test: handler });
    expect(first.messages[0]).toMatchObject({ outcome: "retry", retryDelay: 60 });
    fail = false;
    await consume(deps(), messageBatch("q", [body], 2), { test: handler });
    expect((await state(id))?.state).toBe("done");
    expect(await effects()).toBe(1);
  });

  it("a fenced guard failure inside a handler drops the message instead of retrying (L5)", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    const batch = messageBatch("q", [body]);
    expect(await consume(deps(), batch, { test: async () => { throw new GuardFailedError("fenced"); } }))
      .toEqual(["dropped"]);
    expect(batch.messages[0]!.outcome).toBe("ack");
  });

  it("a D1 error during the consumer's checks retries only that message; nothing is marked dead (P1-41, M5)", async () => {
    const a = await addRow();
    const b = await addRow();
    const bodies = [await inFlight(a), await inFlight(b)];
    const flaky = faulty(db(), { fault: (i) => (i === 1 ? "error" : undefined) });
    const calls = { n: 0 };
    const batch = messageBatch("q", bodies);
    expect(await consume({ db: flaky, journal: journal() }, batch, { test: effectHandler(calls) }))
      .toEqual(["retry", "done"]);
    expect(batch.messages[0]!.outcome).toBe("retry");
    const dlq = messageBatch("x-dlq", [bodies[0]!]);
    const failingDlq = faulty(db(), { fault: () => "error" });
    expect(await consumeDeadLetters({ db: failingDlq, journal: journal() }, dlq)).toEqual(["retry"]);
    expect((await state(a))?.state).toBe("enqueued");
  });

  it("DLQ marks the row dead with a critical alert and keeps the event (P1-10)", async () => {
    const id = await addRow("fanout", "42");
    const body = { ...(await inFlight(id)), kind: "fanout" };
    const batch = messageBatch("nextseason-dev-dispatch-dlq", [body]);
    expect(await consumeDeadLetters(deps(), batch)).toEqual(["parked"]);
    expect(batch.messages[0]!.outcome).toBe("ack");
    expect((await state(id))?.state).toBe("dead");
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'outbox_dead:fanout' AND severity = 'critical'`)).toBe(1);
  });

  it("operator replay processes dead rows once and invalidates old messages (P1-11)", async () => {
    const id = await addRow();
    const old = await inFlight(id);
    await db().prepare(`UPDATE outbox SET state = 'dead', attempts = 6 WHERE id = ?`).bind(id).run();
    expect(await replay(db(), await openContext(db()), { state: "dead" })).toBe(1);
    expect(await state(id)).toMatchObject({ state: "pending", attempts: 0, dispatch_id: null });
    const calls = { n: 0 };
    expect(await consume(deps(), messageBatch("q", [old]), { test: effectHandler(calls) })).toEqual(["skipped"]);
    const queue = new FakeQueue();
    await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()));
    expect(await consume(deps(), messageBatch("q", queue.sent.map((m) => m.body)), { test: effectHandler(calls) }))
      .toEqual(["done"]);
    expect(calls.n).toBe(1);
  });

  it("poison messages park with an alert and are acked (P1-12)", async () => {
    const unknown = await addRow("mystery");
    const permanent = await addRow("test");
    const calls = { n: 0 };
    const batch = messageBatch("q", [
      { ...(await inFlight(unknown)), kind: "mystery" },
      await inFlight(permanent),
      { bogus: true } as unknown as DispatchMessage,
    ]);
    const outcomes = await consume(deps(), batch, { test: effectHandler(calls, () => new PermanentError("bad_payload")) });
    expect(outcomes).toEqual(["parked", "parked", "dropped"]);
    expect(batch.messages.every((m) => m.outcome === "ack")).toBe(true);
    expect((await state(unknown))?.state).toBe("parked");
  });

  it("racing dispatchers lease each row once (P1-13)", async () => {
    for (let i = 0; i < 30; i++) await addRow();
    const queue = new FakeQueue();
    await Promise.all([
      dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db())),
      dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db())),
      dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db())),
    ]);
    const ids = queue.sent.map((m) => m.body.outboxId);
    expect(new Set(ids).size).toBe(30);
    expect(ids).toHaveLength(30);
  });

  it("concurrent dispatches in one context use separate attempt IDs (L4)", async () => {
    for (let i = 0; i < 4; i++) await addRow();
    const queue = new FakeQueue();
    const ctx = await openContext(db());
    await dispatch({ db: db(), queue: queue.asQueue() }, ctx);
    await db().prepare(`UPDATE outbox SET state = 'pending', next_attempt_at = 0`).run();
    await dispatch({ db: db(), queue: queue.asQueue() }, ctx);
    expect(new Set(queue.sent.map((m) => m.body.dispatchId)).size).toBe(2);
  });

  it("claims are bounded to 50 rows per run, including expired leases", async () => {
    for (let i = 0; i < 70; i++) await addRow();
    await db().prepare(`UPDATE outbox SET state = 'leased', lease_until = 0 WHERE rowid % 2 = 0`).run();
    const queue = new FakeQueue();
    expect((await dispatch({ db: db(), queue: queue.asQueue() }, await openContext(db()))).sent).toBe(50);
  });

  it("dispatch disabled leaves rows pending and suppresses the age alert (P1-24, L17)", async () => {
    await addRow();
    await db().prepare(`UPDATE outbox SET created_at = 0`).run();
    const queue = new FakeQueue();
    const ctx = await openContext(db());
    expect((await sweep({ db: db(), queue: queue.asQueue() }, ctx, { dispatchEnabled: false })).sent).toBe(0);
    await outboxHealth(db(), ctx, { dispatchEnabled: false, maintenance: false });
    expect(await count(`SELECT COUNT(*) FROM alerts`)).toBe(0);
    await outboxHealth(db(), ctx, { dispatchEnabled: true, maintenance: false });
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'outbox_pending_age'`)).toBe(1);
  });

  it("maintenance longer than the retry budget: messages dropped, none reach the DLQ, all processed after (P1-26)", async () => {
    const ids = [await addRow(), await addRow()];
    const queue = new FakeQueue();
    const ctx = await openContext(db());
    await dispatch({ db: db(), queue: queue.asQueue() }, ctx);
    await setMaintenance(true);
    const calls = { n: 0 };
    for (let attempt = 1; attempt <= 10; attempt++) {
      const batch = messageBatch("q", queue.sent.map((m) => m.body), attempt);
      const outcomes = await consume(deps(), batch, { test: effectHandler(calls) });
      expect(outcomes).toEqual(["dropped", "dropped"]);
      expect(batch.messages.every((m) => m.outcome === "ack")).toBe(true); // retries never spent
    }
    expect(calls.n).toBe(0);
    await setMaintenance(false);
    // Runbook step 7 / end of maintenance: one sweep ignoring expected_by.
    const queue2 = new FakeQueue();
    await sweep({ db: db(), queue: queue2.asQueue() }, await openContext(db()), { ignoreExpectedBy: true });
    await consume(deps(), messageBatch("q", queue2.sent.map((m) => m.body)), { test: effectHandler(calls) });
    for (const id of ids) expect((await state(id))?.state).toBe("done");
  });

  it("a stale cached maintenance flag is confirmed uncached before dropping (L3)", async () => {
    const id = await addRow();
    const body = await inFlight(id);
    await setMaintenance(true);
    await consume(deps(), messageBatch("q", [body]), { test: effectHandler({ n: 0 }) }); // caches "on"
    // Maintenance ends without this isolate's cache being cleared.
    await journal().prepare(`UPDATE flags SET maintenance_mode = 0 WHERE id = 1`).run();
    expect(await consume(deps(), messageBatch("q", [body]), { test: effectHandler({ n: 0 }) })).toEqual(["done"]);
  });

  it("rows that exhaust their sweeps are parked with an alert", async () => {
    const id = await addRow();
    await db().prepare(`UPDATE outbox SET state = 'enqueued', expected_by = 0, sweeps = 6 WHERE id = ?`).bind(id).run();
    await sweep({ db: db(), queue: new FakeQueue().asQueue() }, await openContext(db()));
    expect((await state(id))?.state).toBe("parked");
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'outbox_parked:sweep_limit'`)).toBe(1);
  });
});
