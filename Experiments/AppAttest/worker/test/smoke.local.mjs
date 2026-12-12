// Local workerd smoke test. Start Wrangler first with the fixture App ID:
//   npx wrangler@4 dev --local --persist-to .wrangler/state --port 8788 \
//     --var APP_TEAM_ID:V8H6LQ9448 --var APP_BUNDLE_ID:io.uebelacker.AppAttestExample
// then run: node test/smoke.local.mjs
// Seeds local D1 only. Uses a public Apple fixture and a throwaway P-256 key.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { encode } from "cbor2";

const base = process.env.POC_URL ?? "http://127.0.0.1:8788";
const fixture = JSON.parse(readFileSync(new URL("fixtures/attestation-development.json", import.meta.url)));
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

function d1(sql) {
  execFileSync("npx", ["wrangler@4", "d1", "execute", "DB", "--local", "--persist-to", ".wrangler/state",
    "--command", sql], { stdio: "ignore" });
}

async function call(method, path, body, credential) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(credential ? { authorization: "Bearer " + credential } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

const results = [];
const check = (name, actual, expected) => {
  assert.deepEqual(actual, expected, name);
  results.push(name);
};

// 1. Challenge issuance through workerd's Web Crypto and D1.
const issued = await call("POST", "/v1/challenges", { purpose: "attest" });
check("challenge issued", [issued.status, Buffer.from(issued.body.challenge, "base64url").length], [201, 32]);

// 2. A real Apple attestation through node-app-attest under nodejs_compat. Its
//    leaf expired in 2024, so the expected outcome is a 403 whose Wrangler log
//    reason is "certificate outside validity period". That check runs only
//    after the library's chain, nonce, key, App ID, counter and AAGUID checks pass.
const fixtureChallenge = b64url(Buffer.from(fixture.challenge, "base64"));
d1(`INSERT INTO attest_challenges VALUES ('smoke-fixture', '${fixtureChallenge}', 'attest', NULL, 0, 4000000000, NULL)`);
const attested = await call("POST", "/v1/installations",
  { challengeId: "smoke-fixture", keyId: fixture.keyId, attestation: fixture.attestation });
check("fixture attestation reaches date check", [attested.status, attested.body.error], [403, "attestation_rejected"]);
const reused = await call("POST", "/v1/installations",
  { challengeId: "smoke-fixture", keyId: fixture.keyId, attestation: fixture.attestation });
check("burned challenge refused", reused.body.error, "challenge_invalid");

// 3. Credential and assertion path with a throwaway key seeded directly.
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const credential = "nsi_" + b64url(randomBytes(32));
const installationId = "smoke-" + randomBytes(4).toString("hex");
const pem = publicKey.export({ type: "spki", format: "pem" });
d1(`INSERT INTO installations VALUES ('${installationId}', '${installationId}', '${pem}', 'development', 0,
    '${createHash("sha256").update(credential).digest("hex")}', '', 0, 0)`);

const current = await call("GET", "/v1/installations/current", undefined, credential);
check("credential authenticates", [current.status, current.body.installationId], [200, installationId]);
check("bad credential refused", (await call("GET", "/v1/installations/current", undefined, "nsi_" + "A".repeat(43))).status, 401);

const rpIdHash = createHash("sha256").update("V8H6LQ9448.io.uebelacker.AppAttestExample").digest();
function assertion(clientData, counter) {
  const counterBytes = Buffer.alloc(4);
  counterBytes.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([0x40]), counterBytes]);
  const nonce = createHash("sha256").update(Buffer.concat([authenticatorData,
    createHash("sha256").update(clientData).digest()])).digest();
  return Buffer.from(encode({ signature: new Uint8Array(sign("sha256", nonce, privateKey)),
    authenticatorData: new Uint8Array(authenticatorData) })).toString("base64");
}
const c = (await call("POST", "/v1/challenges", { purpose: "assert" }, credential)).body;
const clientData = JSON.stringify({ challengeId: c.challengeId, challenge: c.challenge, installationId, action: "assertion-check" });
const signed = assertion(clientData, 1);
const accepted = await call("POST", "/v1/installations/current/assertion-check", { clientData, assertion: signed }, credential);
check("assertion accepted", [accepted.status, accepted.body.assertionCount], [200, 1]);
const replay = await call("POST", "/v1/installations/current/assertion-check", { clientData, assertion: signed }, credential);
check("assertion replay refused", [replay.status, replay.body.error], [403, "challenge_invalid"]);

console.log(`${results.length} smoke checks passed against ${base}`);
