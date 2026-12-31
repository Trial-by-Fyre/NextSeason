// Regression tests for ChatGPT's focused follow-up review of Phase 2 (#25):
// H3 (accepted vs rejected lookup statuses across recovery), Q2 (renewal-info
// binding; existing links that turn out to belong to another account) and
// H1 (billing grace pinned with the accepted status).

import { describe, expect, it } from "vitest";
import { resolvePending } from "../src/journal";
import { runReplayJob } from "../src/security/replay";
import { appTx, apiEnv, Client, DAY, fakeJws, NOTIFICATION_PATH, renewal, tx, type Device } from "./api";
import { count, db, journal, restoreSnapshot, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedInstallation, seedLink } from "./world";

useFreshDatabases();

const H = 3_600_000;
const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
let revision = 0;

const evidence = (c: Client, d: Device, atid: string, txs: object[]) =>
  c.call("POST", "/v1/entitlements/evidence", {
    device: d,
    body: { evidenceRevision: ++revision, complete: true, appTransactionJWS: appTx(atid), transactionJWS: txs.map((t) => fakeJws(t)) },
  });

const current = async (c: Client, d: Device) => (await c.call("GET", "/v1/installations/current", { device: d })).body;

const notify = (c: Client, type: string, status: number, t: object, options: { signedDate?: number; renewal?: object } = {}) =>
  c.call("POST", NOTIFICATION_PATH, {
    body: {
      signedPayload: fakeJws({
        notificationUUID: uuid(), notificationType: type, subtype: null, signedDate: options.signedDate ?? Date.now(),
        environment: "Xcode", status, signedRenewalInfo: options.renewal ? fakeJws(options.renewal) : null,
        signedTransactionInfo: fakeJws(t),
      }),
    },
  });

/** Look Apple up again now, through an evidence request. */
async function lookupNow(c: Client, d: Device, atid = "A") {
  await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
  return evidence(c, d, atid, [tx({ originalTransactionId: "S1", appTransactionId: atid })]);
}

