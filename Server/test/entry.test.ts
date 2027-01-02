import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { CRON_DAILY, CRON_DISPATCH, CRON_MAINTENANCE, queue as onQueue, scheduled, type Env } from "../src/index";
import { count, db, FakeQueue, messageBatch, setFlag, setMaintenance, useFreshDatabases } from "./helpers";

useFreshDatabases();

const configs = Object.entries(import.meta.glob("../wrangler*.jsonc", { query: "?raw", import: "default", eager: true })) as [string, string][];

const testEnv = (queue: FakeQueue): Env => ({
  BACKEND: "dev", DB: env.DB, JOURNAL: env.JOURNAL, DISPATCH: queue.asQueue(),
});

async function addFanout() {
  await db().prepare(`INSERT INTO events (event_key, show_id, kind, payload_json, detected_at, created_guard) VALUES ('e1', 1, 'season_time_changed', '{"alert":false}', 0, 'g')`).run();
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

  it("on an unknown schema, messages wait for the right build (#27)", async () => {
    await setFlag("breaking_schema_version", "99");
    const after = async (name: string, attempts: number) => {
      const batch = messageBatch(name, [{ outboxId: "x", kind: "fanout", fence: "f", dispatchId: "d" }], attempts);
      await onQueue(batch, testEnv(new FakeQueue()));
      return [batch.messages[0]!.outcome, batch.messages[0]!.retryDelay];
    };
    expect(await after("nextseason-dev-dispatch", 5)).toEqual(["retry", 300]);
    expect(await after("nextseason-dev-dispatch", 6)).toEqual(["ack", undefined]); // else it would count as dead
    expect(await after("nextseason-dev-dispatch-dlq", 1)).toEqual(["ack", undefined]);
  });

  it("no Worker keeps traces, which would hold device tokens and installation IDs (#27)", () => {
    expect(configs).toHaveLength(3);
    for (const [file, text] of configs) {
      expect(text, file).toContain('"traces": { "enabled": false }');
      expect(text, file).not.toContain('"traces": { "enabled": true }');
    }
  });

  it("queue batches write a consumer heartbeat and usage (L7)", async () => {
    const queue = new FakeQueue();
    await addFanout();
    await scheduled(CRON_DISPATCH, testEnv(queue));
    await onQueue(messageBatch("nextseason-dev-dispatch", queue.sent.map((m) => m.body)), testEnv(queue));
    await onQueue(messageBatch("nextseason-dev-dispatch-dlq", []), testEnv(queue));
    expect(await count(`SELECT COUNT(*) FROM heartbeats WHERE name IN ('consumer','dlq_consumer') AND last_success_at IS NOT NULL`)).toBe(2);
    expect(await count(`SELECT queue_messages FROM usage_daily WHERE component = 'queue:consumer'`)).toBe(1);
    // An event without an alert creates no delivery (P4-7).
    expect(await count(`SELECT COUNT(*) FROM outbox WHERE state = 'done'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM deliveries`)).toBe(0);
  });
});
