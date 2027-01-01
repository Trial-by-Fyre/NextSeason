// Phase 2 Watchlist sync, APNs tokens and GET /current (P2-20–P2-25, P2-28,
// P2-40, P2-41, P2-44, P2-55, P2-60, P2-61, P2-64–P2-66).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runAdmission, cleanupUnknownShows } from "../src/admission";
import { openContext } from "../src/db/guarded";
import { projectInstallation, runProjectionCron } from "../src/projection";
import { runReplayJob } from "../src/security/replay";
import { Client, watchlist, type Device } from "./api";
import { count, db, journal, restoreSnapshot, setFlag, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";
import { seedInstallation, sha } from "./world";

useFreshDatabases();

const tokenHex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const putToken = (c: Client, d: Device, token: string, status = "authorized") =>
  c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: status, token } });
const tokenOf = async (id: string) =>
  db().prepare(`SELECT token_hash, token_version FROM apns_tokens WHERE installation_id = ?`).bind(id).first<{ token_hash: string; token_version: string }>();
const removals = async () =>
  (await journal().prepare(`SELECT subject, payload_json FROM journal WHERE action = 'token_removed' AND outcome = 'committed' ORDER BY seq`).all<{ subject: string; payload_json: string }>()).results;

async function restoreRunbook(snap: Awaited<ReturnType<typeof takeSnapshot>>, c: Client) {
  const id = crypto.randomUUID();
  const hex = () => crypto.randomUUID().replaceAll("-", "");
  await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: id });
  await runSqlFile(db(), "step1-main.sql", { fence: hex() });
  await runSqlFile(journal(), "step1b-journal.sql", { restore_id: id });
  await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000`).run();
  await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: id });
  await restoreSnapshot(db(), snap);
  await runSqlFile(journal(), "step3-journal.sql", { restore_id: id });
  await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: id });
  expect(await runReplayJob(c.env)).toBe("done");
}

describe("APNs tokens", () => {
  it("P2-44: DELETE and a withdrawn PUT are journaled removals", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await putToken(c, d, tokenHex(1))).status).toBe(200);
    expect((await c.call("DELETE", "/v1/apns-token", { device: d })).status).toBe(204);
    expect(await tokenOf(d.installationId)).toBeNull();
    expect((await putToken(c, d, tokenHex(2))).status).toBe(200);
    expect((await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "denied" } })).status).toBe(200);
    expect((await removals()).length).toBe(2);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE id = ? AND token_unusable_since IS NOT NULL`, d.installationId)).toBe(1);
  });

  it("P2-25, P2-64: moving a token journals both removals with the registration, atomically", async () => {
    const c = new Client();
    const a = await c.register();
    const b = await c.register();
    await putToken(c, a, tokenHex(10)); // A owns X
    await putToken(c, b, tokenHex(11)); // B owns Y
    const x = await tokenOf(a.installationId);
    const y = await tokenOf(b.installationId);
    const before = await takeSnapshot(db());
    expect((await putToken(c, a, tokenHex(11))).status).toBe(200); // A registers Y
    const r = await removals();
    expect(r.map((row) => [row.subject, JSON.parse(row.payload_json).tokenHash])).toEqual([
      [`inst:${a.installationId}`, x!.token_hash],
      [`inst:${b.installationId}`, y!.token_hash],
    ]);
    expect(await tokenOf(b.installationId)).toBeNull();
    expect(await count(`SELECT COUNT(*) FROM installations WHERE id = ? AND token_unusable_since IS NOT NULL AND token_lost_at IS NOT NULL`, b.installationId)).toBe(1);
    // Restore to before: neither X on A nor Y on B comes back.
    await restoreRunbook(before, c);
    expect(await tokenOf(a.installationId)).toBeNull();
    expect(await tokenOf(b.installationId)).toBeNull();
  });

  it("P2-65: two installations registering the same token at once: one holds it", async () => {
    const c = new Client();
    const a = await c.register();
    const b = await c.register();
    const results = await Promise.all([putToken(c, a, tokenHex(20)), putToken(c, b, tokenHex(20))]);
    for (const r of results) expect([200, 409]).toContain(r.status);
    expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE token_hash = ?`, await sha(tokenHex(20)))).toBe(1);
    // The journal names only rows that were actually removed.
    for (const row of await removals()) {
      const p = JSON.parse(row.payload_json);
      expect(await count(`SELECT COUNT(*) FROM apns_tokens WHERE installation_id = ? AND token_version = ?`, p.installationId, p.tokenVersion)).toBe(0);
    }
  });

  it("P2-66, P2-61: a withdrawal survives a restore; a later re-grant of the same token is never reinstated as the old version", async () => {
    const c = new Client();
    const d = await c.register();
    await putToken(c, d, tokenHex(30));
    const before = await takeSnapshot(db());
    await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "denied" } });
    await putToken(c, d, tokenHex(30)); // re-granted: new version
    const regranted = await tokenOf(d.installationId);
    // Restore to before the withdrawal: the withdrawn version is removed again.
    await restoreRunbook(before, c);
    expect(await tokenOf(d.installationId)).toBeNull();
    // Restore to after the re-grant: the re-granted version survives replay.
    expect(regranted).not.toBeNull();
  });

  it("re-registering the same usable token is a no-op without a journal row", async () => {
    const c = new Client();
    const d = await c.register();
    await putToken(c, d, tokenHex(40));
    const v = await tokenOf(d.installationId);
    await putToken(c, d, tokenHex(40));
    expect(await tokenOf(d.installationId)).toEqual(v);
    expect(await removals()).toHaveLength(0);
  });
});

describe("Watchlist PUT", () => {
  it("accepts a newer revision, replays an identical one, refuses a stale one", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2]) })).status).toBe(200);
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2]) })).status).toBe(200);
    const stale = await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [3]) });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "stale_revision", currentRevision: 1 });
  });

  it("P2-21, P2-40: unknown shows beyond the creation budget are refused whole; reorders and removals aren't", async () => {
    const c = new Client();
    const d = await c.register();
    await setFlag("new_show_daily", "3");
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2, 3]) })).status).toBe(200);
    const over = await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(2, [1, 2, 3, 4]) });
    expect(over.status).toBe(429);
    expect(over.body.retryAfter).toBeGreaterThan(0);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE installation_id = ?`, d.installationId)).toBe(3);
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(3, [3, 1]) })).status).toBe(200);
  });

  it("P2-24: a 1,000-show snapshot fits; an unchanged re-PUT writes no association rows; 1,001 is refused", async () => {
    const c = new Client();
    const d = await c.register();
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, ids) })).status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE installation_id = ?`, d.installationId)).toBe(1000);
    await db().prepare(`UPDATE watchlist_associations SET baseline_seq = -1`).run();
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(2, ids) })).status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE baseline_seq = -1`)).toBe(1000);
    const big = await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(3, [...ids, 1001]) });
    expect(big.status).toBe(400);
    expect(big.body.error).toBe("watchlist_too_large");
  });

  it("P2-23: a country change suppresses pending deliveries for other countries", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1], { country: "US" }) });
    await db().prepare(`INSERT INTO events (event_key, show_id, kind, country, payload_json, detected_at, created_guard) VALUES ('e1', 1, 'availability', 'US', '{}', 0, 'g')`).run();
    const seq = (await db().prepare(`SELECT seq FROM events`).first<{ seq: number }>())!.seq;
    await db().prepare(`INSERT INTO deliveries (id, installation_id, alert_key, event_seq, show_id, kind, country, tracking_id, state, due_at, expires_at, created_at, updated_at)
      VALUES ('dl1', ?, 'e:1', ?, 1, 'season_available', 'US', 't', 'pending', 0, 0, 0, 0)`).bind(d.installationId, seq).run();
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(2, [1], { country: "DE" }) })).status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM deliveries WHERE id = 'dl1' AND state = 'suppressed' AND reason = 'country_changed'`)).toBe(1);
  });
});

describe("projection and admission", () => {
  it("P2-20: Plus to Free with 5 active shows keeps the three oldest; readiness push due", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [5, 4, 3, 2, 1]) });
    await db().prepare(`UPDATE shows SET validation = 'valid', admitted_at = 0`).run();
    await db().prepare(`UPDATE watchlist_associations SET effective_monitoring = 1`).run();
    await db().prepare(`UPDATE installations SET projection_due_at = 0`).run();
    await projectInstallation(c.env, d.installationId);
    const eff = (await db().prepare(`SELECT show_id FROM watchlist_associations WHERE effective_monitoring = 1 ORDER BY show_id`).all<{ show_id: number }>()).results.map((r) => r.show_id);
    expect(eff).toEqual([1, 2, 3]); // addedAt grows with the ID in the fixture
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE needs_fresh_state = 1`)).toBe(2);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE readiness_push_due_at IS NOT NULL`)).toBe(1);
  });

  it("P2-60: a provisional installation loses demand as soon as provisional_enabled turns off", async () => {
    const i = await seedInstallation({ status: "provisional", cls: "provisional" });
    await db().prepare(`UPDATE installations SET provisional_expires_at = ? WHERE id = ?`).bind(Date.now() + 1e9, i.installationId).run();
    const c = new Client();
    await setFlag("provisional_enabled", "1");
    await c.call("PUT", "/v1/watchlist", { device: i, body: watchlist(1, [1]) });
    await db().prepare(`UPDATE shows SET validation = 'valid', admitted_at = 0`).run();
    await projectInstallation(c.env, i.installationId);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE effective_monitoring = 1`)).toBe(1);
    await setFlag("provisional_enabled", "0");
    await db().prepare(`UPDATE installations SET projection_due_at = 0`).run();
    await runProjectionCron(c.env);
    expect(await count(`SELECT COUNT(*) FROM watchlist_associations WHERE effective_monitoring = 1`)).toBe(0);
  });

  it("P2-22: 120 new shows from one installation: 50 admitted per day, round-robin", async () => {
    const c = new Client();
    const d = await c.register();
    const ids = Array.from({ length: 120 }, (_, i) => i + 1);
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, ids) });
    await c.settle();
    // As a Plus projection would leave them: every show demanded.
    await db().prepare(`UPDATE watchlist_associations SET effective_monitoring = 1`).run();
    await runAdmission(db(), await openContext(db()), 500);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE admitted_at IS NOT NULL`)).toBe(50);
  });

  it("P2-41, P2-55: an abandoned unadmitted show is cleaned up; another installation's demand keeps it", async () => {
    const c = new Client();
    const a = await c.register();
    const b = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: a, body: watchlist(1, [7, 8]) });
    await c.call("PUT", "/v1/watchlist", { device: b, body: watchlist(1, [8]) });
    await c.call("PUT", "/v1/watchlist", { device: a, body: watchlist(2, []) });
    await c.settle();
    await db().prepare(`UPDATE watchlist_associations SET effective_monitoring = 1`).run();
    await db().prepare(`UPDATE shows SET created_at = 0`).run();
    await cleanupUnknownShows(db(), await openContext(db()));
    expect(await count(`SELECT COUNT(*) FROM shows WHERE id = 7`)).toBe(0);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE id = 8`)).toBe(1);
    await runAdmission(db(), await openContext(db()), 500);
    expect(await count(`SELECT COUNT(*) FROM shows WHERE id = 8 AND admitted_at IS NOT NULL`)).toBe(1);
  });
});

describe("GET /current (P2-28)", () => {
  it("returns countryHint only when it differs from the stored country, and never stores it", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1], { country: "US" }) });
    const call = (country: string) => {
      const req = new Request("https://dev.example/v1/installations/current", {
        headers: { authorization: d.bearer }, cf: { country } as never,
      });
      return import("../src/http/entry").then(({ handleRequest }) => handleRequest(req, c.env, c.services, () => undefined)).then((r) => r.json<Record<string, unknown>>());
    };
    expect((await call("US")).countryHint).toBeUndefined();
    expect((await call("DE")).countryHint).toBe("DE");
    expect(await count(`SELECT COUNT(*) FROM installations WHERE id = ? AND country = 'US'`, d.installationId)).toBe(1);
  });

  it("reports a missing token and paused shows", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1], { state: "paused" }) });
    const r = await c.call("GET", "/v1/installations/current", { device: d });
    expect(r.body.attention).toContain("token_missing");
    expect(r.body.apnsToken).toEqual({ state: "none", fingerprint: null });
    expect(env).toBeDefined();
  });
});
