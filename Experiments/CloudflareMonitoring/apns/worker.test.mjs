import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { submit } from "./worker.mjs";

const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pem = Buffer.from(await crypto.subtle.exportKey("pkcs8", privateKey)).toString("base64");
const testEnv = {
  APNS_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\n" + pem + "\n-----END PRIVATE KEY-----\n",
  APNS_TEAM_ID: "TESTTEAM01",
  APNS_KEY_ID: "TESTKEY001",
  APNS_TOPIC: "com.TrialByFyre.NextSeason.APNsSandbox",
  APNS_DEVICE_TOKEN: "ab".repeat(32),
};
const runId = "12345678-1234-1234-1234-123456789012";

test("signed alert targets only the sandbox and returns acceptance metadata", async () => {
  const result = await submit(testEnv, runId, async (url, init) => {
    assert.equal(new URL(url).origin, "https://api.sandbox.push.apple.com");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["apns-topic"], testEnv.APNS_TOPIC);
    assert.equal(init.headers["apns-id"], runId);
    assert.equal(JSON.parse(init.body).aps.alert.body, "Validation 12345678");
    const [header, claims, signature] = init.headers.authorization.slice(7).split(".");
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "ES256", kid: "TESTKEY001" });
    assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url")), { iss: "TESTTEAM01", iat: 2000 });
    assert.equal(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"),
      new TextEncoder().encode(header + "." + claims),
    ), true);
    return new Response(null, { status: 200, headers: { "apns-id": runId } });
  }, 2_000_000);
  assert.deepEqual(result, { outcome: "accepted", status: 200, reason: null, requestId: runId, apnsId: runId });
});

test("known response reasons receive distinct diagnostics", async () => {
  for (const [status, reason, outcome] of [
    [400, "BadDeviceToken", "device-token"],
    [410, "Unregistered", "device-token"],
    [403, "InvalidProviderToken", "authentication-or-permission"],
    [400, "DeviceTokenNotForTopic", "topic-or-environment"],
    [429, "TooManyRequests", "rate-limited"],
    [429, "TooManyProviderTokenUpdates", "check-token-refresh"],
    [503, "ServiceUnavailable", "temporary-apns-error"],
  ]) {
    let calls = 0;
    const result = await submit(testEnv, runId, async () => {
      calls++;
      return Response.json({ reason }, { status });
    });
    assert.equal(result.outcome, outcome);
    assert.equal(result.reason, reason);
    assert.equal(calls, 1);
  }
});

test("transport errors stay ambiguous and secret-bearing responses are filtered", async () => {
  let calls = 0;
  const transport = await submit(testEnv, runId, async (url) => {
    calls++;
    throw new Error(url);
  });
  assert.equal(calls, 1);
  assert.deepEqual(transport, { outcome: "transport-outcome-unknown", requestId: runId });
  const failure = await submit(testEnv, runId, async () => Response.json(
    { reason: testEnv.APNS_DEVICE_TOKEN },
    { status: 400, headers: { "apns-id": testEnv.APNS_DEVICE_TOKEN } },
  ));
  assert.equal(failure.reason, "unrecognized");
  assert.equal(failure.apnsId, null);
});

test("production topic and invalid signing key fail before any network call", async () => {
  const neverSend = async () => assert.fail("unexpected request");
  assert.equal((await submit({ ...testEnv, APNS_TOPIC: "com.TrialByFyre.NextSeason" }, runId, neverSend)).outcome,
    "invalid-test-configuration");
  assert.equal((await submit({ ...testEnv, APNS_PRIVATE_KEY: "bad" }, runId, neverSend)).outcome,
    "key-signing-failed");
});

test("repeated scheduled invocations can claim an armed attempt only once", async (t) => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("./001-sandbox.sql", import.meta.url), "utf8"));
  sql.prepare("INSERT INTO apns_sandbox_runs (run_id, expires_at) VALUES (?, ?)").run(
    runId, Math.floor(Date.now() / 1000) + 60,
  );
  let completed = 0;
  const DB = {
    prepare: (query) => ({
      bind: (...params) => ({
        first: async () => sql.prepare(query).get(...params) ?? null,
        run: async () => { sql.prepare(query).run(...params); completed++; },
      }),
    }),
  };
  await Promise.all([
    worker.scheduled({}, { DB, APNS_RUN_ID: runId }),
    worker.scheduled({}, { DB, APNS_RUN_ID: runId }),
  ]);
  assert.equal(completed, 1);
  const stored = sql.prepare("SELECT * FROM apns_sandbox_runs").get();
  assert.ok(stored.started_at);
  assert.ok(stored.finished_at);
  assert.deepEqual(JSON.parse(stored.result), { outcome: "invalid-test-configuration" });
});
