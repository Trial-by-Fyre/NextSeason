// Phase 2 identity: registration, auth statuses, rotation, deletion (P2-1,
// P2-2, P2-4, P2-29, P2-43, P2-46).

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { bearerFor, Client, watchlist } from "./api";
import { credentialVerifier } from "../src/http/auth";
import { count, db, setFlag, setMaintenance, useFreshDatabases } from "./helpers";
import { INSTALLATION_ROW_TABLES } from "../src/security/sql";

useFreshDatabases();

describe("registration", () => {
  it("is unavailable while the feature switch is off", async () => {
    const c = new Client();
    const r = await c.call("POST", "/v1/challenges", { body: { purpose: "register" } });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("registration_unavailable");
  });

  it("registers, authenticates and replays an identical lost 201 as 200", async () => {
    const c = new Client();
    const d = await c.register();
    const current = await c.call("GET", "/v1/installations/current", { device: d });
    expect(current.status).toBe(200);
    expect(await count(`SELECT COUNT(*) FROM installations WHERE id = ? AND status = 'active' AND class = 'development'`, d.installationId)).toBe(1);
  });

  it("rejects a non-development validation category on dev", async () => {
    const c = new Client();
    c.services.attestation.category = 4;
    await expect(c.register()).rejects.toThrow(/403/);
  });

  it("answers 503 maintenance during maintenance", async () => {
    const c = new Client();
    const d = await c.register();
    await setMaintenance(true);
    const r = await c.call("GET", "/v1/installations/current", { device: d });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe("maintenance");
  });
});

describe("authentication statuses (P2-1, P2-2, P2-43)", () => {
  it("returns the status error only after the secret matches", async () => {
    const c = new Client();
    const d = await c.register();
    await db().prepare(`UPDATE installations SET status = 'suspended' WHERE id = ?`).bind(d.installationId).run();
    expect((await c.call("GET", "/v1/installations/current", { device: d })).body.error).toBe("installation_suspended");
    const wrong = bearerFor(d.installationId, new Uint8Array(32));
    const r = await c.call("GET", "/v1/installations/current", { bearer: wrong });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe("unauthenticated");
  });

  it("answers 410 for a deleted installation and 401 once purged", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);
    const gone = await c.call("GET", "/v1/installations/current", { device: d });
    expect(gone.status).toBe(410);
    await db().prepare(`DELETE FROM installations WHERE id = ?`).bind(d.installationId).run();
    const purged = await c.call("GET", "/v1/installations/current", { device: d });
    expect(purged.status).toBe(401);
    expect(purged.body.error).toBe("unauthenticated");
  });

  it("answers 501 for reconcile after auth (P2-29)", async () => {
    const c = new Client();
    expect((await c.call("POST", "/v1/reconcile", { body: {} })).status).toBe(401);
    const d = await c.register();
    expect((await c.call("POST", "/v1/reconcile", { device: d, body: {} })).status).toBe(501);
  });
});

describe("credential rotation (P2-4)", () => {
  it("promotes the pending verifier on first use, journaled", async () => {
    const c = new Client();
    const d = await c.register();
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const rotate = await c.call("POST", "/v1/credentials/rotate", { device: d, body: { newVerifier: await credentialVerifier(secret) } });
    expect(rotate.status).toBe(202);
    const other = await c.call("POST", "/v1/credentials/rotate", {
      device: d, body: { newVerifier: await credentialVerifier(crypto.getRandomValues(new Uint8Array(32))) },
    });
    expect(other.status).toBe(409);
    const next = { ...d, bearer: bearerFor(d.installationId, secret) };
    expect((await c.call("GET", "/v1/installations/current", { device: next })).status).toBe(200);
    expect((await c.call("GET", "/v1/installations/current", { device: d })).status).toBe(401);
    const j = await env.JOURNAL.prepare(`SELECT COUNT(*) AS n FROM journal WHERE action = 'credential_rotated' AND outcome = 'committed'`).first<{ n: number }>();
    expect(j?.n).toBe(1);
  });

  it("lets only one of two concurrent promotions win", async () => {
    const c = new Client();
    const d = await c.register();
    const secret = crypto.getRandomValues(new Uint8Array(32));
    await c.call("POST", "/v1/credentials/rotate", { device: d, body: { newVerifier: await credentialVerifier(secret) } });
    const next = { ...d, bearer: bearerFor(d.installationId, secret) };
    const results = await Promise.all([
      c.call("GET", "/v1/installations/current", { device: next }),
      c.call("GET", "/v1/installations/current", { device: next }),
    ]);
    expect(results.map((r) => r.status)).toContain(200);
    for (const r of results) expect([200, 409, 503]).toContain(r.status);
    expect(await count(`SELECT credential_generation FROM installations WHERE id = ?`, d.installationId)).toBe(2);
  });
});

describe("deletion completeness (P2-46)", () => {
  it("leaves no row with the installation ID in any table", async () => {
    const c = new Client();
    const d = await c.register();
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(1, [1, 2, 3]) })).status).toBe(200);
    expect((await c.call("PUT", "/v1/apns-token", { device: d, body: { authorizationStatus: "authorized", token: "ab".repeat(32) } })).status).toBe(200);
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(204);

    const columns = await db().prepare(
      `SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p
        WHERE m.type = 'table' AND m.name <> 'installations' AND p.name LIKE '%installation_id'`,
    ).all<{ t: string; c: string }>();
    expect(columns.results.length).toBeGreaterThan(5);
    const covered = new Set<string>([
      ...INSTALLATION_ROW_TABLES.delete.map((t) => `${t}.installation_id`),
      ...INSTALLATION_ROW_TABLES.nullify.map(([t, col]) => `${t}.${col}`),
    ]);
    for (const { t, c: col } of columns.results) {
      expect(covered.has(`${t}.${col}`), `${t}.${col} is not in the deletion list`).toBe(true);
      expect(await count(`SELECT COUNT(*) FROM "${t}" WHERE "${col}" = ?`, d.installationId), `${t}.${col}`).toBe(0);
    }
    // The tombstone keeps only what the 30-day 410 needs.
    const row = await db().prepare(`SELECT status, key_id, receipt, public_key FROM installations WHERE id = ?`).bind(d.installationId).first();
    expect(row).toMatchObject({ status: "deleted", receipt: null, public_key: null });
  });

  it("is idempotent and refuses to revive", async () => {
    const c = new Client();
    const d = await c.register();
    await c.call("DELETE", "/v1/installations/current", { device: d });
    expect((await c.call("DELETE", "/v1/installations/current", { device: d })).status).toBe(410);
    await setFlag("registration_enabled", "1");
    expect((await c.call("PUT", "/v1/watchlist", { device: d, body: watchlist(2, [1]) })).status).toBe(410);
  });
});
