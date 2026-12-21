#!/usr/bin/env node
// Hosted timestamp-restore drill for Phase 2 (#25 acceptance criterion,
// design §13). Owner-run, with the owner's approval: it CREATES throwaway
// Cloudflare resources (nextseason-dev-main/-journal D1, nextseason-dev-dispatch
// /-dlq queues, the nextseason-dev Worker from src/index.ts), runs the §13
// timeline over real HTTP, restores the main DB with runbook step 2
// --timestamp, runs steps 3–7, checks (1)–(3), then DELETES everything.
// Takes about an hour (a 15-minute gap and an 11-minute drain).
//
// Usage (from Server/, wrangler logged in, Node 20+):
//   node validation/drill-p2.mjs                 run the drill
//   node validation/drill-p2.mjs --cleanup-only  delete leftovers
// Results: validation/drill-p2-results.json (not committed). No credential,
// token or JWS is written to the results or the console.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.chdir(new URL("..", import.meta.url).pathname);
const CFG = "validation/wrangler.drill.jsonc";
const RESULTS = "validation/drill-p2-results.json";
const MAIN = "nextseason-dev-main", JOURNAL = "nextseason-dev-journal";
const Q = "nextseason-dev-dispatch", DLQ = "nextseason-dev-dispatch-dlq";
const BUNDLE_ID = "com.TrialByFyre.NextSeason";
const PLUS_MONTHLY = "com.trialbyfyre.nextseason.plus.monthly";
const MIN = 60_000;
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };

