import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { webcrypto } from "node:crypto";
import producer, { dispatchPending, observe } from "../producer.mjs";
import consumer from "../consumer.mjs";

const migration = readFileSync(new URL("../migrations/0001_monitoring.sql", import.meta.url), "utf8");
const cases = [];
const test = (name, run) => cases.push({ name, run });
const now = () => 2_000_000;
const json = (body, options) => async () => Response.json(body, options);

function database(t) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(migration);
  t.after(() => sql.close());

  function prepare(query, params = []) {
    return {
      bind: (...values) => prepare(query, values),
      all: async () => ({ results: sql.prepare(query).all(...params) }),
      first: async () => sql.prepare(query).get(...params) ?? null,
      run: async () => sql.prepare(query).run(...params),
    };
  }
  const DB = {
    prepare,
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { DB, sql };
}

async function seed(DB) {
  await observe(DB, json({ 593: 100 }), now);
  await observe(DB, json({ 593: 101 }), now);
}

function delivery(eventId, attempts) {
  const actions = [];
  return {
    actions,
    message: {
      body: { eventId },
      attempts,
      ack: () => actions.push("ack"),
      retry: () => actions.push("retry"),
    },
  };
}

async function consume(DB, eventId, attempts, queue = "nextseason-poc-notifications") {
  const { actions, message } = delivery(eventId, attempts);
  await consumer.queue({ queue, messages: [message] }, { DB });
  assert.equal(actions.length, 1);
  return actions[0];
}

test("tracked baselines, absent IDs, repeated runs and regressions", async (t) => {
  const { DB, sql } = database(t);
  const observed = () => sql.prepare("SELECT * FROM observations").all();
  const events = () => sql.prepare("SELECT event_id FROM change_events").all();

  assert.equal(await observe(DB, json({ 593: 100, 100: 123 }), now), 1);
  assert.equal(observed().length, 1);
  assert.equal(events().length, 0);

  await observe(DB, json({ 593: 101 }), now);
  await observe(DB, json({ 593: 101 }), () => now() + 1000);
  await observe(DB, json({ 593: 99 }), () => now() + 2000);
  await observe(DB, json({ 100: 123 }), () => now() + 3000);
  assert.equal(observed()[0].provider_updated_at, 101);
  assert.equal(observed()[0].observed_at, 2001);
  assert.equal(events().length, 1);
  assert.equal(events()[0].event_id, "593:101");
});

test("network errors, malformed payloads and rate limits preserve good data", async (t) => {
  const { DB, sql } = database(t);
  await seed(DB);
  for (const bad of [
    async () => { throw new Error("offline"); },
    json({ status: "limited" }, { status: 429, headers: { "Retry-After": "120" } }),
    async () => new Response("broken JSON"),
    json([102]),
    json({ 593: 102, 3156: "bad epoch" }),
  ]) {
    await assert.rejects(observe(DB, bad, now));
  }
  assert.equal(sql.prepare("SELECT provider_updated_at FROM observations").get().provider_updated_at, 101);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM change_events").get().n, 1);
});

test("database failure rolls back the observation and its event together", async (t) => {
  const { DB, sql } = database(t);
  await observe(DB, json({ 593: 100, 3156: 100 }), now);
  sql.exec(`
    CREATE TRIGGER reject_fixture BEFORE UPDATE ON observations WHEN NEW.show_id = 3156
    BEGIN SELECT RAISE(ABORT, 'fixture update failed'); END;
  `);
  await assert.rejects(observe(DB, json({ 593: 101, 3156: 101 }), now), /fixture update failed/);
  const timestamps = sql.prepare("SELECT DISTINCT provider_updated_at FROM observations").all();
  assert.equal(timestamps.length, 1);
  assert.equal(timestamps[0].provider_updated_at, 100);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM change_events").get().n, 0);
});

