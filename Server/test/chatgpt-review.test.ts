// Regression tests for ChatGPT's Phase 2 implementation review (#25):
// H1 (grace bypass), H2 (account races), H3 (replay of rejected lookup
// statuses, P2-51 under restore), M1 (refund of an earlier period, P2-37),
// Q1 (readiness deadline) and Q2 (account binding from Apple's data).

import { describe, expect, it } from "vitest";
import { readinessValidUntil } from "../src/current";
import { effectivePlan, GRACE_MS, type SubscriptionFacts } from "../src/entitlements/plan";
import { projectInstallation } from "../src/projection";
import { runReplayJob } from "../src/security/replay";
import { appTx, apiEnv, Client, DAY, fakeJws, NOTIFICATION_PATH, tx, type Device } from "./api";
import { count, db, journal, restoreSnapshot, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedClaim, seedInstallation, seedLink } from "./world";

useFreshDatabases();

const H = 3_600_000;
const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
let revision = 0;

const evidence = (c: Client, d: Device, atid: string, txs: object[], complete = true, rev = ++revision) =>
  c.call("POST", "/v1/entitlements/evidence", {
    device: d,
    body: { evidenceRevision: rev, complete, appTransactionJWS: appTx(atid), transactionJWS: txs.map((t) => fakeJws(t)) },
  });

const current = async (c: Client, d: Device) => (await c.call("GET", "/v1/installations/current", { device: d })).body;

const notify = (c: Client, type: string, status: number, t: object, signedDate = Date.now()) =>
  c.call("POST", NOTIFICATION_PATH, {
    body: {
      signedPayload: fakeJws({
        notificationUUID: uuid(), notificationType: type, subtype: null, signedDate, environment: "Xcode", status,
        signedRenewalInfo: null, signedTransactionInfo: fakeJws(t),
      }),
    },
  });

async function restoreTo(snap: Awaited<ReturnType<typeof takeSnapshot>>) {
  const id = uuid();
  await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: id });
  await runSqlFile(db(), "step1-main.sql", { fence: hex() });
  await runSqlFile(journal(), "step1b-journal.sql", { restore_id: id });
  await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000`).run();
  await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: id });
  await restoreSnapshot(db(), snap);
  await runSqlFile(journal(), "step3-journal.sql", { restore_id: id });
  await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: id });
  expect(await runReplayJob(apiEnv())).toBe("done");
  await runSqlFile(journal(), "step4-journal.sql", { restore_id: id });
  const [s5] = await runSqlFile(journal(), "step5-journal.sql", { restore_id: id });
  await runSqlFile(db(), "step5-main.sql", { fence: hex(), epoch: Number(s5!.event_epoch) });
  await journal().prepare(`UPDATE flags SET runbook_step = 6 WHERE id = 1`).run();
  await runSqlFile(journal(), "step7-journal.sql", { restore_id: id });
}

describe("H1: an unconfirmed expiry never restores verified Plus or extends grace", () => {
  const now = Date.UTC(2026, 5, 1);
  const facts: SubscriptionFacts = {
    originalTransactionId: "S1", status: 1, confirmedInactiveAt: null,
    // The transaction row says a month from now (a client JWS moved it)...
    lastTx: { expiresDate: now + 30 * DAY, revoked: false, isUpgraded: false },
    // ...but the accepted status confirmed an expiry an hour ago.
    statusExpiresDate: now - H, graceEnd: null, uncertainSince: null, refreshRequired: false,
  };
  const plan = (s: SubscriptionFacts) => effectivePlan({
    links: [{ kind: "subscription", entitlementId: "S1", state: "effective" }],
    subscriptions: new Map([["S1", s]]), approvedClaims: new Set(), now, restoreRefreshUntil: 0,
  });

  it("pure: a future expiry on the granting transaction alone gives verifying from the confirmed expiry", () => {
    expect(plan(facts)).toMatchObject({ plan: "plus", reason: "verifying", validUntil: now - H + GRACE_MS });
    // Once the grace has run out, the transaction's own expiry doesn't help.
    const late = { ...facts, statusExpiresDate: now - GRACE_MS - 1 };
    expect(plan(late)).toMatchObject({ plan: "free", reason: "uncertain" });
  });

  it("through the API: client transactions with later expiries leave the grace deadline where it was", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    expect((await current(c, d)).planReason).toBe("verified");
    // Time passes: the confirmed expiry is now an hour ago.
    const confirmed = Date.now() - H;
    await db().prepare(`UPDATE sub_status SET status_expires_date = ?1`).bind(confirmed).run();
    await db().prepare(`UPDATE sub_transactions SET expires_date = ?1`).bind(confirmed).run();
    c.services.apple.failure = "unavailable";
    // The granting transaction, re-signed with a later expiry, then a newer one.
    for (const t of [
      tx({ originalTransactionId: "S1", appTransactionId: "A", expiresDate: Date.now() + 30 * DAY, signedDate: Date.now() + 1000 }),
      tx({ originalTransactionId: "S1", transactionId: "S1-2", appTransactionId: "A", expiresDate: Date.now() + 60 * DAY, purchaseDate: Date.now() }),
    ]) {
      await evidence(c, d, "A", [t]);
      const body = await current(c, d);
      expect(body.effectivePlan).toBe("plus");
      expect(body.planReason).toBe("verifying");
      expect(Date.parse(body.readiness.validUntil)).toBeLessThanOrEqual(confirmed + GRACE_MS);
    }
    // An affirmative Apple status is still what restores verified.
    c.services.apple.failure = null;
    c.services.apple.setActive("S1", { transactionId: "S1-2", expiresDate: Date.now() + 60 * DAY, purchaseDate: Date.now() }, 1, { signedDate: Date.now() + 2000 });
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    await evidence(c, d, "A", []);
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", transactionId: "S1-2", appTransactionId: "A" })]);
    expect((await current(c, d)).planReason).toBe("verified");
  });

  it("an unconfirmed expiry can't take a slot or displace another device", async () => {
    const c = new Client();
    for (let k = 0; k < 10; k++) {
      const other = await seedInstallation({ atid: "A" });
      await seedLink("subscription", "S1", other.installationId, "effective", "A");
    }
    const d = await c.register();
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H });
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A", expiresDate: Date.now() - H })]);
    c.services.apple.failure = "unavailable";
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A", expiresDate: Date.now() + 30 * DAY, signedDate: Date.now() + 1000 })]);
    expect(await count(`SELECT COUNT(*) FROM link_displacements`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ?`, d.installationId)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE state = 'effective'`)).toBe(10);
  });
});

describe("H2: the Apple Account is checked inside the link batch", () => {
  it("a partial submission doesn't link when the account changed after authentication", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]); // records account A
    await db().prepare(`DELETE FROM entitlement_links`).run();
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    // A concurrent complete submission (lower revision) switches the account
    // to B while this partial one for A is between auth and commit.
    c.services.apple.during = async () => {
      await db().prepare(`UPDATE installations SET app_transaction_id = 'B' WHERE id = ?`).bind(d.installationId).run();
    };
    const r = await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })], false, 1000);
    expect(r.status).toBe(200);
    expect(r.body.effectivePlan).toBe("free");
    expect(await count(`SELECT COUNT(*) FROM entitlement_links`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM pending_links`)).toBe(0);
  });

  it("a complimentary claim doesn't link when another account was recorded meanwhile", async () => {
    const c = new Client();
    const d = await c.register();
    await seedClaim({ atid: "A", status: "approved" });
    c.services.storekit.during = async () => {
      await db().prepare(`UPDATE installations SET app_transaction_id = 'B' WHERE id = ?`).bind(d.installationId).run();
    };
    const r = await c.call("POST", "/v1/entitlements/complimentary-claim", {
      device: d, body: { evidenceRevision: 1, claimCode: "ABCD1234", appTransactionJWS: appTx("A") },
    });
    expect(r.status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links`)).toBe(0);
    c.services.storekit.during = undefined;
    // Without the race, the same claim links.
    const e = await c.register();
    const ok = await c.call("POST", "/v1/entitlements/complimentary-claim", {
      device: e, body: { evidenceRevision: 1, claimCode: "ABCD1234", appTransactionJWS: appTx("A") },
    });
    expect(ok.status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ?`, e.installationId)).toBe(1);
  });
});

