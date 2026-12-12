// Local tests for the App Attest POC Worker. Uses in-memory SQLite through a
// D1-shaped adapter. Attestation tests use real Apple attestation fixtures
// published with node-app-attest (MIT, see fixtures/README.md). Assertion tests
// use a locally generated P-256 key, because assertions are verified against
// the stored public key rather than Apple's certificate chain.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { encode } from "cbor2";
import { base64url, handle, purgeChallenges } from "../src/worker.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/attestation-${name}.json`, import.meta.url)));
const development = fixture("development");
const production = fixture("production");
const migration = readFileSync(new URL("../migrations/0001_app_attest.sql", import.meta.url), "utf8");

// The fixtures were attested for this App ID. Their leaf certificates were valid during 2024.
const fixtureEnv = { APP_TEAM_ID: "V8H6LQ9448", APP_BUNDLE_ID: "io.uebelacker.AppAttestExample" };
const fixtureTime = Date.parse("2024-06-01T00:00:00Z");

function database() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(migration);
  function prepare(query, params = []) {
    return {
      bind: (...values) => prepare(query, values),
      first: async () => sql.prepare(query).get(...params) ?? null,
      run: async () => sql.prepare(query).run(...params),
    };
  }
  return { sql, DB: { prepare } };
}

function setup(overrides = {}, now = fixtureTime) {
  const { sql, DB } = database();
  const env = { DB, ALLOW_DEVELOPMENT_ENVIRONMENT: "true", ...fixtureEnv, ...overrides };
  let clock = now;
  const call = (method, path, body, credential) => handle(new Request("https://poc.test" + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(credential ? { authorization: "Bearer " + credential } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { now: () => clock });
  return { sql, env, call, advance: (ms) => { clock += ms; } };
}

// Seed a challenge whose bytes match a fixture's recorded challenge.
function seedChallenge(sql, id, challengeBase64, { purpose = "attest", installationId = null, expiresAt } = {}) {
  const bytes = Buffer.from(challengeBase64, "base64");
  const now = Math.floor(fixtureTime / 1000);
  sql.prepare(`INSERT INTO attest_challenges (challenge_id, challenge, purpose, installation_id, created_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?)`).run(id, base64url(bytes), purpose, installationId, now, expiresAt ?? now + 300);
}

const registration = (f, challengeId = "c1", extra = {}) => ({
  challengeId, keyId: f.keyId, attestation: f.attestation, ...extra,
});

test("issues single-use 32-byte challenges with a five-minute expiry", async () => {
  const { sql, call } = setup();
  const response = await call("POST", "/v1/challenges", { purpose: "attest" });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(Buffer.from(body.challenge, "base64url").length, 32);
  assert.equal(body.expiresAt, Math.floor(fixtureTime / 1000) + 300);
  const second = await (await call("POST", "/v1/challenges", { purpose: "attest" })).json();
  assert.notEqual(second.challenge, body.challenge);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM attest_challenges").get().n, 2);
  assert.equal((await call("POST", "/v1/challenges", { purpose: "other" })).status, 400);
  assert.equal((await call("POST", "/v1/challenges", { purpose: "assert" })).status, 401);
});

test("registers a real development attestation and authenticates its credential", async () => {
  const { sql, call } = setup();
  seedChallenge(sql, "c1", development.challenge);
  const response = await call("POST", "/v1/installations", registration(development));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.environment, "development");
  assert.match(body.credential, /^nsi_[\w-]{43}$/);

  const row = sql.prepare("SELECT * FROM installations").get();
  assert.notEqual(row.credential_hash, body.credential);
  assert.equal(row.credential_hash, createHash("sha256").update(body.credential).digest("hex"));
  assert.equal(row.sign_count, 0);

  const current = await call("GET", "/v1/installations/current", undefined, body.credential);
  assert.equal(current.status, 200);
  assert.equal((await current.json()).installationId, body.installationId);
  assert.equal((await call("GET", "/v1/installations/current", undefined, "nsi_" + "A".repeat(43))).status, 401);
  assert.equal((await call("GET", "/v1/installations/current")).status, 401);
});

test("accepts a production attestation and rejects development when it is disallowed", async () => {
  const { sql, call } = setup({ ALLOW_DEVELOPMENT_ENVIRONMENT: "false" });
  seedChallenge(sql, "c1", production.challenge);
  seedChallenge(sql, "c2", development.challenge);
  const accepted = await call("POST", "/v1/installations", registration(production, "c1"));
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).environment, "production");
  const rejected = await call("POST", "/v1/installations", registration(development, "c2"));
  assert.deepEqual([rejected.status, await rejected.json()], [403, { error: "attestation_rejected" }]);
});

