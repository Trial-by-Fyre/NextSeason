// Regression tests for the final #25 reviews (Dec 30): H1 (a lookup's order
// key must not reinstate a refunded transaction), M1 (an unseen, conflicting
// notification that loses to a lookup asks for a refresh), M3 (the H3 marker,
// also for an affirmative status's side effects) and the reporting findings.

import { describe, expect, it, vi } from "vitest";
import { openContext } from "../src/db/guarded";
import type { StatusFact } from "../src/entitlements/facts";
import { mergeFactsBatch } from "../src/entitlements/merge";
import { ingestNotification, runHistoryRecovery } from "../src/entitlements/notifications";
import { runStatusJob } from "../src/entitlements/status-job";
import { getFlags } from "../src/config";
import { readJournalFlagsUncached } from "../src/journal";
import { runReplayJob } from "../src/security/replay";
import { apiEnv, appTx, Client, DAY, fakeJws, NOTIFICATION_PATH, tx, type Device } from "./api";
import { count, db, journal, restoreSnapshot, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";

useFreshDatabases();

const H = 3_600_000;
const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
let revision = 0;

const signedNotification = (type: string, status: number, t: object, signedDate: number, id = uuid()) => fakeJws({
  notificationUUID: id, notificationType: type, subtype: null, signedDate, environment: "Xcode", status,
  signedRenewalInfo: null, signedTransactionInfo: fakeJws(tx({ originalTransactionId: "S1", appTransactionId: "A", signedDate, ...t })),
});
const deliver = async (c: Client, signedPayload: string) =>
  expect((await c.call("POST", NOTIFICATION_PATH, { body: { signedPayload } })).status).toBe(200);
const current = async (c: Client, d: Device) => {
  const { body } = await c.call("GET", "/v1/installations/current", { device: d });
  return `${body.effectivePlan}/${body.planReason}`;
};
const statusRow = () => db().prepare(`SELECT status, status_source, status_order_key, version FROM sub_status`)
  .first<{ status: number; status_source: string; status_order_key: number; version: number }>();
const refreshDue = async () => (await db().prepare(`SELECT refresh_required FROM apple_lookups`).first<number>("refresh_required")) === 1;

async function lookupNow(c: Client, d: Device, evidenceSignedAt: number) {
  await db().prepare(`UPDATE apple_lookups SET fetched_at = 0`).run();
  return c.call("POST", "/v1/entitlements/evidence", {
    device: d,
    body: { evidenceRevision: ++revision, complete: true, appTransactionJWS: appTx("A"),
      transactionJWS: [fakeJws(tx({ originalTransactionId: "S1", appTransactionId: "A", signedDate: evidenceSignedAt }))] },
  });
}

/** Plus through a lookup whose order key is then moved `ago` into the past,
 *  as if it had run at that time. */
async function subscriber(ago: number) {
  const c = new Client();
  const d = await c.register();
  const at = Date.now() - ago;
  c.services.apple.setActive("S1", { signedDate: at }, 1, { signedDate: at });
  await lookupNow(c, d, at);
  await db().prepare(`UPDATE sub_status SET status_order_key = ?1, status_signed_at = ?1`).bind(at).run();
  expect(await current(c, d)).toBe("plus/verified");
  return { c, d, at };
}

const statusJob = async (c: Client) => {
  const env = apiEnv();
  return runStatusJob(env, c.services, await openContext(db()), await getFlags(env.DB));
};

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

describe("H1: only evidence signed after a refund reinstates the transaction", () => {
  it("refund, stale lookup, real reversal, second refund, stale lookup again; and the same after a restore and replay", async () => {
    const { c, d } = await subscriber(5 * H);
    const snap = await takeSnapshot(db());
    const now = Date.now();
    const refund1 = now - 4 * H, reversal = now - 3 * H, refund2 = now - 2 * H;

    await deliver(c, signedNotification("REFUND", 5, { revocationDate: refund1 }, refund1));
    expect(await current(c, d)).toBe("free/lapsed");

    // Apple answers "active", but everything it signed predates the refund.
    c.services.apple.setActive("S1", { signedDate: refund1 - 1 }, 1, { signedDate: refund1 - 1 });
    await lookupNow(c, d, refund1 - 1);
    expect(await statusRow()).toMatchObject({ status: 1, status_source: "lookup" }); // R5 orders the status...
    expect(await current(c, d)).toBe("free/lapsed"); // ...but the refund stands

    // Signed at the same instant as the refund: the revocation wins.
    c.services.apple.setActive("S1", { signedDate: refund1 }, 1, { signedDate: reversal });
    await lookupNow(c, d, refund1 - 1);
    expect(await current(c, d)).toBe("free/lapsed");
    const refunded = await takeSnapshot(db());

    // A missed REFUND_REVERSED, seen by a lookup signed after the refund.
    c.services.apple.setActive("S1", { signedDate: reversal }, 1, { signedDate: reversal });
    await lookupNow(c, d, refund1 - 1);
    expect(await current(c, d)).toBe("plus/verified");
    const reversed = await takeSnapshot(db());

    // Refunded again, then a stale answer signed between reversal and refund.
    await deliver(c, signedNotification("REFUND", 5, { revocationDate: refund2 }, refund2));
    expect(await current(c, d)).toBe("free/lapsed");
    c.services.apple.setActive("S1", { signedDate: refund2 - 1 }, 1, { signedDate: refund2 - 1 });
    await lookupNow(c, d, refund2 - 1);
    expect(await current(c, d)).toBe("free/lapsed");

    // Replay from each earlier point ends in the same place, without Apple.
    c.services.apple.failure = "unavailable";
    for (const s of [snap, refunded, reversed]) {
      await restoreTo(s);
      expect(await current(c, d)).toBe("free/lapsed");
    }
  });

  it("an accepted reinstating lookup survives a restore to the refunded state", async () => {
    const { c, d } = await subscriber(5 * H);
    const refund = Date.now() - 4 * H;
    await deliver(c, signedNotification("REFUND", 5, { revocationDate: refund }, refund));
    const refunded = await takeSnapshot(db());
    c.services.apple.setActive("S1", { signedDate: refund + H }, 1, { signedDate: refund + H });
    await lookupNow(c, d, refund - 1);
    expect(await current(c, d)).toBe("plus/verified");
    c.services.apple.failure = "unavailable";
    await restoreTo(refunded);
    expect(await current(c, d)).toBe("plus/verified");
  });

  it("REFUND_REVERSED still reinstates by its own signing time", async () => {
    const { c, d } = await subscriber(5 * H);
    const refund = Date.now() - 4 * H;
    await deliver(c, signedNotification("REFUND", 5, { revocationDate: refund }, refund));
    await deliver(c, signedNotification("REFUND_REVERSED", 1, {}, refund + H));
    expect(await current(c, d)).toBe("plus/verified");
  });
});

describe("M1: an unseen notification that conflicts with a lookup asks for a refresh", () => {
  /** A renewal signed before the stored lookup started, delivered after it. */
  const lateRenewal = (at: number, id?: string) => signedNotification(
    "DID_RENEW", 1, { transactionId: "S1-2", purchaseDate: at, expiresDate: Date.now() + 60 * DAY }, at, id);

  it("keeps the lookup's status, refreshes once, and a redelivery doesn't ask again", async () => {
    const { c, at } = await subscriber(H);
    const id = uuid();
    await deliver(c, lateRenewal(at - 1000, id));
    expect(await statusRow()).toMatchObject({ status: 1, status_source: "lookup", status_order_key: at });
    expect(await refreshDue()).toBe(true);

    // Apple still answers as before, so the notification still conflicts.
    const calls = c.services.apple.calls.length;
    expect(await statusJob(c)).toBe(1);
    expect(c.services.apple.calls).toHaveLength(calls + 1);
    expect(await refreshDue()).toBe(false);
    await deliver(c, lateRenewal(at - 1000, id));
    expect(await refreshDue()).toBe(false);
    expect(await statusJob(c)).toBe(0);
    expect(c.services.apple.calls).toHaveLength(calls + 1);
  });

  it("does not refresh when the late notification agrees with the lookup", async () => {
    const { c, at } = await subscriber(H);
    const expiry = await db().prepare(`SELECT status_expires_date FROM sub_status`).first<number>("status_expires_date");
    await deliver(c, signedNotification("DID_CHANGE_RENEWAL_STATUS", 1, { expiresDate: expiry }, at - 1000));
    expect(await refreshDue()).toBe(false);
  });

  it("does not refresh when it lost to a newer notification", async () => {
    const { c, at } = await subscriber(H);
    await deliver(c, signedNotification("DID_RENEW", 1, {}, at + 2000));
    await deliver(c, signedNotification("EXPIRED", 2, { expiresDate: at }, at + 1000));
    expect(await statusRow()).toMatchObject({ status: 1, status_source: "notification" });
    expect(await refreshDue()).toBe(false);
  });

  it.each(["EXPIRED", "REFUND"])("a lookup already in flight can't clear the request (%s)", async (type) => {
    const { c, d, at } = await subscriber(H);
    c.services.apple.during = async () => {
      c.services.apple.during = undefined;
      // The refund is of an earlier period, so it doesn't end access itself.
      await deliver(c, signedNotification(type, 2, { transactionId: "S1-0", purchaseDate: at - 60 * DAY, expiresDate: at - 30 * DAY,
        revocationDate: type === "REFUND" ? at - 1000 : null }, at - 1000));
    };
    await lookupNow(c, d, at);
    expect(await refreshDue()).toBe(true);
    expect((await statusRow())?.status_order_key).toBe(at); // the in-flight answer wasn't used
    expect(await statusJob(c)).toBe(1); // the next one is
    expect(await refreshDue()).toBe(false);
    expect((await statusRow())!.status_order_key).toBeGreaterThan(at);
  });

  it("works the same through history recovery, once", async () => {
    const { c, at } = await subscriber(H);
    const env = apiEnv();
    const limits = { historyHourly: 100, verificationsHourly: 3000 };
    const ctx = await openContext(db());
    await runHistoryRecovery(env, c.services, ctx, limits);
    const page = () => [{ signedPayloads: [payload], hasMore: false, paginationToken: null }];
    const payload = lateRenewal(at - 1000);
    c.services.apple.history = page();
    expect(await runHistoryRecovery(env, c.services, ctx, limits)).toBe("complete");
    expect(await statusRow()).toMatchObject({ status_source: "lookup", status_order_key: at });
    expect(await refreshDue()).toBe(true);
    expect(await statusJob(c)).toBe(1);
    // The next run's overlap returns the same item.
    c.services.apple.history = page();
    expect(await runHistoryRecovery(env, c.services, ctx, limits)).toBe("complete");
    expect(await refreshDue()).toBe(false);
  });
});

describe("M3: only an update that was really applied counts", () => {
  const merge = async (status: StatusFact) => mergeFactsBatch(
    { db: db(), journal: journal(), backend: "dev" }, await openContext(db()),
    (await readJournalFlagsUncached(journal())).journalFence,
    { transactions: [tx({ originalTransactionId: "S1", signedDate: 1 })], renewals: [], statuses: [status] },
  );
  const lookup = (p: Partial<StatusFact>): StatusFact => ({
    originalTransactionId: "S1", status: 1, lastTransactionId: "S1-1", orderKey: 1000, transactionSignedAt: 1000, source: "lookup",
    affirmative: true, lastExpiresDate: null, graceExpiresDate: null, ...p,
  });
  const details = async () => (await journal().prepare(`SELECT detail_json FROM journal ORDER BY seq`).all<{ detail_json: string }>())
    .results.map((r) => r.detail_json);

  it("H3: a second lookup with the same key, status and source is recorded as not accepted", async () => {
    const same = { status: 2, affirmative: false };
    expect((await merge(lookup({ ...same, expectedVersion: 0 }))).ok).toBe(true);
    const { version } = (await statusRow())!;
    expect((await merge(lookup({ ...same, expectedVersion: version }))).ok).toBe(true);
    expect((await statusRow())!.version).toBe(version);
    expect(await details()).toEqual([`{"a0":1}`, `{"a0":0}`]);
  });

  it("an equal affirmative status that changes nothing doesn't clear a grace deadline pinned since", async () => {
    await merge(lookup({ expectedVersion: 0 }));
    const { version } = (await statusRow())!;
    await db().prepare(`INSERT INTO entitlement_counters (entitlement_kind, entitlement_id, uncertain_since) VALUES ('subscription', 'S1', 5)`).run();
    const pinned = () => db().prepare(`SELECT uncertain_since FROM entitlement_counters`).first("uncertain_since");
    await merge(lookup({ expectedVersion: version }));
    expect(await pinned()).toBe(5);
    await merge(lookup({ expectedVersion: version, orderKey: 1001 }));
    expect(await pinned()).toBeNull();
  });
});

describe("Reporting", () => {
  it("L1: a copy that loses the race to record the notification is a duplicate, not applied", async () => {
    const c = new Client();
    const env = apiEnv();
    const ctx = await openContext(db());
    const { journalFence } = await readJournalFlagsUncached(journal());
    // Facts that end or restore access are journaled, and the journal already
    // turns away the second copy; these two kinds aren't.
    for (const type of ["DID_CHANGE_RENEWAL_STATUS", "TEST"]) {
      const n = await c.services.storekit.notification(type === "TEST"
        ? fakeJws({ notificationUUID: uuid(), notificationType: type, subtype: null, signedDate: 1, environment: "Xcode", status: null, signedRenewalInfo: null, signedTransactionInfo: null })
        : signedNotification(type, 1, { expiresDate: 1, appTransactionId: null }, 1));
      // Both copies pass the "seen" check before either one writes.
      let waiting = 0;
      let release!: () => void;
      const both = new Promise<void>((r) => { release = r; });
      const racing = new Proxy(db(), {
        get(target, prop) {
          if (prop === "batch") {
            return async (s: D1PreparedStatement[]) => {
              if (++waiting === 2) release();
              await both;
              return target.batch(s);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const deps = { env: { ...env, DB: racing as D1Database }, services: c.services, ctx, journalFence };
      const results = await Promise.all([ingestNotification(deps, n), ingestNotification(deps, n)]);
      expect(results.sort()).toEqual(type === "TEST" ? ["duplicate", "recorded"] : ["applied", "duplicate"]);
    }
    expect(await count(`SELECT COUNT(*) FROM appstore_notifications`)).toBe(2);
  });

  it("F3: the first run and the beyond-retention fallback are logged too", async () => {
    const c = new Client();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    const run = async () => runHistoryRecovery(apiEnv(), c.services, await openContext(db()), { historyHourly: 100, verificationsHourly: 3000 });
    try {
      expect(await run()).toBe("idle");
      await db().prepare(`UPDATE checkpoints SET value_json = ? WHERE name = 'history_main'`).bind(JSON.stringify({ at: Date.now() - 200 * DAY })).run();
      expect(await run()).toBe("fallback");
    } finally {
      spy.mockRestore();
    }
    const outcomes = lines.map((l) => JSON.parse(l)).filter((l) => l.event === "history_recovery").map((l) => l.outcome);
    expect(outcomes).toEqual(["idle", "fallback"]);
  });
});
