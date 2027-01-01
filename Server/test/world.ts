// Direct seeding for security tests (Phase 2 §13: seeding changes nothing the
// drill tests; registration isn't journaled and App Attest can't be produced
// off-device). Installations get known secrets so HTTP calls work.

import { env } from "cloudflare:workers";
import { bearerFor, type Device } from "./api";
import { credentialVerifier } from "../src/http/auth";

const db = () => env.DB;

export async function seedInstallation(options: {
  id?: string; status?: string; atid?: string | null; cls?: string; generation?: number;
} = {}): Promise<Device> {
  const id = options.id ?? crypto.randomUUID();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const verifier = await credentialVerifier(secret);
  await db().prepare(
    `INSERT INTO installations (id, status, class, attestation_state, environment, key_id, credential_verifier,
       credential_generation, created_at, last_contact_at, app_transaction_id, projection_token, projection_due_at)
     VALUES (?1, ?2, ?3, 'verified', 'dev', ?4, ?5, ?6, 0, 0, ?7, 'seed', NULL)`,
  ).bind(id, options.status ?? "active", options.cls ?? "development", `key-${id}`, verifier,
    options.generation ?? 1, options.atid ?? null).run();
  return { installationId: id, secret, keyId: `key-${id}`, bearer: bearerFor(id, secret) };
}

export async function seedShows(ids: number[]): Promise<void> {
  await db().batch(ids.map((id) =>
    db().prepare(`INSERT INTO shows (id, validation, created_at, admitted_at) VALUES (?, 'valid', 0, 0) ON CONFLICT DO NOTHING`).bind(id)));
}

export async function seedAssociations(installationId: string, shows: number[], effective = 1): Promise<void> {
  await seedShows(shows);
  await db().batch(shows.map((show, i) =>
    db().prepare(
      `INSERT INTO watchlist_associations (installation_id, show_id, state, added_at, sort_order, baseline_seq, effective_monitoring, tracking_id, monitoring_id)
       VALUES (?1, ?2, 'active', ?3, ?4, 0, ?5, lower(hex(randomblob(16))), CASE WHEN ?5 = 1 THEN lower(hex(randomblob(16))) END)`,
    ).bind(installationId, show, 1_700_000_000_000 + show, i, effective)));
}

export async function seedToken(installationId: string, token = crypto.randomUUID().replaceAll("-", "").repeat(2)) {
  const hash = await sha(token);
  const version = crypto.randomUUID().replaceAll("-", "");
  const registration = crypto.randomUUID().replaceAll("-", "");
  await db().prepare(
    `INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at, registration_id)
     VALUES (?, ?, ?, ?, 'authorized', 0, ?)`,
  ).bind(installationId, token, hash, version, registration).run();
  return { token, hash, version, registration };
}

export async function seedLink(kind: "subscription" | "complimentary", ent: string, installationId: string, state = "effective", atid: string | null = null) {
  await db().prepare(
    `INSERT INTO entitlement_links (entitlement_kind, entitlement_id, installation_id, app_transaction_id, state, linked_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, 0, 0)`,
  ).bind(kind, ent, installationId, atid, state).run();
}

export async function seedClaim(options: { id?: string; atid: string; status?: string }) {
  const id = options.id ?? crypto.randomUUID();
  await db().prepare(
    `INSERT INTO complimentary_claims (id, backend, app_transaction_id, status, claim_code, claimed_at)
     VALUES (?, 'dev', ?, ?, 'CODE-1234', 0)`,
  ).bind(id, options.atid, options.status ?? "pending").run();
  return id;
}

export async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Every row of every table except bookkeeping that changes on any write. */
export async function dumpTables(database: D1Database, ignoreColumns: string[] = []): Promise<Record<string, unknown[]>> {
  const { results } = await database.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
       AND name NOT IN ('d1_migrations', 'counters', 'usage_daily', 'heartbeats') ORDER BY name`,
  ).all<{ name: string }>();
  const out: Record<string, unknown[]> = {};
  for (const { name } of results) {
    const rows = (await database.prepare(`SELECT * FROM "${name}"`).all<Record<string, unknown>>()).results;
    out[name] = rows
      .map((r) => {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          if (ignoreColumns.includes(k) || ignoreColumns.includes(`${name}.${k}`)) continue;
          copy[k] = v instanceof ArrayBuffer ? [...new Uint8Array(v)].join(",") : v;
        }
        return copy;
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return out;
}