test("failed dispatch stays pending and a later scheduled run recovers it", async (t) => {
  const { DB, sql } = database(t);
  await seed(DB);
  const row = () => sql.prepare("SELECT * FROM change_events").get();
  const env = { DB, NOTIFICATIONS: { sendBatch: async () => { throw new Error("queue offline"); } } };
  await assert.rejects(dispatchPending(env, now), /queue offline/);
  assert.equal(row().queued_at, null);
  assert.equal(row().recorded_at, 2000);

  const sent = [];
  env.NOTIFICATIONS.sendBatch = async (messages) => sent.push(...messages);
  const fetchUpdates = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetchUpdates; });
  globalThis.fetch = async () => { throw new Error("TVMaze unavailable"); };
  await assert.rejects(producer.scheduled({}, env), /Monitoring POC run failed/);
  assert.deepEqual(sent, [{ body: { eventId: "593:101" } }]);
  assert.ok(row().queued_at);
  assert.equal(row().processed_at, null);
  assert.equal(await dispatchPending(env, now), 0);
});

test("a lost dispatch response can resend, and transient retries process once", async (t) => {
  const { DB, sql } = database(t);
  await seed(DB);
  sql.exec("UPDATE change_events SET simulation = 'transient'");
  const messages = [];
  const env = { DB, NOTIFICATIONS: {
    async sendBatch(batch) {
      messages.push(...batch);
      if (messages.length === 1) throw new Error("lost response after enqueue");
    },
  } };
  await assert.rejects(dispatchPending(env, now), /lost response/);
  assert.equal(await dispatchPending(env, now), 1);
  const [first, duplicate] = messages.map((message) => message.body.eventId);
  assert.equal(first, duplicate);
  assert.equal(await consume(DB, first, 1), "retry");
  assert.equal(await consume(DB, first, 2), "ack");
  const successful = sql.prepare("SELECT * FROM change_events").get();
  assert.ok(successful.processed_at);
  assert.equal(successful.successful_attempt, 2);

  assert.equal(await consume(DB, duplicate, 7), "ack");
  assert.equal(await consume(DB, duplicate, 1, "nextseason-poc-dead-letters"), "ack");
  assert.deepEqual(sql.prepare("SELECT * FROM change_events").get(), successful);
});

test("retry exhaustion followed by a simulated DLQ delivery preserves the event", async (t) => {
  const { DB, sql } = database(t);
  await seed(DB);
  sql.exec("UPDATE change_events SET simulation = 'permanent'");
  await dispatchPending({ DB, NOTIFICATIONS: { sendBatch: async () => {} } }, now);
  for (const attempt of [1, 2, 3]) assert.equal(await consume(DB, "593:101", attempt), "retry");
  assert.equal(await consume(DB, "593:101", 1, "nextseason-poc-dead-letters"), "ack");
  assert.equal(await consume(DB, "593:101", 4), "ack");
  const row = sql.prepare("SELECT * FROM change_events").get();
  assert.equal(row.recorded_at, 2000);
  assert.equal(row.queued_at, 2000);
  assert.ok(row.dead_lettered_at);
  assert.equal(row.processed_at, null);
});

test("Web Crypto signs and verifies an ES256 JWT with an ephemeral PKCS#8 key", async () => {
  const { subtle } = webcrypto;
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const signatureAlgorithm = { name: "ECDSA", hash: "SHA-256" };
  const { privateKey, publicKey } = await subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const exported = await subtle.exportKey("pkcs8", privateKey);
  const imported = await subtle.importKey("pkcs8", exported, algorithm, false, ["sign"]);
  const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = base64url({ alg: "ES256", kid: "TESTKEY001" });
  const claims = base64url({ iss: "TESTTEAM01", iat: 2000 });
  const signingInput = new TextEncoder().encode(header + "." + claims);
  const signature = await subtle.sign(signatureAlgorithm, imported, signingInput);
  assert.equal(signature.byteLength, 64);
  assert.equal(await subtle.verify(signatureAlgorithm, publicKey, signature, signingInput), true);
});

const failures = [];
for (const { name, run } of cases) {
  const cleanup = [];
  try {
    await run({ after: (callback) => cleanup.push(callback) });
    console.log("PASS " + name);
  } catch (error) {
    failures.push(new Error(name, { cause: error }));
  } finally {
    for (const callback of cleanup.reverse()) callback();
  }
}
if (failures.length) throw new AggregateError(failures, "POC test failures");
export const passed = cases.length;
