// Tests added after the independent Phase 2 review (H1–H3, M1, L2–L6) and
// for the rows it found weakly covered (P2-16, P2-19, P2-45, P2-46, P2-54,
// P2-58, P2-59, P2-66).

import { describe, expect, it, vi } from "vitest";
import { getFlags } from "../src/config";
import { openContext } from "../src/db/guarded";
import { ApplePaginationRejected } from "../src/entitlements/apple-api";
import { runHistoryRecovery } from "../src/entitlements/notifications";
import { purgeOrphans } from "../src/lifecycle";
import { projectInstallation, runProjectionCron } from "../src/projection";
import { runOwnerRequests } from "../src/security/owner-requests";
import { runReplayJob } from "../src/security/replay";
import { appTx, apiEnv, bearerFor, Client, DAY, fakeJws, fakes, tx, watchlist } from "./api";
import { credentialVerifier } from "../src/http/auth";
import { count, db, journal, restoreSnapshot, setMaintenance, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedInstallation, seedLink, seedToken } from "./world";

useFreshDatabases();

const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
const statusOf = async (id: string) =>
  (await db().prepare(`SELECT status FROM installations WHERE id = ?`).bind(id).first<{ status: string }>())?.status;

async function owner(action: string, subject: string) {
  await runSqlFile(journal(), "owner-request.sql", { request_id: uuid(), op_id: uuid(), action, subject, args_json: "{}" });
  return runOwnerRequests(apiEnv());
}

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
  await journal().prepare(`UPDATE flags SET runbook_step = 6 WHERE id = 1`).run(); // step 6 (quota) is covered elsewhere
  await runSqlFile(journal(), "step7-journal.sql", { restore_id: id });
  return id;
}

describe("M1: suspend only live installations", () => {
  it("refuses to suspend a reset installation, so unsuspend can't revive it", async () => {
    const i = await seedInstallation();
    expect(await owner("reset", `inst:${i.installationId}`)).toEqual({ done: 1 });
    expect(await owner("suspended", `inst:${i.installationId}`)).toEqual({ refused: 1 });
    expect(await owner("unsuspended", `inst:${i.installationId}`)).toEqual({ refused: 1 });
    expect(await statusOf(i.installationId)).toBe("reset");
  });
});

describe("L2: replayed deletion keeps the verifier from the time of deletion", () => {
  it("a device that rotated, then deleted, gets 410 with its new secret after a restore to before the rotation", async () => {
    const c = new Client();
    const d = await c.register();
    const before = await takeSnapshot(db());
    const secret = crypto.getRandomValues(new Uint8Array(32));
    await c.call("POST", "/v1/credentials/rotate", { device: d, body: { newVerifier: await credentialVerifier(secret) } });
    const next = { ...d, bearer: bearerFor(d.installationId, secret) };
    expect((await c.call("GET", "/v1/installations/current", { device: next })).status).toBe(200);
    expect((await c.call("DELETE", "/v1/installations/current", { device: next })).status).toBe(204);
    await restoreTo(before);
    expect((await c.call("GET", "/v1/installations/current", { device: next })).body.error).toBe("installation_deleted");
  });
});

describe("P2-46: deletion from every allowed status, and replayed deletion", () => {
  for (const status of ["active", "provisional", "suspended", "reset"]) {
    it(`from ${status}`, async () => {
      const c = new Client();
      const d = await c.register();
      await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2]) });
      await seedToken(d.installationId);
      await c.settle();
      const before = await takeSnapshot(db());
      await db().prepare(`UPDATE installations SET status = ? WHERE id = ?`).bind(status, d.installationId).run();
      expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);
      // Replayed against a restore that predates it, too.
      await restoreTo(before);
      expect(await statusOf(d.installationId)).toBe("deleted");
      for (const t of ["watchlist_associations", "apns_tokens", "entitlement_links", "pending_links"]) {
        expect(await count(`SELECT COUNT(*) FROM ${t} WHERE installation_id = ?`, d.installationId), t).toBe(0);
      }
    });
  }
});