// ------------------------------------------------------------------ helpers
const log = (m) => console.log(`\n[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const results = {};
const record = (key, value) => {
  results[key] = value;
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));
  console.log(`  ${key}: ${JSON.stringify(value).slice(0, 400)}`);
};
const failures = [];
const check = (ok, what) => { if (!ok) { failures.push(what); console.log(`  FAIL: ${what}`); } return ok; };

function wrangler(args, options = {}) {
  return execFileSync("npx", ["wrangler", ...args], { env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options });
}
function tryWrangler(args, options) {
  try { return wrangler(args, options); } catch (e) { return `${e.stdout ?? ""}${e.stderr ?? ""}`; }
}
/** Runs SQL on a remote throwaway DB; returns the LAST statement's rows. */
function sql(db, command) {
  const out = wrangler(["d1", "execute", db, "--remote", "--json", "-c", CFG, `--command=${command}`]);
  const parsed = JSON.parse(out);
  return parsed.at(-1)?.results ?? [];
}
const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
function runbook(...args) {
  log(`runbook ${args.join(" ")}`);
  return execFileSync("scripts/restore/runbook.sh", ["dev", ...args], { env: { ...env, WRANGLER_CONFIG: CFG }, encoding: "utf8" });
}

const b64url = (data) => Buffer.from(typeof data === "string" ? data : data).toString("base64url");
const sha256Hex = async (bytes) => Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
const verifierFor = (secret) => sha256Hex(Buffer.concat([Buffer.from("nsc-v1:"), Buffer.from(secret)]));
const bearer = (id, secret) => `Bearer nsc_${id}.${b64url(secret)}`;

// The dev-only TEST StoreKit chain (test/fixtures/storekit-test-ca.ts).
const ca = Object.fromEntries([...readFileSync("test/fixtures/storekit-test-ca.ts", "utf8")
  .matchAll(/export const (\w+) = "([^"]+)"/g)].map((m) => [m[1], m[2]]));
async function testJws(payload) {
  const key = await crypto.subtle.importKey("pkcs8", Buffer.from(ca.TEST_LEAF_PKCS8_B64, "base64"),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = { alg: "ES256", x5c: [ca.TEST_LEAF_B64, ca.TEST_INTERMEDIATE_B64, ca.TEST_ROOT_B64] };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

// ------------------------------------------------------------------ cleanup
function cleanup() {
  log("Cleanup: deleting every throwaway resource");
  tryWrangler(["queues", "consumer", "remove", Q, "nextseason-dev"]);
  tryWrangler(["queues", "consumer", "remove", DLQ, "nextseason-dev"]);
  tryWrangler(["delete", "--name", "nextseason-dev", "--force"]);
  tryWrangler(["queues", "delete", Q]);
  tryWrangler(["queues", "delete", DLQ]);
  // Delete D1 by name from outside Server/, so wrangler.jsonc's placeholder IDs aren't used.
  const cwd = join(tmpdir(), `drill-${Date.now()}`);
  execFileSync("mkdir", ["-p", cwd]);
  for (const db of [MAIN, JOURNAL]) {
    try { execFileSync("npx", ["--prefix", process.cwd(), "wrangler", "d1", "delete", db, "-y"], { cwd, env, stdio: "pipe" }); } catch { /* absent */ }
  }
  rmSync(CFG, { force: true });
  const d1 = tryWrangler(["d1", "list"]), queues = tryWrangler(["queues", "list"]);
  const left = [...d1.split("\n"), ...queues.split("\n")].filter((l) => l.includes("nextseason-dev"));
  console.log(left.length ? `  REMAINING: ${left.join(" | ")}` : "  nothing left");
  return left.length === 0;
}
if (process.argv.includes("--cleanup-only")) process.exit(cleanup() ? 0 : 1);

// ------------------------------------------------------------------ the drill
const NAMES = ["I1", "I2", "I3", "I4", "I5", "I6", "I7", "I8", "I10", "I11", "I12", "I13"];
let url = "", notificationSecret = "";
const dev = {}; const rotated = {}; const claims = {};

async function call(method, path, { device, body, auth } = {}) {
  const headers = { "content-type": "application/json" };
  const a = auth ?? device?.bearer;
  if (a) headers.authorization = a;
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    const parsed = text ? JSON.parse(text) : {};
    if (r.status === 503 && attempt < 5) { await sleep(5000); continue; } // transient
    return { status: r.status, body: parsed };
  }
}
async function ok(status, what, promise) {
  const r = await promise;
  if (r.status !== status) throw new Error(`${what}: expected ${status}, got ${r.status} ${r.body.error ?? ""}`);
  return r;
}
const watchlist = (revision, ids) => ({
  revision, complete: true, country: "US",
  shows: ids.map((tvmazeId, order) => ({ tvmazeId, state: "active", order, addedAt: new Date(Date.UTC(2024, 0, 1) + tvmazeId * 1000).toISOString() })),
});
const tokenOf = (k) => (k + 10).toString(16).padStart(2, "0").repeat(32);

async function seedInstallation(name, atid) {
  const id = uuid(); const secret = crypto.getRandomValues(new Uint8Array(32)); const now = Date.now();
  sql(MAIN, `INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier,
      credential_generation, created_at, last_contact_at, app_transaction_id, projection_token, projection_due_at)
    VALUES (${lit(id)}, 'active', 'development', 'verified', 'dev', ${lit(`key-${id}`)}, ${lit(await verifierFor(secret))},
      1, ${now}, ${now}, ${lit(atid)}, 'seed', NULL)`);
  return { name, installationId: id, secret, bearer: bearer(id, secret) };
}

const ownerRequestSql = readFileSync("scripts/ops/sql/owner-request.sql", "utf8");
/** Submits owner requests in order and waits until the Worker has run all. */
async function owner(list) {
  const ids = [];
  for (const [action, subject, args = {}] of list) {
    const requestId = uuid();
    let s = ownerRequestSql;
    for (const [k, v] of Object.entries({ request_id: requestId, op_id: uuid(), action, subject, args_json: JSON.stringify(args) })) {
      s = s.replaceAll(`{{${k}}}`, v);
    }
    const [row] = sql(JOURNAL, s);
    if (!row) throw new Error(`owner request refused: ${action} ${subject}`);
    ids.push(requestId);
    await sleep(1100); // distinct requested_at, so the Worker keeps this order
  }
  const deadline = Date.now() + 6 * MIN;
  while (Date.now() < deadline) {
    const rows = sql(JOURNAL, `SELECT request_id, action, subject, state FROM owner_requests WHERE request_id IN (${ids.map(lit).join(",")})`);
    const bad = rows.filter((r) => r.state === "refused" || r.state === "failed");
    if (bad.length) throw new Error(`owner requests not done: ${JSON.stringify(bad)}`);
    if (rows.length === ids.length && rows.every((r) => r.state === "done")) return;
    await sleep(15_000);
  }
  throw new Error("owner requests didn't finish within 6 minutes");
}
const inst = (n) => `inst:${dev[n].installationId}`;

async function rotate(n) {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  await ok(202, `rotate ${n}`, call("POST", "/v1/credentials/rotate", { device: dev[n], body: { newVerifier: await verifierFor(secret) } }));
  const next = { ...dev[n], secret, bearer: bearer(dev[n].installationId, secret) };
  await ok(200, `promote ${n}`, call("GET", "/v1/installations/current", { device: next }));
  rotated[n] = next;
}

async function setup() {
  log("Seed installations, claims and S1 (directly: App Attest can't run off-device)");
  sql(MAIN, `UPDATE config SET value = '1' WHERE key IN ('provisional_enabled', 'min_bundle_version')`);
  for (const n of NAMES) dev[n] = await seedInstallation(n, n === "I13" ? "atid-c2" : `atid-${n}`);
  const now = Date.now();
  for (const c of ["C1", "C2", "C3"]) {
    claims[c] = uuid();
    sql(MAIN, `INSERT INTO complimentary_claims (id, backend, app_transaction_id, status, claim_code, claimed_at)
      VALUES (${lit(claims[c])}, 'dev', ${lit(`atid-${c.toLowerCase()}`)}, 'pending', 'CODE-1234', ${now})`);
  }
  sql(MAIN, `INSERT INTO sub_transactions (transaction_id, original_transaction_id, environment, product_id, purchase_date,
      expires_date, expires_signed_at, first_seen_signed_at) VALUES ('S1-1', 'S1', 'Sandbox', ${lit(PLUS_MONTHLY)}, ${now - 86_400_000},
      ${now + 30 * 86_400_000}, ${now - 1000}, ${now - 1000});
    INSERT INTO sub_status (original_transaction_id, status, status_signed_at, last_transaction_id, status_expires_date)
      VALUES ('S1', 1, ${now - 1000}, 'S1-1', ${now + 30 * 86_400_000});
    INSERT INTO entitlement_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id, state, linked_at, last_seen_at)
      VALUES ('subscription', 'S1', ${lit(dev.I3.installationId)}, 'atid-I3', 'effective', ${now}, ${now})`);
  log("Waiting 70 s for the Worker's config cache");
  await sleep(70_000);
  log("Watchlists and tokens over HTTP");
  for (const [k, n] of NAMES.entries()) {
    await ok(200, `watchlist ${n}`, call("PUT", "/v1/watchlist", { device: dev[n], body: watchlist(1, [1, 2, 3]) }));
    await ok(200, `token ${n}`, call("PUT", "/v1/apns-token", { device: dev[n], body: { authorizationStatus: "authorized", token: tokenOf(k) } }));
  }
  sql(MAIN, `UPDATE shows SET validation = 'valid', admitted_at = 0; UPDATE installations SET projection_due_at = 0`);
  log("Waiting 2.5 minutes for the projection cron");
  await sleep(150_000);
  record("setup_effective_associations", sql(MAIN, `SELECT COUNT(*) AS n FROM watchlist_associations WHERE effective_monitoring = 1`)[0]?.n);
}

async function group1() {
  log("Group 1");
  await ok(204, "delete I1", call("DELETE", "/v1/installations/current", { device: dev.I1 }));
  await ok(200, "withdraw I3", call("PUT", "/v1/apns-token", { device: dev.I3, body: { authorizationStatus: "denied" } }));
  await rotate("I4");
  await owner([
    ["suspended", inst("I2")], ["suspended", inst("I3")], ["unsuspended", inst("I3")],
    ["complimentary_approved", `claim:${claims.C1}`], ["complimentary_revoked", `claim:${claims.C1}`],
    ["complimentary_approved", `claim:${claims.C2}`], ["complimentary_approved", `claim:${claims.C3}`],
    ["suspended", inst("I10")], ["config_set", "config:provisional_enabled", { value: "0" }], ["purged", inst("I8")],
  ]);
}

async function group2() {
  log("Group 2");
  dev.I9 = await seedInstallation("I9", null);
  await sleep(1000);
  await ok(204, "delete I9", call("DELETE", "/v1/installations/current", { device: dev.I9 }));
  await ok(204, "delete I5", call("DELETE", "/v1/installations/current", { device: dev.I5 }));
  // A suspended installation can't call the API, so "unsuspend I10" comes
  // before I10's own token DELETE (design notes, Phase 2a).
  await owner([["unsuspended", inst("I10")]]);
  await ok(204, "delete I10 token", call("DELETE", "/v1/apns-token", { device: dev.I10 }));
  await ok(200, "move I12's token to I13", call("PUT", "/v1/apns-token", {
    device: dev.I13, body: { authorizationStatus: "authorized", token: tokenOf(NAMES.indexOf("I12")) },
  }));
  const now = Date.now();
  const refund = await testJws({
    notificationType: "REFUND", notificationUUID: uuid(), version: "2.0", signedDate: now,
    data: {
      bundleId: BUNDLE_ID, environment: "Sandbox", status: 5,
      signedTransactionInfo: await testJws({
        transactionId: "S1-1", originalTransactionId: "S1", bundleId: BUNDLE_ID, productId: PLUS_MONTHLY,
        purchaseDate: now - 86_400_000, expiresDate: now + 30 * 86_400_000, revocationDate: now - 500, revocationReason: 0,
        signedDate: now, environment: "Sandbox", type: "Auto-Renewable Subscription", inAppOwnershipType: "PURCHASED",
        appTransactionId: "atid-I3",
      }),
    },
  });
  await ok(200, "refund S1 (test-signed, dev only)", call("POST", `/v1/appstore/notifications/${notificationSecret}`, { body: { signedPayload: refund } }));
  await rotate("I11");
  await owner([
    ["suspended", inst("I6")], ["reset", inst("I7")], ["complimentary_revoked", `claim:${claims.C3}`],
    ["config_set", "config:min_bundle_version", { value: "2" }],
  ]);
  await ok(200, "watchlist I12", call("PUT", "/v1/watchlist", { device: dev.I12, body: watchlist(2, [1, 2]) }));
}

function subjectRows() {
  const out = {};
  for (const r of sql(MAIN, `SELECT id, status, credential_verifier, credential_generation, deleted_at, rotation_required_at,
      last_security_op, security_changed_at FROM installations`)) out[`inst:${r.id}`] = JSON.stringify(r);
  for (const r of sql(MAIN, `SELECT id, status, revoked_at, decided_at, last_security_op, security_changed_at FROM complimentary_claims`)) {
    out[`claim:${r.id}`] = JSON.stringify(r);
  }
  for (const r of sql(MAIN, `SELECT subject, op_id, at FROM security_effects`)) out[`effect:${r.subject}`] = JSON.stringify(r);
  return out;
}

async function code(device) {
  const r = await call("GET", "/v1/installations/current", { device });
  return r.status === 200 ? 200 : `${r.status} ${r.body.error}`;
}
const n1 = (q) => Number(sql(MAIN, q)[0]?.n ?? -1);

async function expectFinalState(rotationPresent) {
  for (const n of ["I1", "I5", "I9"]) check(await code(dev[n]) === "410 installation_deleted", `${n} → 410 installation_deleted`);
  check(await code(dev.I8) === "401 unauthenticated", "I8 → 401 unauthenticated");
  for (const n of ["I2", "I6"]) check(await code(dev[n]) === "403 installation_suspended", `${n} → 403 installation_suspended`);
  for (const n of ["I3", "I10"]) check(await code(dev[n]) === 200, `${n} → 200`);
  check(await code(dev.I7) === "401 credential_reset", "I7 → 401 credential_reset");
  for (const n of ["I4", "I11"]) {
    if (rotationPresent[n]) {
      check(await code(rotated[n]) === 200, `${n} new secret → 200 (rotation present)`);
      check(await code(dev[n]) === "401 unauthenticated", `${n} old secret → 401 unauthenticated`);
    } else {
      check(await code(dev[n]) === "401 credential_reset", `${n} old secret → 401 credential_reset (rotation lost)`);
      check(await code(rotated[n]) === "401 unauthenticated", `${n} new secret → 401 unauthenticated`);
    }
  }
  for (const c of ["C1", "C3"]) {
    const [row] = sql(MAIN, `SELECT status, revoked_at FROM complimentary_claims WHERE id = ${lit(claims[c])}`);
    check(row?.status === "rejected" && row?.revoked_at !== null, `${c} rejected and revoked`);
    check(n1(`SELECT COUNT(*) AS n FROM entitlement_links WHERE entitlement_kind = 'complimentary' AND entitlement_id = ${lit(claims[c])}`) === 0, `${c} has no links`);
  }
  check(n1(`SELECT COUNT(*) AS n FROM complimentary_claims WHERE id = ${lit(claims.C2)} AND status = 'approved'`) === 1, "C2 approved");
  for (const n of ["I3", "I10", "I12"]) {
    check(n1(`SELECT COUNT(*) AS n FROM apns_tokens WHERE installation_id = ${lit(dev[n].installationId)}`) === 0, `${n} holds no token row`);
  }
  check(n1(`SELECT COUNT(*) AS n FROM sub_transactions WHERE original_transaction_id = 'S1' AND revocation_date IS NOT NULL`) === 1, "S1 revoked");
  const i3 = await call("GET", "/v1/installations/current", { device: dev.I3 });
  check(i3.body.effectivePlan === "free", "I3 free (S1 revoked, even in the no-downgrade window)");
  const cfg = (k) => sql(MAIN, `SELECT value FROM config WHERE key = ${lit(k)}`)[0]?.value;
  check(cfg("provisional_enabled") === "0", "config provisional_enabled = 0");
  check(cfg("min_bundle_version") === "2", "config min_bundle_version = 2");
  const resend = await call("PUT", "/v1/watchlist", { device: dev.I12, body: watchlist(3, [1, 2]) });
  check(resend.status === 200, `I12 resend accepted (${resend.status})`);
}

function expectNoResurrection(when) {
  for (const n of ["I1", "I2", "I5", "I6", "I8", "I9"]) {
    const id = lit(dev[n].installationId);
    check(n1(`SELECT COUNT(*) AS n FROM watchlist_associations WHERE installation_id = ${id} AND effective_monitoring = 1`) === 0, `${when}: ${n} has no demand`);
    check(n1(`SELECT COUNT(*) AS n FROM apns_tokens t JOIN installations i ON i.id = t.installation_id
      WHERE t.installation_id = ${id} AND (t.disabled_version IS NULL OR t.disabled_version <> t.token_version)
        AND i.status IN ('active', 'provisional')`) === 0, `${when}: ${n} has no usable token`);
    if (n !== "I2" && n !== "I6") check(n1(`SELECT COUNT(*) AS n FROM apns_tokens WHERE installation_id = ${id}`) === 0, `${when}: ${n} has no token row`);
    check(n1(`SELECT COUNT(*) AS n FROM entitlement_links WHERE installation_id = ${id} AND state = 'effective'`) === 0, `${when}: ${n} has no effective link`);
  }
}

function expectReplayed() {
  const ops = sql(JOURNAL, `SELECT op_id, subject FROM journal WHERE outcome = 'committed' ORDER BY seq`);
  check(ops.length > 20, `journal holds the drill's operations (${ops.length})`);
  const present = new Map(sql(MAIN, `SELECT op_id, COUNT(*) AS n FROM security_ops GROUP BY op_id`).map((r) => [r.op_id, r.n]));
  for (const op of ops) check(present.get(op.op_id) === 1, `op of ${op.subject} present exactly once`);
  const last = new Map(ops.map((o) => [o.subject, o.op_id]));
  const effects = new Map(sql(MAIN, `SELECT subject, op_id FROM security_effects`).map((r) => [r.subject, r.op_id]));
  for (const [subject, opId] of last) check(effects.get(subject) === opId, `${subject}: last_security_op is its last operation`);
}