describe("H3, P2-51 under restore: a lookup status rejected live never applies on replay", () => {
  it("an in-flight affirmative lookup ordered after an intervening expiry notification stays rejected", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    expect((await current(c, d)).planReason).toBe("verified");
    const snap = await takeSnapshot(db());

    // A lookup goes out; while it's in flight, an EXPIRED notification (status
    // 2) arrives. The lookup's own ordering key is LATER than the notification.
    const notified = Date.now();
    c.services.apple.setActive("S1", {}, 1, { signedDate: notified + 60_000 });
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      expect((await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: notified - 1000 }), notified)).status).toBe(200);
    };
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    const live = await db().prepare(`SELECT status FROM sub_status`).first<{ status: number }>();
    expect(live?.status).toBe(2); // rejected live (F6)
    expect((await current(c, d)).effectivePlan).toBe("free");

    // Restore to before both, and replay the journal.
    await restoreTo(snap);
    const replayed = await db().prepare(`SELECT status FROM sub_status`).first<{ status: number }>();
    expect(replayed?.status).toBe(2);
    expect(await count(`SELECT COUNT(*) FROM apple_lookups WHERE refresh_required = 1`)).toBe(1);
    expect((await current(c, d)).effectivePlan).toBe("free");
  });
});

describe("M1, P2-37 (strengthened): refunding an earlier period keeps current access", () => {
  it("a REFUND for a past renewal doesn't replace the granting transaction and asks for a refresh", async () => {
    const c = new Client();
    const d = await c.register();
    const current2 = { originalTransactionId: "S1", transactionId: "S1-2", purchaseDate: Date.now() - 10 * DAY, expiresDate: Date.now() + 20 * DAY };
    c.services.apple.setActive("S1", current2);
    await evidence(c, d, "A", [tx({ ...current2, appTransactionId: "A" })]);
    expect((await current(c, d)).planReason).toBe("verified");
    await db().prepare(`UPDATE apple_lookups SET refresh_required = 0`).run();

    const past = tx({ originalTransactionId: "S1", transactionId: "S1-1", purchaseDate: Date.now() - 40 * DAY, expiresDate: Date.now() - 10 * DAY, revocationDate: Date.now() - 100 });
    expect((await notify(c, "REFUND", 1, past, Date.now() + 1000)).status).toBe(200);
    const s = await db().prepare(`SELECT last_transaction_id, confirmed_inactive_at FROM sub_status`).first<{ last_transaction_id: string; confirmed_inactive_at: number | null }>();
    expect(s).toEqual({ last_transaction_id: "S1-2", confirmed_inactive_at: null });
    expect((await current(c, d)).planReason).toBe("verified");
    expect(await count(`SELECT COUNT(*) FROM apple_lookups WHERE refresh_required = 1`)).toBe(1);

    // A refund of the granting transaction itself still ends access.
    expect((await notify(c, "REFUND", 1, tx({ ...current2, revocationDate: Date.now() - 50 }), Date.now() + 2000)).status).toBe(200);
    expect((await current(c, d)).effectivePlan).toBe("free");
  });
});