describe("L3: orphan purge re-checks the token inside the batch", () => {
  it("doesn't purge a device that registered a token after it was selected", async () => {
    const i = await seedInstallation();
    await db().prepare(`UPDATE installations SET last_contact_at = ? WHERE id = ?`).bind(Date.now() - 91 * DAY, i.installationId).run();
    let done = false;
    const spy = new Proxy(db(), {
      get(target, prop) {
        if (prop === "batch" && !done) {
          return async (s: D1PreparedStatement[]) => {
            done = true;
            await seedToken(i.installationId);
            return target.batch(s);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await purgeOrphans(apiEnv({ DB: spy as D1Database }), await openContext(db()))).toBe(0);
    expect(await statusOf(i.installationId)).toBe("active");
  });
});

describe("L4, P2-45: nothing derived is written during a runbook", () => {
  it("projection without a request context skips while maintenance is on", async () => {
    const i = await seedInstallation();
    await setMaintenance(true);
    expect(await projectInstallation(apiEnv(), i.installationId)).toBe("skipped");
    expect(await runProjectionCron(apiEnv())).toBe(0);
  });

  it("a Watchlist request paused across step 1 commits nothing in either database", async () => {
    const c = new Client();
    const d = await c.register();
    // Pause the request after its contexts are captured, then start maintenance.
    const restoreId = uuid();
    let paused = false;
    const spy = new Proxy(db(), {
      get(target, prop) {
        if (prop === "batch" && !paused) {
          return async (s: D1PreparedStatement[]) => {
            paused = true;
            await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: restoreId });
            await runSqlFile(db(), "step1-main.sql", { fence: hex() });
            return target.batch(s);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const paused2 = new Client(c.services, apiEnv({ DB: spy as D1Database }));
    const journalBefore = await journal().prepare(`SELECT COUNT(*) AS n FROM journal`).first<{ n: number }>();
    const r = await paused2.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1]) });
    expect(r.status).toBe(503);
    await paused2.settle();
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations`)).toBe(0);
    const journalAfter = await journal().prepare(`SELECT COUNT(*) AS n FROM journal`).first<{ n: number }>();
    expect(journalAfter?.n).toBe(journalBefore?.n);
  });

  it("a journaled deletion paused across step 1 leaves no journal row pending forever and changes nothing", async () => {
    const c = new Client();
    const d = await c.register();
    const restoreId = uuid();
    let paused = false;
    const spy = new Proxy(db(), {
      get(target, prop) {
        if (prop === "batch" && !paused) {
          return async (s: D1PreparedStatement[]) => {
            paused = true;
            await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: restoreId });
            await runSqlFile(db(), "step1-main.sql", { fence: hex() });
            return target.batch(s);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const late = new Client(c.services, apiEnv({ DB: spy as D1Database }));
    const r = await late.call("DELETE", "/v1/installations/current", { device: d });
    expect(r.status).toBe(503);
    expect(await statusOf(d.installationId)).toBe("active");
    expect(await count(`SELECT COUNT(*) FROM security_ops`)).toBe(0);
    const j = await journal().prepare(`SELECT COUNT(*) AS n FROM journal WHERE outcome = 'committed'`).first<{ n: number }>();
    expect(j?.n).toBe(0);
  });
});

describe("H1: notification history recovery", () => {
  const notification = (otid: string) => fakeJws({
    notificationUUID: uuid(), notificationType: "DID_RENEW", subtype: null, signedDate: Date.now(), environment: "Xcode", status: 1,
    signedRenewalInfo: null, signedTransactionInfo: fakeJws(tx({ originalTransactionId: otid })),
  });
  const limits = { historyHourly: 100, verificationsHourly: 3000 };

  it("starts a window from the checkpoint, pages through it and advances only at the end (P2-59)", async () => {
    const s = fakes();
    const env = apiEnv();
    const ctx = await openContext(db());
    expect(await runHistoryRecovery(env, s, ctx, limits)).toBe("idle"); // first run records the start
    s.apple.history = [
      { signedPayloads: [notification("H1")], hasMore: true, paginationToken: "p2" },
      { signedPayloads: [notification("H2")], hasMore: true, paginationToken: "p3" },
      { signedPayloads: [notification("H3")], hasMore: false, paginationToken: null },
    ];
    const mainBefore = await db().prepare(`SELECT value_json FROM checkpoints WHERE name = 'history_main'`).first<{ value_json: string }>();
    expect(await runHistoryRecovery(env, s, ctx, { ...limits, pages: 2 })).toBe("progress");
    const mid = await db().prepare(`SELECT value_json FROM checkpoints WHERE name = 'history_main'`).first<{ value_json: string }>();
    expect(mid?.value_json).toBe(mainBefore?.value_json); // not advanced mid-window
    expect(JSON.parse((await db().prepare(`SELECT value_json FROM checkpoints WHERE name = 'history_recovery'`).first<{ value_json: string }>())!.value_json).token).toBe("p3");
    expect(await runHistoryRecovery(env, s, ctx, limits)).toBe("complete");
    expect(s.apple.historyCalls.map((c) => c.token)).toEqual([null, "p2", "p3"]);
    expect(await count(`SELECT COUNT(*) FROM sub_status WHERE original_transaction_id IN ('H1','H2','H3')`)).toBe(3);
    expect(await count(`SELECT COUNT(*) FROM checkpoints WHERE name = 'history_recovery'`)).toBe(0);
  });

  it("logs per-run counts: pages, fetched, applied, duplicates and invalid items (Dec 30 follow-up)", async () => {
    const s = fakes();
    const env = apiEnv();
    const ctx = await openContext(db());
    await runHistoryRecovery(env, s, ctx, limits);
    const repeated = notification("C1");
    s.apple.history = [{ signedPayloads: [repeated, repeated, notification("C2"), "not-a-jws"], hasMore: false, paginationToken: null }];
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
    try {
      expect(await runHistoryRecovery(env, s, ctx, limits)).toBe("complete");
    } finally {
      spy.mockRestore();
    }
    const report = lines.map((l) => JSON.parse(l)).find((l) => l.event === "history_recovery");
    expect(report).toMatchObject({ outcome: "complete", pages: 1, fetched: 4, applied: 2, duplicate: 1, invalid: 1 });
  });

  it("restarts the stored window when Apple rejects the pagination token (P2-59)", async () => {
    const s = fakes();
    const env = apiEnv();
    const ctx = await openContext(db());
    await runHistoryRecovery(env, s, ctx, limits);
    s.apple.history = [{ signedPayloads: [notification("H1")], hasMore: true, paginationToken: "p2" }];
    await runHistoryRecovery(env, s, ctx, { ...limits, pages: 1 });
    s.apple.historyError = new ApplePaginationRejected("bad token");
    s.apple.history = [{ signedPayloads: [notification("H1")], hasMore: false, paginationToken: null }];
    expect(await runHistoryRecovery(env, s, ctx, limits)).toBe("complete");
    expect(s.apple.historyCalls.map((c) => c.token)).toEqual([null, "p2", null]);
    expect(await count(`SELECT COUNT(*) FROM sub_status WHERE original_transaction_id = 'H1'`)).toBe(1);
  });

  it("falls back to refreshing linked and pending subscriptions beyond retention (P2-16)", async () => {
    const s = fakes();
    const i = await seedInstallation();
    await seedLink("subscription", "S1", i.installationId);
    await db().prepare(`INSERT INTO pending_links (entitlement_kind, entitlement_id, installation_id, created_at) VALUES ('subscription', 'S2', ?, 0)`).bind(i.installationId).run();
    await db().prepare(`INSERT INTO checkpoints (name, value_json, updated_at) VALUES ('history_main', ?, 0)`).bind(JSON.stringify({ at: Date.now() - 60 * DAY })).run();
    expect(await runHistoryRecovery(apiEnv(), s, await openContext(db()), limits)).toBe("fallback");
    expect(await count(`SELECT COUNT(*) FROM apple_lookups WHERE refresh_required = 1 AND original_transaction_id IN ('S1','S2')`)).toBe(2);
    expect(s.apple.historyCalls).toHaveLength(0);
  });

  it("stops at a page boundary when the verification budget can't cover a page (P2-58)", async () => {
    const s = fakes();
    const env = apiEnv();
    const ctx = await openContext(db());
    await runHistoryRecovery(env, s, ctx, limits);
    s.apple.history = [{ signedPayloads: [notification("H1")], hasMore: false, paginationToken: null }];
    expect(await runHistoryRecovery(env, s, ctx, { ...limits, verificationsHourly: 10 })).toBe("unavailable");
    expect(s.apple.historyCalls).toHaveLength(0);
    expect(s.storekit.verifications).toBe(0);
  });
});

describe("H3: link admission and projection races", () => {
  it("P2-54: an eleventh device during an Apple outage gets a pending link and displaces nobody", async () => {
    const c = new Client();
    for (let k = 0; k < 10; k++) {
      const d = await seedInstallation({ atid: "A" });
      await seedLink("subscription", "S1", d.installationId, "effective", "A");
    }
    c.services.apple.failure = "unavailable";
    const d = await c.register();
    const r = await c.call("POST", "/v1/entitlements/evidence", {
      device: d, body: { evidenceRevision: 1, complete: true, appTransactionJWS: appTx("A"), transactionJWS: [fakeJws(tx({ originalTransactionId: "S1" }))] },
    });
    expect(r.status).toBe(202);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE state = 'effective'`)).toBe(10);
    expect(await count(`SELECT COUNT(*) FROM entitlement_links WHERE installation_id = ?`, d.installationId)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM pending_links WHERE installation_id = ?`, d.installationId)).toBe(1);
    expect(await count(`SELECT COUNT(*) FROM link_displacements`)).toBe(0);
  });

  it("P2-19: a projection that read before a fact change commits nothing; a re-run reflects it", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2, 3, 4]) });
    await c.settle();
    await db().prepare(`UPDATE shows SET validation = 'valid', admitted_at = 0`).run();
    await db().prepare(`UPDATE watchlist_associations SET effective_monitoring = 0`).run();
    const token = async () => (await db().prepare(`SELECT projection_token AS t FROM installations WHERE id = ?`).bind(d.installationId).first<{ t: string }>())!.t;
    const before = await token();
    const outcome = await projectInstallation(c.env, d.installationId, {
      beforeCommit: async () => {
        // A fact change lands between the read and the commit: it bumps the token.
        await db().prepare(`UPDATE installations SET projection_token = 'changed', projection_due_at = 0 WHERE id = ?`).bind(d.installationId).run();
      },
    });
    expect(outcome).toBe("stale");
    expect(await token()).not.toBe(before);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE effective_monitoring = 1`)).toBe(0);
    expect(await projectInstallation(c.env, d.installationId)).toBe("committed");
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE effective_monitoring = 1`)).toBe(3);
  });
});

describe("P2-66 (strengthened): a re-granted token survives a restore that replays the withdrawal", () => {
  it("removes only the withdrawn version", async () => {
    const c = new Client();
    const d = await c.register();
    const token = "cd".repeat(32);
    await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "authorized", token } });
    await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "denied" } });
    await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "authorized", token } });
    const regranted = await db().prepare(`SELECT token_version FROM apns_tokens WHERE installation_id = ?`).bind(d.installationId).first<{ token_version: string }>();
    // Restore to the current state (re-grant present): replaying the
    // withdrawal must not delete the new version.
    await restoreTo(await takeSnapshot(db()));
    const after = await db().prepare(`SELECT token_version FROM apns_tokens WHERE installation_id = ?`).bind(d.installationId).first<{ token_version: string }>();
    expect(after?.token_version).toBe(regranted?.token_version);
  });
});

describe("L6: step 5 refreshes subscriptions with pending links too", () => {
  it("marks effective and pending subscriptions", async () => {
    const i = await seedInstallation();
    await seedLink("subscription", "S1", i.installationId);
    await db().prepare(`INSERT INTO pending_links (entitlement_kind, entitlement_id, installation_id, created_at) VALUES ('subscription', 'S2', ?, 0)`).bind(i.installationId).run();
    await runSqlFile(db(), "step5-identity.sql");
    expect(await count(`SELECT COUNT(*) FROM apple_lookups WHERE refresh_required = 1`)).toBe(2);
    expect((await getFlags(db())).restoreRefreshUntil).toBeGreaterThan(Date.now());
  });
});