async function main() {
  console.log(wrangler(["whoami"]).split("\n").filter((l) => /account|logged/i.test(l)).slice(0, 3).join("\n"));
  if (tryWrangler(["d1", "list"]).includes(MAIN)) throw new Error("Resources from an earlier run exist; run --cleanup-only first.");
  rmSync(RESULTS, { force: true });

  log("1. Create throwaway resources and deploy src/index.ts");
  const idOf = (out) => out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  const mainId = idOf(wrangler(["d1", "create", MAIN])), journalId = idOf(wrangler(["d1", "create", JOURNAL]));
  if (!mainId || !journalId) throw new Error("D1 create failed");
  wrangler(["queues", "create", Q]); wrangler(["queues", "create", DLQ]);
  writeFileSync(CFG, JSON.stringify({
    name: "nextseason-dev", main: "../src/index.ts", compatibility_date: "2026-12-19",
    compatibility_flags: ["fetch_redirect_error", "nodejs_compat"], limits: { cpu_ms: 300 },
    workers_dev: true, preview_urls: false, observability: { enabled: true },
    vars: { BACKEND: "dev", BUNDLE_ID, TEAM_ID: "JTVUXCB28U" },
    ratelimits: [{ name: "IP_LIMITER", namespace_id: "2599", simple: { limit: 60, period: 60 } }],
    triggers: { crons: ["* * * * *", "*/5 * * * *", "17 3 * * *"] },
    d1_databases: [
      { binding: "DB", database_name: MAIN, database_id: mainId, migrations_dir: "../migrations/main" },
      { binding: "JOURNAL", database_name: JOURNAL, database_id: journalId, migrations_dir: "../migrations/journal" },
    ],
    queues: {
      producers: [{ binding: "DISPATCH", queue: Q }],
      consumers: [
        { queue: Q, max_batch_size: 10, max_batch_timeout: 5, max_retries: 5, retry_delay: 60, dead_letter_queue: DLQ },
        { queue: DLQ, max_batch_size: 10, max_batch_timeout: 5, max_retries: 10, retry_delay: 300 },
      ],
    },
  }, null, 2));
  wrangler(["d1", "migrations", "apply", MAIN, "--remote", "-c", CFG]);
  wrangler(["d1", "migrations", "apply", JOURNAL, "--remote", "-c", CFG]);
  const deployed = wrangler(["deploy", "-c", CFG]);
  url = deployed.match(/https:\/\/nextseason-dev\.[a-z0-9.-]+\.workers\.dev/)?.[0] ?? "";
  if (!url) throw new Error("deploy failed or no workers.dev URL");
  notificationSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  wrangler(["secret", "put", "NOTIFICATION_PATH", "-c", CFG], { input: notificationSecret });
  wrangler(["secret", "put", "STOREKIT_TEST_ROOT_B64", "-c", CFG], { input: ca.TEST_ROOT_B64 });
  await sleep(20_000);

  await setup();
  await group1();
  log("Waiting 15 minutes");
  await sleep(15 * MIN);
  const T = sql(JOURNAL, `SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now') AS t`)[0].t;
  record("T", T);
  await sleep(MIN);
  await group2();
  record("journal_ops", sql(JOURNAL, `SELECT subject, action, outcome, strftime('%H:%M:%S', at / 1000, 'unixepoch') AS at FROM journal ORDER BY seq`));

  log("2. Restore runbook: steps 1 and 2 --timestamp T");
  const rid = uuid();
  runbook("1", rid);
  log("Drain: waiting 11.5 minutes");
  await sleep(690_000);
  const step2 = runbook("2", rid, "--timestamp", T);
  record("step2_reported", step2.split("\n").filter((l) => /bookmark|Latest write|land/i.test(l)));

  // Landing point and pre-replay state.
  const presentOps = new Set(sql(MAIN, `SELECT op_id FROM security_ops`).map((r) => r.op_id));
  const rowsBefore = subjectRows();
  const generation = (n) => sql(MAIN, `SELECT credential_generation AS g FROM installations WHERE id = ${lit(dev[n].installationId)}`)[0]?.g;
  const rotationPresent = { I4: generation("I4") === 2, I11: generation("I11") === 2 };
  const committed = sql(JOURNAL, `SELECT op_id, subject FROM journal WHERE outcome = 'committed' ORDER BY seq`);
  const bySubject = new Map();
  for (const o of committed) bySubject.set(o.subject, [...(bySubject.get(o.subject) ?? []), o.op_id]);
  const allPresent = [...bySubject].filter(([, ops]) => ops.every((o) => presentOps.has(o))).map(([s]) => s);
  const someLost = [...bySubject].filter(([, ops]) => ops.some((o) => !presentOps.has(o))).map(([s]) => s);
  const latest = sql(MAIN, `SELECT MAX(committed_at) AS at FROM security_ops`)[0]?.at;
  record("landing", {
    latest_present_write: latest ? new Date(latest).toISOString() : null, T,
    ops_present: committed.filter((o) => presentOps.has(o.op_id)).length, ops_lost: committed.filter((o) => !presentOps.has(o.op_id)).length,
    subjects_all_present: allPresent.length, subjects_some_lost: someLost.length, rotation_present: rotationPresent,
  });

  log("3. Steps 3 and 4 (replay by the Worker job)");
  runbook("3", rid);
  runbook("4", rid);
  const deadline = Date.now() + 15 * MIN;
  while (Date.now() < deadline && sql(JOURNAL, `SELECT replay_state AS s FROM flags WHERE id = 1`)[0]?.s !== "done") await sleep(20_000);
  runbook("4", rid, "--replayed");
  const report = sql(JOURNAL, `SELECT op_id, subject, result FROM replay_report WHERE restore_id = ${lit(rid)}`);
  record("replay_report", report.reduce((a, r) => ({ ...a, [r.result]: (a[r.result] ?? 0) + 1 }), {}));
  const rowsAfter = subjectRows();
  for (const s of allPresent) {
    check(rowsAfter[s] === rowsBefore[s] && rowsAfter[`effect:${s}`] === rowsBefore[`effect:${s}`], `check 2: ${s} untouched by replay`);
  }
  for (const r of report) if (presentOps.has(r.op_id)) check(r.result !== "applied", `check 2: present op of ${r.subject} not applied again`);

  log("4. Steps 5, 6, 7");
  runbook("5", rid); runbook("6", rid); runbook("7", rid);
  log("Waiting 70 s for flag caches");
  await sleep(70_000);

  log("5. Checks");
  expectReplayed();
  await expectFinalState(rotationPresent);
  expectNoResurrection("after step 7");
  log("Waiting 3 minutes for a projection cycle");
  await sleep(3 * MIN);
  expectNoResurrection("after a projection cycle");
  record("history_recovery", "not run: the drill has no App Store Server API key (covered locally, P2-16/58/59)");
  record("coverage", {
    check1_lost_ops: someLost.length > 0, check2_all_present_subjects: allPresent.length > 0,
    partial: !(someLost.length > 0 && allPresent.length > 0),
  });
  record("not_covered_hosted", "--already-restored and uncertain rows (P2-6, P2-7), P2-45, P2-47: covered locally");
  record("failures", failures);
}

let exitCode = 1;
try {
  await main();
  exitCode = failures.length ? 1 : 0;
  log(`Done: ${failures.length} failure(s). Results in ${RESULTS}.`);
} catch (e) {
  console.error(`\nABORTED: ${e.message}`);
  record("aborted", e.message);
} finally {
  if (!cleanup()) exitCode = 1;
}
process.exit(exitCode);
