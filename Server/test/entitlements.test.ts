// Phase 2 entitlements: evidence, lookups, notifications, plan rules, claims,
// link admission (P2-10–P2-18, P2-35, P2-36, P2-38, P2-39, P2-49–P2-53,
// P2-58, P2-68).

import { describe, expect, it } from "vitest";
import { openContext } from "../src/db/guarded";
import { signAppleJwt } from "../src/entitlements/apple-api";
import { effectivePlan, GRACE_MS, subscriptionState, type SubscriptionFacts } from "../src/entitlements/plan";
import { runStatusJob } from "../src/entitlements/status-job";
import { getFlags } from "../src/config";
import { projectInstallation } from "../src/projection";
import { appTx, Client, DAY, fakeJws, NOTIFICATION_PATH, PLUS_MONTHLY, tx, type Device } from "./api";
import { count, db, journal, setFlag, useFreshDatabases } from "./helpers";
import { seedInstallation, seedLink } from "./world";

useFreshDatabases();

let revision = 0;
const evidence = (c: Client, d: Device, atid: string, otids: string[], options: { complete?: boolean; rev?: number } = {}) =>
  c.call("POST", "/v1/entitlements/evidence", {
    device: d,
    body: {
      evidenceRevision: options.rev ?? ++revision, complete: options.complete ?? true, appTransactionJWS: appTx(atid),
      transactionJWS: otids.map((o) => fakeJws(tx({ originalTransactionId: o, appTransactionId: atid }))),
    },
  });

describe("evidence", () => {
  it("links a verified subscription and grants Plus", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    const r = await evidence(c, d, "A", ["S1"]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ effectivePlan: "plus", planReason: "verified" });
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'S1' AND state = 'effective'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE app_transaction_id = 'A'`)).toBe(1);
  });

  it("P2-11, P2-68: Apple down: 202 pending_verification, no Plus; the status job and projection grant Plus later", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.failure = "unavailable";
    const r = await evidence(c, d, "A", ["S1"]);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ effectivePlan: "free", planReason: "pending_verification" });
    expect(r.body.links.length).toBeGreaterThan(0);
    // Apple recovers; the app is closed. The status job verifies, the
    // projection admits and grants Plus with no new request from the device.
    c.services.apple.failure = null;
    c.services.apple.setActive("S1");
    await db().prepare(`UPDATE apple_lookups SET lease_until = NULL, fetched_at = 0`).run();
    const ctx = await openContext(db());
    expect(await runStatusJob(c.env, c.services, ctx, await getFlags(db()))).toBeGreaterThan(0);
    await projectInstallation(c.env, d.installationId);
    const current = await c.call("GET", "/v1/installations/current", { device: d });
    expect(current.body).toMatchObject({ effectivePlan: "plus", planReason: "verified" });
  });

  it("P2-12: two evidence requests for one subscription make one Apple call", async () => {
    const c = new Client();
    const a = await c.register();
    const b = await c.register();
    c.services.apple.setActive("S1");
    const [x, y] = await Promise.all([evidence(c, a, "A", ["S1"]), evidence(c, b, "A", ["S1"])]);
    expect([x.status, y.status].sort()).toEqual([200, 200]);
    expect(c.services.apple.calls).toEqual(["S1"]);
  });

  it("P2-13: Apple 429 backs off until Retry-After and uses stored facts", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    expect((await evidence(c, d, "A", ["S1"])).body.effectivePlan).toBe("plus");
    c.services.apple.failure = "rate_limited";
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    expect((await evidence(c, d, "A", ["S1"])).body.effectivePlan).toBe("plus");
    const calls = c.services.apple.calls.length;
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    await evidence(c, d, "A", ["S1"]);
    expect(c.services.apple.calls.length).toBe(calls); // backing off: no call
    expect(await count(`SELECT COUNT(*) FROM checkpoints WHERE name = 'apple_backoff'`)).toBe(1);
  });

  it("P2-49: a stale revision merges Apple facts but changes no link or account", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("SB");
    c.services.apple.setActive("SA");
    expect((await evidence(c, d, "B", ["SB"], { rev: 10 })).status).toBe(200);
    const stale = await evidence(c, d, "A", ["SA"], { rev: 9 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "stale_revision", currentEvidenceRevision: 10 });
    expect(await count(`SELECT COUNT(*) FROM sub_status WHERE original_transaction_id = 'SA'`)).toBe(1); // facts merged
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'SA'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE app_transaction_id = 'B'`)).toBe(1);
  });

  it("P2-50: a partial submission from another Apple Account doesn't unlink or switch accounts", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("SA");
    c.services.apple.setActive("SB");
    await evidence(c, d, "A", ["SA"]);
    const r = await evidence(c, d, "B", ["SB"], { complete: false });
    expect(r.status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'SA'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'SB'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE app_transaction_id = 'A'`)).toBe(1);
  });

  it("a complete submission from another Apple Account unlinks the previous account's subscriptions", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("SA");
    c.services.apple.setActive("SB");
    await evidence(c, d, "A", ["SA"]);
    await evidence(c, d, "B", ["SB"]);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'SA'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE app_transaction_id = 'B'`)).toBe(1);
  });

  it("P2-58: a request whose JWS count exceeds the verification budget is refused before verifying", async () => {
    const c = new Client();
    const d = await c.register();
    await setFlag("verifications_hourly", "2");
    const r = await evidence(c, d, "A", ["S1", "S2"]);
    expect(r.status).toBe(503); // server capacity, not the client's fault
    expect(r.body.retryAfter).toBeGreaterThan(0);
    expect(c.services.storekit.verifications).toBe(0);
  });

  it("rejects invalid evidence as 400 and an OCSP outage as 503", async () => {
    const c = new Client();
    const d = await c.register();
    const bad = await c.call("POST", "/v1/entitlements/evidence", { device: d, body: { evidenceRevision: 1, complete: true, appTransactionJWS: "invalid", transactionJWS: [] } });
    expect(bad.body.error).toBe("evidence_invalid");
    const down = await c.call("POST", "/v1/entitlements/evidence", { device: d, body: { evidenceRevision: 2, complete: true, appTransactionJWS: "unavailable", transactionJWS: [] } });
    expect(down.status).toBe(503);
  });
});