describe("Refund reversal (Sandbox can't produce one): REFUND_REVERSED restores access", () => {
  it("a reversal signed after the refund brings Plus back; an older one doesn't", async () => {
    const c = new Client();
    const d = await c.register();
    const sub = { originalTransactionId: "S1", transactionId: "S1-1", purchaseDate: Date.now() - DAY, expiresDate: Date.now() + 20 * DAY };
    c.services.apple.setActive("S1", sub);
    await evidence(c, d, "A", [tx({ ...sub, appTransactionId: "A" })]);
    expect((await current(c, d)).planReason).toBe("verified");

    const refunded = Date.now() + 1000;
    expect((await notify(c, "REFUND", 1, tx({ ...sub, revocationDate: Date.now() - 50 }), refunded)).status).toBe(200);
    expect((await current(c, d)).effectivePlan).toBe("free");

    // A reversal signed BEFORE the refund (out of order) is not enough.
    expect((await notify(c, "REFUND_REVERSED", 1, tx(sub), refunded - 500)).status).toBe(200);
    expect((await current(c, d)).effectivePlan).toBe("free");

    expect((await notify(c, "REFUND_REVERSED", 1, tx(sub), refunded + 1000)).status).toBe(200);
    expect((await current(c, d)).planReason).toBe("verified");
  });
});

describe("Q1: readiness promises no longer than what is known", () => {
  it("is the earliest of 72 hours, the plan's validity and the provisional expiry", () => {
    const now = 1_000_000;
    expect(readinessValidUntil(now, null, null)).toBe(now + 72 * H);
    expect(readinessValidUntil(now, now + 5 * H, null)).toBe(now + 5 * H);
    expect(readinessValidUntil(now, now + 100 * H, now + 2 * H)).toBe(now + 2 * H);
    expect(readinessValidUntil(now, now - 1, null)).toBe(now);
  });

  it("GET current uses the subscription's expiry", async () => {
    const c = new Client();
    const d = await c.register();
    const expires = Date.now() + 5 * H;
    c.services.apple.setActive("S1", { expiresDate: expires });
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A", expiresDate: expires })]);
    expect(Date.parse((await current(c, d)).readiness.validUntil)).toBe(expires);
  });
});

describe("Q2: account binding from Apple's own data when the device's is missing", () => {
  const noBinding = (atid: string | null) => tx({ originalTransactionId: "S1", appTransactionId: atid });

  it("rejects evidence when Apple's lookup binds the subscription to another account", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1", { appTransactionId: "A" });
    const r = await evidence(c, d, "B", [noBinding(null)]);
    expect(r.status).toBe(400);
    expect(r.body.error ?? r.body.code).toBe("evidence_invalid");
    expect(await count(`SELECT COUNT(*) FROM entitlement_links`)).toBe(0);
    // The association is persisted: later, with Apple unreachable, still refused.
    c.services.apple.failure = "unavailable";
    expect((await evidence(c, d, "B", [noBinding(null)])).status).toBe(400);
    // The bound account itself links.
    c.services.apple.failure = null;
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    const e = await c.register();
    expect((await evidence(c, e, "A", [noBinding(null)])).body.effectivePlan).toBe("plus");
  });

  it("with no binding anywhere, keeps the compatibility policy", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    expect((await evidence(c, d, "B", [noBinding(null)])).body.effectivePlan).toBe("plus");
  });

  it("a link admitted later (pending link) is refused once Apple binds another account", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.failure = "unavailable";
    expect((await evidence(c, d, "B", [noBinding(null)])).status).toBe(202);
    expect(await count(`SELECT COUNT(*) FROM pending_links`)).toBe(1);
    // A notification binds S1 to account A.
    await notify(c, "DID_RENEW", 1, tx({ originalTransactionId: "S1", appTransactionId: "A" }));
    await projectInstallation(c.env, d.installationId);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links`)).toBe(0);
  });
});
