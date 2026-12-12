// NextSeason App Attest feasibility POC. Isolated from the shipping app and
// from the monitoring POC. Never log attestations, assertions, key IDs,
// receipts or credentials.
import { X509Certificate } from "node:crypto";
import { decode } from "cbor2";
import { verifyAssertion, verifyAttestation } from "node-app-attest";

const encoder = new TextEncoder();
const challengeTtlSeconds = 300;
const maxBodyBytes = 16_384;

export function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(text) {
  if (typeof text !== "string" || !/^[\w+/=-]+$/.test(text)) throw new RequestError("invalid_request");
  const normal = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(normal), (character) => character.charCodeAt(0));
}

async function sha256Hex(text) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

class RequestError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ poc: "app-attest", event, ...fields }));
}

async function readJson(request) {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    throw new RequestError("invalid_request");
  }
  const text = await request.text();
  if (text.length > maxBodyBytes) throw new RequestError("invalid_request", 413);
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError("invalid_request");
  }
}

function appConfig(env) {
  if (!/^[A-Z0-9]{10}$/.test(env.APP_TEAM_ID ?? "") || !env.APP_BUNDLE_ID) {
    throw new RequestError("server_misconfigured", 500);
  }
  return {
    teamIdentifier: env.APP_TEAM_ID,
    bundleIdentifier: env.APP_BUNDLE_ID,
    allowDevelopmentEnvironment: env.ALLOW_DEVELOPMENT_ENVIRONMENT === "true",
  };
}

// Consume a challenge atomically. One SQL statement, so two concurrent uses
// cannot both succeed. Unknown, expired, reused and wrong-purpose challenges
// all fail identically.
async function consumeChallenge(db, challengeId, purpose, installationId, nowSeconds) {
  if (typeof challengeId !== "string" || challengeId.length > 64) throw new RequestError("invalid_request");
  const row = await db.prepare(
    `UPDATE attest_challenges SET consumed_at = ?1
     WHERE challenge_id = ?2 AND purpose = ?3 AND consumed_at IS NULL AND expires_at > ?1
       AND installation_id IS ?4
     RETURNING challenge`,
  ).bind(nowSeconds, challengeId, purpose, installationId).first();
  if (!row) throw new RequestError("challenge_invalid", 403);
  return row.challenge;
}

// node-app-attest 2.2.0 does not check certificate validity dates. Apple asks
// servers to validate the chain, so reject a leaf or intermediate outside its
// validity window at the time of registration.
export function checkCertificateDates(attestation, now) {
  const decoded = decode(attestation);
  for (const der of decoded?.attStmt?.x5c ?? []) {
    const certificate = new X509Certificate(der);
    if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
      throw new Error("certificate outside validity period");
    }
  }
}