test("rejects a different team or bundle identifier", async () => {
  for (const overrides of [{ APP_TEAM_ID: "ABCDE12345" }, { APP_BUNDLE_ID: "com.TrialByFyre.NextSeason" }]) {
    const { sql, call } = setup(overrides);
    seedChallenge(sql, "c1", development.challenge);
    assert.equal((await call("POST", "/v1/installations", registration(development))).status, 403);
  }
});

test("rejects tampered and malformed attestations and a mismatched key ID", async () => {
  const bytes = Buffer.from(development.attestation, "base64");
  bytes[bytes.length - 40] ^= 0x01; // inside authData
  const cases = [
    [{ attestation: bytes.toString("base64") }, 403],
    [{ attestation: Buffer.from("not cbor").toString("base64") }, 403],
    [{ attestation: "%%%" }, 400],
    [{ keyId: production.keyId }, 403],
  ];
  for (const [extra, status] of cases) {
    const { sql, call } = setup();
    seedChallenge(sql, "c1", development.challenge);
    assert.equal((await call("POST", "/v1/installations", registration(development, "c1", extra))).status, status);
  }
});

test("rejects an attestation for a different challenge, then refuses the burned challenge", async () => {
  const { sql, call } = setup();
  seedChallenge(sql, "c1", production.challenge); // valid challenge, wrong value for this attestation
  const wrong = await call("POST", "/v1/installations", registration(development, "c1"));
  assert.equal(wrong.status, 403);
  const retry = await call("POST", "/v1/installations", registration(production, "c1"));
  assert.deepEqual([retry.status, await retry.json()], [403, { error: "challenge_invalid" }]);
});

test("rejects reused, expired, unknown and wrong-purpose challenges", async () => {
  const { sql, call, advance } = setup();
  seedChallenge(sql, "c1", development.challenge);
  assert.equal((await call("POST", "/v1/installations", registration(development, "c1"))).status, 201);
  const reused = await call("POST", "/v1/installations", registration(development, "c1"));
  assert.deepEqual(await reused.json(), { error: "challenge_invalid" });

  seedChallenge(sql, "c2", production.challenge);
  advance(301_000);
  assert.deepEqual(await (await call("POST", "/v1/installations", registration(production, "c2"))).json(),
    { error: "challenge_invalid" });
  assert.equal((await call("POST", "/v1/installations", registration(production, "missing"))).status, 403);

  seedChallenge(sql, "c3", production.challenge, { purpose: "assert", expiresAt: 2_000_000_000 });
  assert.equal((await call("POST", "/v1/installations", registration(production, "c3"))).status, 403);
});

test("refuses a second registration for the same App Attest key", async () => {
  const { sql, call } = setup();
  seedChallenge(sql, "c1", development.challenge);
  // Seeding the same bytes under a new ID simulates a fresh challenge that the
  // already-attested key satisfies. In practice Apple would sign a new nonce.
  seedChallenge(sql, "c2", development.challenge);
  assert.equal((await call("POST", "/v1/installations", registration(development, "c1"))).status, 201);
  const duplicate = await call("POST", "/v1/installations", registration(development, "c2"));
  assert.deepEqual([duplicate.status, await duplicate.json()], [409, { error: "key_already_registered" }]);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM installations").get().n, 1);
});

test("rejects a genuine attestation whose leaf certificate has expired", async () => {
  const { sql, call } = setup({}, Date.parse("2026-12-11T00:00:00Z"));
  sql.prepare("INSERT INTO attest_challenges VALUES ('c1', ?, 'attest', NULL, 0, 2000000000, NULL)")
    .run(base64url(Buffer.from(development.challenge, "base64")));
  assert.equal((await call("POST", "/v1/installations", registration(development))).status, 403);
});

// ---- Assertions, using a locally generated App Attest-shaped key ----

const appId = `${fixtureEnv.APP_TEAM_ID}.${fixtureEnv.APP_BUNDLE_ID}`;
const rpIdHash = createHash("sha256").update(appId).digest();

function assertionFor(privateKey, clientData, counter, rp = rpIdHash) {
  const counterBytes = Buffer.alloc(4);
  counterBytes.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([rp, Buffer.from([0x40]), counterBytes]);
  const clientDataHash = createHash("sha256").update(clientData).digest();
  const nonce = createHash("sha256").update(Buffer.concat([authenticatorData, clientDataHash])).digest();
  const signature = sign("sha256", nonce, privateKey); // DER ECDSA, as App Attest returns
  return Buffer.from(encode({ signature: new Uint8Array(signature), authenticatorData: new Uint8Array(authenticatorData) }))
    .toString("base64");
}

