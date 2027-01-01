import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { CRON_DAILY, CRON_DISPATCH, CRON_MAINTENANCE, queue as onQueue, scheduled, type Env } from "../src/index";
import { count, db, FakeQueue, messageBatch, setFlag, setMaintenance, useFreshDatabases } from "./helpers";

useFreshDatabases();

const testEnv = (queue: FakeQueue): Env => ({
  BACKEND: "dev", DB: env.DB, JOURNAL: env.JOURNAL, DISPATCH: queue.asQueue(),
});

async function addFanout() {
  await db().prepare(
    `INSERT INTO outbox (id, kind, ref_key, state, next_attempt_at, created_at) VALUES (?, 'fanout', '1', 'pending', 0, 0)`,
  ).bind(crypto.randomUUID()).run();
}

const ctxStub = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

describe("Worker entry points", () => {
  it("answers unknown routes with 404", async () => {
    const response = await worker.fetch(new Request("https://dev.example/nope"), testEnv(new FakeQueue()), ctxStub());
    expect(response.status).toBe(404);
  });

  it("runs every cron job and records heartbeats and usage", async () => {
    const queue = new FakeQueue();
    await addFanout();
    for (const cron of [CRON_DISPATCH, CRON_MAINTENANCE, CRON_DAILY]) await scheduled(cron, testEnv(queue));
    expect(queue.sent).toHaveLength(1);
    // dispatch, minute (Phase 2), maintenance, daily
    expect(await count(`SELECT COUNT(*) FROM heartbeats WHERE last_success_at IS NOT NULL`)).toBe(4);
    expect(await count(`SELECT COUNT(*) FROM usage_daily`)).toBe(4);
  });

  it("does nothing but the runbook-window resolver during maintenance", async () => {
    const queue = new FakeQueue();
    await addFanout();
    await setMaintenance(true);
    for (const cron of [CRON_DISPATCH, CRON_MAINTENANCE, CRON_DAILY]) await scheduled(cron, testEnv(queue));
    expect(queue.sent).toHaveLength(0);
    expect(await count(`SELECT COUNT(*) FROM heartbeats`)).toBe(0);
  });

  it("goes read-only with a critical alert when the schema is too old", async () => {
    const queue = new FakeQueue();
    await addFanout();
    await setFlag("schema_version", "0");
    await scheduled(CRON_DISPATCH, testEnv(queue));
    expect(queue.sent).toHaveLength(0);
    expect(await count(`SELECT COUNT(*) FROM alerts WHERE key = 'schema_incompatible'`)).toBe(1);
  });

  it("queue batches write a consumer heartbeat and usage (L7)", async () => {
    const queue = new FakeQueue();
    await addFanout();
    await scheduled(CRON_DISPATCH, testEnv(queue));
    await onQueue(messageBatch("nextseason-dev-dispatch", queue.sent.map((m) => m.body)), testEnv(queue));
    await onQueue(messageBatch("nextseason-dev-dispatch-dlq", []), testEnv(queue));
    expect(await count(`SELECT COUNT(*) FROM heartbeats WHERE name IN ('consumer','dlq_consumer') AND last_success_at IS NOT NULL`)).toBe(2);
    expect(await count(`SELECT queue_messages FROM usage_daily WHERE component = 'queue:consumer'`)).toBe(1);
    // Until #27, fan-out completes without deliveries (#26 §5).
    expect(await count(`SELECT COUNT(*) FROM outbox WHERE state = 'done'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(0);
  });
});