async function createChallenge(request, env, now) {
  const body = await readJson(request);
  const nowSeconds = Math.floor(now / 1000);
  let purpose = "attest";
  let installationId = null;
  if (body.purpose === "assert") {
    purpose = "assert";
    installationId = (await authenticate(request, env, nowSeconds)).installation_id;
  } else if (body.purpose !== "attest") {
    throw new RequestError("invalid_request");
  }
  const challengeId = crypto.randomUUID();
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = nowSeconds + challengeTtlSeconds;
  await env.DB.prepare(
    `INSERT INTO attest_challenges (challenge_id, challenge, purpose, installation_id, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  ).bind(challengeId, challenge, purpose, installationId, nowSeconds, expiresAt).run();
  log("challenge_issued", { purpose });
  return json(201, { challengeId, challenge, expiresAt });
}

async function register(request, env, now, deps) {
  const body = await readJson(request);
  const config = appConfig(env);
  const nowSeconds = Math.floor(now / 1000);
  if (typeof body.keyId !== "string" || body.keyId.length > 64) throw new RequestError("invalid_request");
  const attestation = fromBase64(body.attestation);

  // Burn the challenge before validating, so a rejected attempt cannot retry it.
  const challenge = await consumeChallenge(env.DB, body.challengeId, "attest", null, nowSeconds);

  let verified;
  try {
    // clientData is the raw challenge bytes; the app passes SHA256(bytes) as clientDataHash.
    verified = deps.verifyAttestation({
      attestation, challenge: fromBase64(challenge), keyId: body.keyId, ...config,
    });
    deps.checkCertificateDates(attestation, now);
  } catch (error) {
    log("attestation_rejected", { reason: error.message });
    throw new RequestError("attestation_rejected", 403);
  }

  const installationId = crypto.randomUUID();
  const credential = "nsi_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
  const inserted = await env.DB.prepare(
    `INSERT INTO installations
       (installation_id, key_id, public_key, environment, sign_count, credential_hash, receipt, created_at, last_seen_at)
     VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?7)
     ON CONFLICT (key_id) DO NOTHING
     RETURNING installation_id`,
  ).bind(
    installationId, verified.keyId, verified.publicKey, verified.environment,
    await sha256Hex(credential), base64url(verified.receipt), nowSeconds,
  ).first();
  if (!inserted) {
    log("registration_duplicate_key");
    throw new RequestError("key_already_registered", 409);
  }
  log("installation_registered", { environment: verified.environment });
  return json(201, { installationId, credential, environment: verified.environment });
}

async function authenticate(request, env, nowSeconds) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer (nsi_[\w-]{43})$/.exec(header);
  if (!match) throw new RequestError("invalid_credential", 401);
  const row = await env.DB.prepare(
    `UPDATE installations SET last_seen_at = ?1 WHERE credential_hash = ?2
     RETURNING installation_id, public_key, environment, sign_count, created_at`,
  ).bind(nowSeconds, await sha256Hex(match[1])).first();
  if (!row) throw new RequestError("invalid_credential", 401);
  return row;
}

async function currentInstallation(request, env, now) {
  const row = await authenticate(request, env, Math.floor(now / 1000));
  return json(200, {
    installationId: row.installation_id,
    environment: row.environment,
    createdAt: row.created_at,
    assertionCount: row.sign_count,
  });
}

// A sample "sensitive" request: requires the bearer credential plus a fresh
// App Attest assertion over client data that names the challenge, the
// installation and the action.
async function assertedAction(request, env, now, deps) {
  const nowSeconds = Math.floor(now / 1000);
  const installation = await authenticate(request, env, nowSeconds);
  const body = await readJson(request);
  const config = appConfig(env);
  if (typeof body.clientData !== "string" || body.clientData.length > 4096) throw new RequestError("invalid_request");
  const assertion = fromBase64(body.assertion);

  let clientData;
  try {
    clientData = JSON.parse(body.clientData);
  } catch {
    throw new RequestError("invalid_request");
  }
  const challenge = await consumeChallenge(
    env.DB, clientData?.challengeId, "assert", installation.installation_id, nowSeconds,
  );

  let signCount;
  try {
    if (clientData.challenge !== challenge
      || clientData.installationId !== installation.installation_id
      || clientData.action !== "assertion-check") {
      throw new Error("client data mismatch");
    }
    ({ signCount } = deps.verifyAssertion({
      assertion,
      payload: body.clientData,
      publicKey: installation.public_key,
      signCount: installation.sign_count,
      teamIdentifier: config.teamIdentifier,
      bundleIdentifier: config.bundleIdentifier,
    }));
  } catch (error) {
    log("assertion_rejected", { reason: error.message });
    throw new RequestError("assertion_rejected", 403);
  }

  // Compare-and-set: a concurrent request with the same or lower counter loses.
  const updated = await env.DB.prepare(
    `UPDATE installations SET sign_count = ?1
     WHERE installation_id = ?2 AND sign_count < ?1 RETURNING sign_count`,
  ).bind(signCount, installation.installation_id).first();
  if (!updated) {
    log("assertion_rejected", { reason: "counter race" });
    throw new RequestError("assertion_rejected", 403);
  }
  log("assertion_accepted");
  return json(200, { accepted: true, assertionCount: signCount });
}

const routes = {
  "POST /v1/challenges": createChallenge,
  "POST /v1/installations": register,
  "GET /v1/installations/current": currentInstallation,
  "POST /v1/installations/current/assertion-check": assertedAction,
};

export async function handle(request, env, deps = {}) {
  const now = deps.now?.() ?? Date.now();
  const resolved = {
    verifyAttestation: deps.verifyAttestation ?? verifyAttestation,
    verifyAssertion: deps.verifyAssertion ?? verifyAssertion,
    checkCertificateDates: deps.checkCertificateDates ?? checkCertificateDates,
  };
  const route = routes[request.method + " " + new URL(request.url).pathname];
  if (!route) return json(404, { error: "not_found" });
  try {
    return await route(request, env, now, resolved);
  } catch (error) {
    if (error instanceof RequestError) return json(error.status, { error: error.code });
    log("unexpected_error", { name: error?.name });
    return json(500, { error: "internal_error" });
  }
}

export async function purgeChallenges(env, now = Date.now()) {
  // Keep a day of consumed or expired rows for inspection during the POC.
  return env.DB.prepare("DELETE FROM attest_challenges WHERE expires_at < ?1")
    .bind(Math.floor(now / 1000) - 86_400).run();
}

export default {
  fetch: (request, env) => handle(request, env),
  scheduled: (_controller, env) => purgeChallenges(env),
};