async function assertingInstallation() {
  const context = setup();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credential = "nsi_" + base64url(Buffer.alloc(32, 7));
  context.sql.prepare(`INSERT INTO installations VALUES ('inst-1', 'key-1', ?, 'development', 0, ?, '', 0, 0)`)
    .run(publicKey.export({ type: "spki", format: "pem" }), createHash("sha256").update(credential).digest("hex"));
  const challenge = async () => (await context.call("POST", "/v1/challenges", { purpose: "assert" }, credential)).json();
  const clientDataFor = (c, extra = {}) => JSON.stringify({
    challengeId: c.challengeId, challenge: c.challenge, installationId: "inst-1", action: "assertion-check", ...extra,
  });
  const submit = (clientData, assertion) => context.call(
    "POST", "/v1/installations/current/assertion-check", { clientData, assertion }, credential);
  return { ...context, privateKey, credential, challenge, clientDataFor, submit };
}

test("accepts a valid assertion and advances the stored counter", async () => {
  const { sql, privateKey, challenge, clientDataFor, submit } = await assertingInstallation();
  for (const counter of [1, 5]) {
    const clientData = clientDataFor(await challenge());
    const response = await submit(clientData, assertionFor(privateKey, clientData, counter));
    assert.deepEqual([response.status, await response.json()], [200, { accepted: true, assertionCount: counter }]);
  }
  assert.equal(sql.prepare("SELECT sign_count FROM installations").get().sign_count, 5);
});

test("rejects assertion replay, stale counters, tampering and other-app RP IDs", async () => {
  const { privateKey, challenge, clientDataFor, submit } = await assertingInstallation();
  const first = clientDataFor(await challenge());
  const firstAssertion = assertionFor(privateKey, first, 3);
  assert.equal((await submit(first, firstAssertion)).status, 200);

  // Exact replay: challenge already consumed.
  assert.deepEqual(await (await submit(first, firstAssertion)).json(), { error: "challenge_invalid" });

  // Old assertion with fresh client data: signature covers different data.
  assert.equal((await submit(clientDataFor(await challenge()), firstAssertion)).status, 403);

  // Correctly signed, but counter does not increase.
  const stale = clientDataFor(await challenge());
  assert.equal((await submit(stale, assertionFor(privateKey, stale, 3))).status, 403);

  // Signed by another key.
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const foreign = clientDataFor(await challenge());
  assert.equal((await submit(foreign, assertionFor(other, foreign, 9))).status, 403);

  // Another app's RP ID.
  const rp = clientDataFor(await challenge());
  const otherRp = createHash("sha256").update("ABCDE12345.com.example.Other").digest();
  assert.equal((await submit(rp, assertionFor(privateKey, rp, 9, otherRp))).status, 403);

  // Client data that names a different action or does not echo the challenge.
  const action = await challenge();
  const wrongAction = clientDataFor(action, { action: "delete-everything" });
  assert.equal((await submit(wrongAction, assertionFor(privateKey, wrongAction, 9))).status, 403);
  const echo = await challenge();
  const wrongEcho = clientDataFor(echo, { challenge: "x" });
  assert.equal((await submit(wrongEcho, assertionFor(privateKey, wrongEcho, 9))).status, 403);
});

test("binds assertion challenges to the installation that requested them", async () => {
  const { sql, privateKey, clientDataFor, submit } = await assertingInstallation();
  sql.prepare("INSERT INTO attest_challenges VALUES ('other', 'AAAA', 'assert', 'inst-2', 0, 2000000000, NULL)").run();
  const clientData = clientDataFor({ challengeId: "other", challenge: "AAAA" });
  assert.deepEqual(await (await submit(clientData, assertionFor(privateKey, clientData, 1))).json(),
    { error: "challenge_invalid" });
});

test("loses a counter race instead of rolling the counter back", async () => {
  const context = await assertingInstallation();
  const c = await context.challenge();
  context.sql.prepare("UPDATE installations SET sign_count = 7").run();
  // Simulate a request that validated against the older counter before another request won.
  const response = await handle(new Request("https://poc.test/v1/installations/current/assertion-check", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + context.credential },
    body: JSON.stringify({ clientData: context.clientDataFor(c), assertion: "AAAA" }),
  }), context.env, { now: () => fixtureTime, verifyAssertion: () => ({ signCount: 6 }) });
  assert.equal(response.status, 403);
  assert.equal(context.sql.prepare("SELECT sign_count FROM installations").get().sign_count, 7);
});

test("purges challenges a day after expiry", async () => {
  const { sql, env } = setup();
  seedChallenge(sql, "old", development.challenge, { expiresAt: 100 });
  seedChallenge(sql, "fresh", development.challenge);
  await purgeChallenges(env, fixtureTime);
  assert.deepEqual(sql.prepare("SELECT challenge_id FROM attest_challenges").all().map((r) => r.challenge_id), ["fresh"]);
});