describe("link admission", () => {
  it("P2-18, P2-42: at 10 effective links with 3 displacements this week a new device stays displaced and flagged; suspended devices don't count", async () => {
    const c = new Client();
    c.services.apple.setActive("S1");
    const devices = [];
    for (let i = 0; i < 10; i++) {
      const d = await seedInstallation({ atid: "A" });
      devices.push(d);
      await seedLink("subscription", "S1", d.installationId, "effective", "A");
    }
    for (let i = 0; i < 3; i++) {
      await db().prepare(`INSERT INTO link_displacements (id, entitlement_kind, entitlement_id, at) VALUES (?, 'subscription', 'S1', ?)`)
        .bind(crypto.randomUUID(), Date.now()).run();
    }
    const newcomer = await c.register();
    await evidence(c, newcomer, "A", ["S1"]);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ? AND state = 'displaced' AND flagged = 1`, newcomer.installationId)).toBe(1);
    // D25-2: suspend one effective device (its link becomes displaced); the
    // next evidence from the newcomer finds a free slot.
    await db().batch([
      db().prepare(`UPDATE installations SET status = 'suspended' WHERE id = ?`).bind(devices[0]!.installationId),
      db().prepare(`UPDATE entitlement_links SET state = 'displaced' WHERE installation_id = ?`).bind(devices[0]!.installationId),
    ]);
    await evidence(c, newcomer, "A", ["S1"]);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ? AND state = 'effective'`, newcomer.installationId)).toBe(1);
  });

  it("P2-17: a lapsed subscription renewed keeps its links and Plus returns without admission", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    expect((await evidence(c, d, "A", ["S1"])).body.effectivePlan).toBe("plus");
    // Lapses (expired, status 2).
    c.services.apple.setActive("S1", { expiresDate: Date.now() - 10 * DAY, signedDate: Date.now() + 500 }, 2, { signedDate: Date.now() + 500 });
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    expect((await evidence(c, d, "A", ["S1"])).body.effectivePlan).toBe("free");
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE entitlement_id = 'S1' AND state = 'effective'`)).toBe(1);
    c.services.apple.setActive("S1", { transactionId: "S1-2", expiresDate: Date.now() + 30 * DAY, signedDate: Date.now() + 1000 }, 1, { signedDate: Date.now() + 1000 });
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    expect((await evidence(c, d, "A", ["S1"])).body.effectivePlan).toBe("plus");
  });
});

describe("notifications", () => {
  const notification = (uuid: string, status: number, revoked: boolean) => fakeJws({
    notificationUUID: uuid, notificationType: revoked ? "REFUND" : "DID_RENEW", subtype: null, signedDate: Date.now(),
    environment: "Xcode", status, signedRenewalInfo: null,
    signedTransactionInfo: fakeJws(tx({ originalTransactionId: "S1", revocationDate: revoked ? Date.now() - 100 : null })),
  });

  it("P2-15: a duplicate racing its own copy applies once", async () => {
    const c = new Client();
    const uuid = crypto.randomUUID();
    const payload = notification(uuid, 5, true);
    const results = await Promise.all([
      c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: payload } }),
      c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: payload } }),
    ]);
    for (const r of results) expect([200, 500]).toContain(r.status);
    expect(await count(`SELECT COUNT(*) FROM appstore_notifications WHERE notification_uuid = ?`, uuid)).toBe(1);
    // A revocation ends access: journaled as apple_fact (F9), once.
    const j = await journal().prepare(`SELECT COUNT(*) AS n FROM journal WHERE action = 'apple_fact' AND outcome = 'committed'`).first<{ n: number }>();
    expect(j?.n).toBe(1);
  });

  it("refuses a bad signature with 400 and an unknown path with 404", async () => {
    const c = new Client();
    expect((await c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: "invalid" } })).status).toBe(400);
    expect((await c.call("POST", "/v1/appstore/notifications/wrong-secret-xxxxxxxx", { body: {} })).status).toBe(404);
  });

  it("P2-51: a lookup in flight while a refund arrives doesn't overwrite the refund", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d, "A", ["S1"]);
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      await c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: notification(crypto.randomUUID(), 5, true) } });
    };
    await evidence(c, d, "A", ["S1"]);
    const s = await db().prepare(`SELECT status FROM sub_status WHERE original_transaction_id = 'S1'`).first<{ status: number }>();
    expect(s?.status).toBe(5);
    expect((await c.call("GET", "/v1/installations/current", { device: d })).body.effectivePlan).toBe("free");
  });
});

describe("plan rules (pure)", () => {
  const now = Date.UTC(2026, 5, 1);
  const base: SubscriptionFacts = {
    originalTransactionId: "S1", status: 1, confirmedInactiveAt: null,
    lastTx: { expiresDate: now + DAY, revoked: false, isUpgraded: false },
    statusExpiresDate: now + DAY, graceEnd: null, uncertainSince: null, refreshRequired: false,
  };
  const plan = (s: SubscriptionFacts, restore = 0) => effectivePlan({
    links: [{ kind: "subscription", entitlementId: "S1", state: "effective" }],
    subscriptions: new Map([["S1", s]]), approvedClaims: new Set(), now, restoreRefreshUntil: restore,
  });

  it("verified while unexpired", () => expect(plan(base)).toMatchObject({ plan: "plus", reason: "verified" }));

  it("P2-35, P2-36: just past expiry with no newer fact: plus / verifying until expiry + 72 h", () => {
    const expired = { ...base, lastTx: { ...base.lastTx!, expiresDate: now - 1000 }, statusExpiresDate: now - 1000 };
    expect(plan(expired)).toMatchObject({ plan: "plus", reason: "verifying", validUntil: now - 1000 + GRACE_MS });
    const late = { ...expired, lastTx: { ...expired.lastTx!, expiresDate: now - GRACE_MS - 1 }, statusExpiresDate: now - GRACE_MS - 1 };
    expect(plan(late)).toMatchObject({ plan: "free", reason: "uncertain" });
  });

  it("P2-52: the grace deadline is pinned by uncertain_since", () => {
    const expired = { ...base, lastTx: { ...base.lastTx!, expiresDate: now + 5 * DAY }, statusExpiresDate: now + 1000 - GRACE_MS, uncertainSince: now - GRACE_MS - 1 };
    // Repeated expiry updates without an affirmative status moved the
    // transaction's expiry forward, but the deadline stays pinned (F6, H1).
    expect(subscriptionState(expired, now, 0).state).toBe("uncertain");
    const unpinned = { ...expired, uncertainSince: null };
    expect(subscriptionState(unpinned, now, 0).state).toBe("verifying");
  });

  it("revoked or confirmed inactive is lapsed, even inside a restore window (F9)", () => {
    expect(plan({ ...base, lastTx: { ...base.lastTx!, revoked: true } }, now + DAY)).toMatchObject({ plan: "free", reason: "lapsed" });
    expect(plan({ ...base, status: 2, confirmedInactiveAt: now - 1 }, now + DAY)).toMatchObject({ plan: "free" });
  });

  it("P2-10: an unknown subscription inside the no-downgrade window stays Plus (verifying)", () => {
    const unknownNow = { ...base, status: 2, lastTx: { ...base.lastTx!, expiresDate: now - DAY }, statusExpiresDate: now - DAY, refreshRequired: true };
    expect(plan(unknownNow, now + DAY)).toMatchObject({ plan: "plus", reason: "verifying" });
    expect(plan(unknownNow, 0)).toMatchObject({ plan: "free", reason: "lapsed" });
  });

  it("displaced links that would grant report displaced; none at all is none", () => {
    expect(effectivePlan({
      links: [{ kind: "subscription", entitlementId: "S1", state: "displaced" }],
      subscriptions: new Map([["S1", base]]), approvedClaims: new Set(), now, restoreRefreshUntil: 0,
    })).toMatchObject({ plan: "free", reason: "displaced" });
    expect(effectivePlan({ links: [], subscriptions: new Map(), approvedClaims: new Set(), now, restoreRefreshUntil: 0 }))
      .toMatchObject({ plan: "free", reason: "none" });
  });
});

describe("P2-53: equal order keys, active vs inactive", () => {
  it("inactive wins", async () => {
    const c = new Client();
    const d = await c.register();
    const t = Date.now();
    const n = (status: number, uuid: string) => fakeJws({
      notificationUUID: uuid, notificationType: "X", subtype: null, signedDate: t, environment: "Xcode", status, signedRenewalInfo: null,
      signedTransactionInfo: fakeJws(tx({ originalTransactionId: "S9", signedDate: t })),
    });
    await c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: n(2, crypto.randomUUID()) } });
    await c.call("POST", NOTIFICATION_PATH, { body: { signedPayload: n(1, crypto.randomUUID()) } });
    const s = await db().prepare(`SELECT status FROM sub_status WHERE original_transaction_id = 'S9'`).first<{ status: number }>();
    expect(s?.status).toBe(2);
    expect(d).toBeDefined();
  });
});

describe("complimentary claims", () => {
  const claim = (c: Client, d: Device, atid: string, rev: number) => c.call("POST", "/v1/entitlements/complimentary-claim", {
    device: d, body: { evidenceRevision: rev, claimCode: "ABCD2345", appTransactionJWS: appTx(atid) },
  });

  it("P2-38: approval links installations that already submitted the account; P2-39: a revoked claim can't be resubmitted", async () => {
    const c = new Client();
    const d = await c.register();
    const r = await claim(c, d, "A", 1);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.claimStatus).toBe("pending");
    const id = (await db().prepare(`SELECT id FROM complimentary_claims`).first<{ id: string }>())!.id;
    const { runSqlFile } = await import("./sqlfiles");
    const { runOwnerRequests } = await import("../src/security/owner-requests");
    await runSqlFile(journal(), "owner-request.sql", { request_id: crypto.randomUUID(), op_id: crypto.randomUUID(), action: "complimentary_approved", subject: `claim:${id}`, args_json: "{}" });
    expect(await runOwnerRequests(c.env)).toEqual({ done: 1 });
    await projectInstallation(c.env, d.installationId);
    expect((await c.call("GET", "/v1/installations/current", { device: d })).body).toMatchObject({ effectivePlan: "plus", planReason: "complimentary" });
    await runSqlFile(journal(), "owner-request.sql", { request_id: crypto.randomUUID(), op_id: crypto.randomUUID(), action: "complimentary_revoked", subject: `claim:${id}`, args_json: "{}" });
    expect(await runOwnerRequests(c.env)).toEqual({ done: 1 });
    expect((await claim(c, d, "A", 2)).body.error).toBe("claim_revoked");
    await projectInstallation(c.env, d.installationId);
    expect((await c.call("GET", "/v1/installations/current", { device: d })).body.effectivePlan).toBe("free");
  });

  it("an approved claim survives deletion and links the new registration from evidence alone", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await claim(c, d, "A", 1)).body.claimStatus).toBe("pending");
    const id = (await db().prepare(`SELECT id FROM complimentary_claims`).first<{ id: string }>())!.id;
    const { runSqlFile } = await import("./sqlfiles");
    const { runOwnerRequests } = await import("../src/security/owner-requests");
    await runSqlFile(journal(), "owner-request.sql", { request_id: crypto.randomUUID(), op_id: crypto.randomUUID(), action: "complimentary_approved", subject: `claim:${id}`, args_json: "{}" });
    expect(await runOwnerRequests(c.env)).toEqual({ done: 1 });
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);

    const again = await c.register();
    expect(again.installationId).not.toBe(d.installationId);
    const r = await c.call("POST", "/v1/entitlements/evidence", {
      device: again, body: { evidenceRevision: 3, complete: true, appTransactionJWS: appTx("A"), transactionJWS: [] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await projectInstallation(c.env, again.installationId);
    expect((await c.call("GET", "/v1/installations/current", { device: again })).body)
      .toMatchObject({ effectivePlan: "plus", planReason: "complimentary" });
  });
});

describe("P2-14: App Store Server API JWT", () => {
  it("signs ES256 with Apple's documented header and claims", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;
    const iat = Math.floor(Date.now() / 1000);
    const jwt = await signAppleJwt({ issuerId: "issuer-uuid", keyId: "KEY123", bundleId: "com.TrialByFyre.NextSeason", issuedAt: iat }, pem);
    const [h, p, s] = jwt.split(".");
    const dec = (x: string) => JSON.parse(atob(x.replace(/-/g, "+").replace(/_/g, "/")));
    expect(dec(h!)).toEqual({ alg: "ES256", kid: "KEY123", typ: "JWT" });
    expect(dec(p!)).toMatchObject({ iss: "issuer-uuid", aud: "appstoreconnect-v1", bid: "com.TrialByFyre.NextSeason", iat });
    expect(dec(p!).exp - iat).toBeLessThanOrEqual(3600);
    const sig = Uint8Array.from(atob(s!.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
    expect(sig.length).toBe(64); // raw r‖s, as JWS requires
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, sig, new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
    expect(PLUS_MONTHLY).toContain("plus");
  });
});
