// Authentication (spec §2.1, Phase 2 §2.3). Status-specific answers only after
// a verifier match, so an installation ID alone reveals nothing.

import { readAll } from "../db/guarded";
import { runJournaled } from "../journal";
import { selfRecord } from "../security/self-record";
import { ApiError, guardError, subjectBusy, unavailable } from "./errors";
import type { AuthContext, RequestContext } from "./context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const enc = new TextEncoder();

export const LIVE_STATUSES = ["active", "provisional"] as const;
/** DELETE /v1/installations/current accepts these after a verifier match (F11). */
export const DELETABLE_STATUSES = ["active", "provisional", "suspended", "reset", "quarantined"] as const;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function base64urlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function base64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/** `SHA-256("nsc-v1:" ‖ secret)`, hex (spec §2.1). Shared test vectors pin it. */
export async function credentialVerifier(secret: Uint8Array): Promise<string> {
  const prefix = enc.encode("nsc-v1:");
  const input = new Uint8Array(prefix.length + secret.length);
  input.set(prefix);
  input.set(secret, prefix.length);
  return sha256Hex(input);
}

export function isVerifier(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function parseBearer(header: string | null): { installationId: string; secret: Uint8Array } | null {
  const match = (header ?? "").match(/^Bearer nsc_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/);
  if (!match || !UUID.test(match[1]!)) return null;
  const secret = base64urlDecode(match[2]!);
  if (!secret || secret.length !== 32) return null;
  return { installationId: match[1]!, secret };
}

function timingSafeEqualHex(a: string | null, b: string): boolean {
  if (a === null || a.length !== b.length) return false;
  const x = enc.encode(a);
  const y = enc.encode(b);
  return crypto.subtle.timingSafeEqual(x, y);
}

export function statusError(status: string): ApiError | null {
  switch (status) {
    case "active":
    case "provisional":
      return null;
    case "reset":
      return new ApiError(401, "credential_reset");
    case "suspended":
      return new ApiError(403, "installation_suspended");
    case "deleted":
      return new ApiError(410, "installation_deleted");
    case "quarantined":
      return new ApiError(401, "installation_quarantined");
    default:
      return new ApiError(401, "unauthenticated");
  }
}

interface InstallationAuthRow {
  id: string;
  status: string;
  class: string | null;
  credential_verifier: string | null;
  pending_verifier: string | null;
  pending_verifier_expires_at: number | null;
  credential_generation: number;
  last_contact_at: number;
  app_transaction_id: string | null;
  fence: string;
}

export async function authenticate(
  rc: RequestContext,
  options: { allowStatuses?: readonly string[] } = {},
): Promise<AuthContext> {
  const bearer = parseBearer(rc.request.headers.get("authorization"));
  if (!bearer) throw new ApiError(401, "unauthenticated");
  const [row] = await readAll<InstallationAuthRow>(rc.ctx, rc.env.DB.prepare(
    `SELECT id, status, class, credential_verifier, pending_verifier, pending_verifier_expires_at,
            credential_generation, last_contact_at, app_transaction_id,
            (SELECT value FROM config WHERE key = 'fence') AS fence
       FROM installations WHERE id = ?`,
  ).bind(bearer.installationId));
  if (!row) throw new ApiError(401, "unauthenticated");
  if (row.fence !== rc.ctx.fence) throw unavailable();
  const presented = await credentialVerifier(bearer.secret);
  const allowed = options.allowStatuses ?? LIVE_STATUSES;

  if (timingSafeEqualHex(row.credential_verifier, presented)) {
    if (!allowed.includes(row.status)) throw statusError(row.status) ?? new ApiError(401, "unauthenticated");
    return toAuth(row, row.credential_generation, row.credential_verifier!);
  }
  const pendingValid = row.pending_verifier !== null &&
    (row.pending_verifier_expires_at ?? 0) > rc.now;
  if (pendingValid && timingSafeEqualHex(row.pending_verifier, presented)) {
    if (!allowed.includes(row.status)) throw statusError(row.status) ?? new ApiError(401, "unauthenticated");
    if (!(LIVE_STATUSES as readonly string[]).includes(row.status)) throw statusError(row.status)!;
    return promote(rc, row, presented);
  }
  throw new ApiError(401, "unauthenticated");
}

function toAuth(row: InstallationAuthRow, generation: number, verifier: string): AuthContext {
  return {
    installationId: row.id,
    generation,
    status: row.status,
    class: row.class,
    verifier,
    lastContactAt: row.last_contact_at,
    appTransactionId: row.app_transaction_id,
  };
}

/** Promotion is journaled (Phase 2 §3.5): after it, the old secret must never
 *  authenticate again, even after a restore. */
async function promote(rc: RequestContext, row: InstallationAuthRow, verifier: string): Promise<AuthContext> {
  const generation = row.credential_generation + 1;
  const subject = `inst:${row.id}`;
  const outcome = await runJournaled(rc.deps, rc.ctx, {
    subject,
    action: "credential_rotated",
    payload: { installationId: row.id, generation },
    credentialGeneration: generation,
  }, (g, [opId]) => [
    rc.env.DB.prepare(
      `UPDATE installations SET credential_verifier = pending_verifier, pending_verifier = NULL,
              pending_verifier_expires_at = NULL, rotation_required_at = NULL,
              credential_generation = credential_generation + 1
        WHERE id = ? AND pending_verifier = ? AND ${g.where}`,
    ).bind(row.id, verifier),
    ...selfRecord(rc.env.DB, g.where, subject, opId!, row.id),
  ], {
    installation: { id: row.id, generation: row.credential_generation, allowedStatuses: LIVE_STATUSES },
    journalFence: rc.journalFence,
  });
  if (!outcome.ok) {
    if (outcome.reason === "subject_busy") throw subjectBusy();
    if (outcome.reason === "installation_changed") throw new ApiError(401, "unauthenticated");
    if (outcome.reason === "fenced" || outcome.reason === "expired") throw guardError(outcome.reason);
    throw unavailable();
  }
  return toAuth(row, generation, verifier);
}

/** After an installation guard wrote nothing: explain why, from a fresh read. */
export async function explainInstallationChange(rc: RequestContext): Promise<ApiError> {
  const auth = rc.auth;
  if (!auth) return unavailable();
  const row = await rc.env.DB.prepare(
    `SELECT status, credential_generation FROM installations WHERE id = ?`,
  ).bind(auth.installationId).first<{ status: string; credential_generation: number }>();
  if (!row) return new ApiError(401, "unauthenticated");
  if (row.credential_generation !== auth.generation) return new ApiError(401, "unauthenticated");
  return statusError(row.status) ?? new ApiError(409, "installation_changed", { retryAfter: 1 });
}