async function restoreTo(
  snap: Awaited<ReturnType<typeof takeSnapshot>>,
  hooks: { inStep1?: () => Promise<void>; beforeReplay?: () => Promise<void> } = {},
) {
  const id = uuid();
  await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: id });
  await runSqlFile(db(), "step1-main.sql", { fence: hex() });
  await runSqlFile(journal(), "step1b-journal.sql", { restore_id: id });
  await hooks.inStep1?.();
  await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000`).run();
  await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: id });
  expect(await journal().prepare(`SELECT runbook_step FROM flags`).first("runbook_step")).toBe(2);
  await restoreSnapshot(db(), snap);
  await runSqlFile(journal(), "step3-journal.sql", { restore_id: id });
  await hooks.beforeReplay?.();
  await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: id });
  expect(await runReplayJob(apiEnv())).toBe("done");
  await runSqlFile(journal(), "step4-journal.sql", { restore_id: id });
  const [s5] = await runSqlFile(journal(), "step5-journal.sql", { restore_id: id });
  await runSqlFile(db(), "step5-main.sql", { fence: hex(), epoch: Number(s5!.event_epoch) });
  await journal().prepare(`UPDATE flags SET runbook_step = 6 WHERE id = 1`).run();
  await runSqlFile(journal(), "step7-journal.sql", { restore_id: id });
}

/** A verified subscriber; Apple is then unreachable for the rest of the test
 *  whenever `offline` is called, so nothing depends on a fresh lookup. */
async function subscriber() {
  const c = new Client();
  const d = await c.register();
  c.services.apple.setActive("S1");
  await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
  expect((await current(c, d)).planReason).toBe("verified");
  return { c, d };
}

const lastLookupRow = () => journal().prepare(
  `SELECT seq, outcome, detail_json FROM journal WHERE action = 'apple_fact' ORDER BY seq DESC LIMIT 1`,
).first<{ seq: number; outcome: string; detail_json: string | null }>();

describe("H3: recovery keeps accepted lookup statuses and drops rejected ones", () => {
  it("an accepted inactive lookup survives a restore to before it, with Apple unreachable", async () => {
    const { c, d } = await subscriber();
    const snap = await takeSnapshot(db());
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 2, { signedDate: Date.now() + 1000 });
    await lookupNow(c, d);
    expect((await current(c, d)).effectivePlan).toBe("free");
    expect((await lastLookupRow())?.detail_json).toBe(`{"a0":1}`);

    c.services.apple.failure = "unavailable";
    await restoreTo(snap);
    const s = await db().prepare(`SELECT status, confirmed_inactive_at FROM sub_status`).first<{ status: number; confirmed_inactive_at: number | null }>();
    expect(s?.status).toBe(2);
    expect(s?.confirmed_inactive_at).not.toBeNull();
    expect((await current(c, d)).effectivePlan).toBe("free");
  });

  it("an accepted renewal after an inactive status survives a restore to the inactive state", async () => {
    const { c, d } = await subscriber();
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 2, { signedDate: Date.now() + 1000 });
    await lookupNow(c, d);
    expect((await current(c, d)).effectivePlan).toBe("free");
    const snap = await takeSnapshot(db());
    c.services.apple.setActive("S1", { transactionId: "S1-2", purchaseDate: Date.now(), expiresDate: Date.now() + 30 * DAY }, 1, { signedDate: Date.now() + 2000 });
    await lookupNow(c, d);
    expect((await current(c, d)).planReason).toBe("verified");

    c.services.apple.failure = "unavailable";
    await restoreTo(snap);
    expect((await current(c, d)).planReason).toBe("verified");
  });

  it("the existing case: a rejected affirmative lookup stays rejected (detail a0 = 0)", async () => {
    const { c, d } = await subscriber();
    const snap = await takeSnapshot(db());
    const notified = Date.now();
    c.services.apple.setActive("S1", {}, 1, { signedDate: notified + 60_000 });
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: notified - 1000 }), { signedDate: notified });
    };
    await lookupNow(c, d);
    expect((await lastLookupRow())?.detail_json).toBe(`{"a0":0}`);
    await restoreTo(snap);
    expect((await current(c, d)).effectivePlan).toBe("free");
  });

  it("interrupted between the main commit and journal finalization: step 1's resolver copies the outcome", async () => {
    const { c, d } = await subscriber();
    const snap = await takeSnapshot(db());
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 2, { signedDate: Date.now() + 1000 });
    await lookupNow(c, d);
    // As if the writer died after the main batch: the row is still pending.
    const row = (await lastLookupRow())!;
    await journal().prepare(
      `UPDATE journal SET outcome = 'pending', detail_json = NULL, resolved_at = NULL, last_applied_at = NULL, deadline = 0 WHERE seq = ?`,
    ).bind(row.seq).run();

    c.services.apple.failure = "unavailable";
    await restoreTo(snap, {
      inStep1: async () => {
        expect((await resolvePending(journal(), db(), { runbookWindow: true })).committed).toBe(1);
      },
    });
    expect((await journal().prepare(`SELECT detail_json FROM journal WHERE seq = ?`).bind(row.seq).first("detail_json"))).toBe(`{"a0":1}`);
    expect((await current(c, d)).effectivePlan).toBe("free");
  });

  it("outcome unknown (uncertain row): fails closed, an inactive status applies and an affirmative one doesn't", async () => {
    // Inactive, unknown outcome: applied.
    const a = await subscriber();
    let snap = await takeSnapshot(db());
    a.c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 2, { signedDate: Date.now() + 1000 });
    await lookupNow(a.c, a.d);
    let row = (await lastLookupRow())!;
    const forget = (seq: number) => async () => {
      await journal().prepare(`UPDATE journal SET outcome = 'uncertain', detail_json = NULL WHERE seq = ?`).bind(seq).run();
    };
    await restoreTo(snap, { beforeReplay: forget(row.seq) });
    expect((await current(a.c, a.d)).effectivePlan).toBe("free");

    // Affirmative after inactive, unknown outcome: not applied; a refresh is due.
    snap = await takeSnapshot(db());
    a.c.services.apple.setActive("S1", { transactionId: "S1-2", purchaseDate: Date.now(), expiresDate: Date.now() + 30 * DAY }, 1, { signedDate: Date.now() + 3000 });
    await lookupNow(a.c, a.d);
    expect((await current(a.c, a.d)).planReason).toBe("verified");
    row = (await lastLookupRow())!;
    await restoreTo(snap, { beforeReplay: forget(row.seq) });
    expect((await current(a.c, a.d)).effectivePlan).toBe("free");
    expect(await count(`SELECT COUNT(*) FROM apple_lookups WHERE refresh_required = 1`)).toBe(1);
  });
});

describe("H1: billing grace is pinned with the accepted status", () => {
  it("a renewal fact from a rejected lookup can't extend the grace end", async () => {
    const c = new Client();
    const d = await c.register();
    const g1 = Date.now() + H;
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 4, { gracePeriodExpiresDate: g1 });
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    let body = await current(c, d);
    expect(body.planReason).toBe("verified");

    // A lookup in flight says grace until +10 days, but a notification lands
    // meanwhile, so the lookup's status is rejected. Its renewal fact still
    // merges (it's signed later).
    const signed = Date.now();
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 4, { gracePeriodExpiresDate: Date.now() + 10 * DAY, signedDate: signed + 60_000 });
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      await notify(c, "DID_FAIL_TO_RENEW", 4, tx({ originalTransactionId: "S1", expiresDate: Date.now() - H }), {
        signedDate: signed, renewal: renewal({ originalTransactionId: "S1", gracePeriodExpiresDate: g1, signedDate: signed }),
      });
    };
    await lookupNow(c, d);
    expect(await db().prepare(`SELECT grace_period_expires_date FROM sub_renewal`).first("grace_period_expires_date")).toBeGreaterThan(g1);
    body = await current(c, d);
    expect(body.effectivePlan).toBe("plus");
    expect(Date.parse(body.readiness.validUntil)).toBeLessThanOrEqual(g1);
  });
});

describe("Q2: account binding, follow-up", () => {
  it("Apple's signed renewal info binds the subscription too", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1", {}, 1, { appTransactionId: "A" });
    const r = await evidence(c, d, "B", [tx({ originalTransactionId: "S1", appTransactionId: null })]);
    expect(r.status).toBe(400);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links`)).toBe(0);
  });

  it("a link admitted under compatibility stops granting and frees its slot once Apple binds another account", async () => {
    const c = new Client();
    for (let k = 0; k < 9; k++) {
      const other = await seedInstallation({ atid: "A" });
      await seedLink("subscription", "S1", other.installationId, "effective", "A");
    }
    const d = await c.register();
    c.services.apple.setActive("S1");
    expect((await evidence(c, d, "B", [tx({ originalTransactionId: "S1", appTransactionId: null })])).body.effectivePlan).toBe("plus");
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE state = 'effective'`)).toBe(10);

    // Apple binds S1 to account A.
    await notify(c, "DID_RENEW", 1, tx({ originalTransactionId: "S1", appTransactionId: "A", purchaseDate: Date.now() }), { signedDate: Date.now() + 1000 });
    expect((await current(c, d)).effectivePlan).toBe("free");

    // The tenth slot is free again: a device of account A takes it without displacing anyone.
    const e = await c.register();
    await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
    const r = await evidence(c, e, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    expect(r.body.effectivePlan).toBe("plus");
    expect(await count(`SELECT COUNT(*) FROM link_displacements`)).toBe(0);
  });
});

describe("Final points: H3 marker and Q2 binding through recovery", () => {
  it("H3: a lookup that the ordering rejects is recorded as not accepted", async () => {
    const { c, d } = await subscriber();
    c.services.apple.setActive("S1", { expiresDate: Date.now() - H }, 2, { signedDate: Date.now() + 1000 });
    await lookupNow(c, d);
    expect((await lastLookupRow())?.detail_json).toBe(`{"a0":1}`);
    // R5 orders a lookup by its start time, so a repeated lookup normally has a
    // newer key. Here a notification signed later than this lookup's start
    // holds the row; the lookup's same status isn't applied, and that's recorded.
    const ahead = Date.now() + H;
    expect((await notify(c, "EXPIRED", 2, tx({ originalTransactionId: "S1", expiresDate: Date.now() - H }), { signedDate: ahead })).status).toBe(200);
    await lookupNow(c, d);
    expect((await lastLookupRow())?.detail_json).toBe(`{"a0":0}`);
  });

  it("Q2: a restore that lost the binding doesn't give a conflicting link Plus back while Apple is down", async () => {
    const c = new Client();
    const d = await c.register();
    c.services.apple.setActive("S1");
    expect((await evidence(c, d, "B", [tx({ originalTransactionId: "S1", appTransactionId: null })])).body.effectivePlan).toBe("plus");
    const snap = await takeSnapshot(db());
    // With Apple down, another device submits the subscription's transaction,
    // which Apple signed with account A: a plain transaction fact (no status),
    // which is journaled only because it establishes the binding.
    c.services.apple.failure = "unavailable";
    const e = await c.register();
    await evidence(c, e, "A", [tx({ originalTransactionId: "S1", appTransactionId: "A" })]);
    expect((await current(c, d)).effectivePlan).toBe("free");

    await restoreTo(snap);
    expect(await count(`SELECT COUNT(*) FROM sub_transactions WHERE app_transaction_id = 'A'`)).toBe(1);
    expect((await current(c, d)).effectivePlan).toBe("free");
  });

  it("Q2: an older signed renewal's binding is kept when a newer renewal without one is stored", async () => {
    const c = new Client();
    const d = await c.register();
    const now = Date.now();
    c.services.apple.setActive("S1", {}, 1, { signedDate: now + 10_000 }); // newer renewal, no binding
    await evidence(c, d, "A", [tx({ originalTransactionId: "S1", appTransactionId: null })]);
    await notify(c, "DID_CHANGE_RENEWAL_PREF", 1, tx({ originalTransactionId: "S1", appTransactionId: null }), {
      signedDate: now, renewal: renewal({ originalTransactionId: "S1", appTransactionId: "A", signedDate: now }),
    });
    expect(await db().prepare(`SELECT app_transaction_id FROM sub_renewal`).first("app_transaction_id")).toBe("A");
    const e = await c.register();
    expect((await evidence(c, e, "B", [tx({ originalTransactionId: "S1", appTransactionId: null })])).status).toBe(400);
  });
});
