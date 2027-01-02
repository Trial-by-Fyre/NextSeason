// APNs tokens (spec §6.1, Phase 2 §7, F1, R1). Removals are journaled
// `token_removed` operations: a withdrawn, replaced or moved token can never
// come back after a restore. One PUT may journal two removals (its own old
// token and the incoming token's previous holder), atomically, conditioned on
// exactly the rows read before the batch.

import { NOW_MS } from "./db/sql";
import { sha256Hex } from "./http/auth";
import { parseJson } from "./http/body";
import { requireAuth, type RequestContext } from "./http/context";
import { ApiError, badRequest, json } from "./http/errors";
import { newTokenVersion } from "./tokens";
import { commit, installationGuard, runLiveOps, type LiveOp } from "./security/live";
import { RANDOM_TOKEN } from "./security/sql";

const USABLE = new Set(["authorized", "provisional", "ephemeral"]);
const WITHDRAWN = new Set(["denied", "notDetermined"]);

interface TokenRow {
  installation_id: string;
  token_hash: string;
  token_version: string;
  disabled_version: string | null;
}

async function readRows(db: D1Database, installationId: string, tokenHash: string | null) {
  const { results } = await db.prepare(
    `SELECT installation_id, token_hash, token_version, disabled_version FROM apns_tokens
      WHERE installation_id = ?1 OR token_hash = ?2`,
  ).bind(installationId, tokenHash).all<TokenRow>();
  return {
    own: results.find((r) => r.installation_id === installationId) ?? null,
    holder: tokenHash ? results.find((r) => r.token_hash === tokenHash && r.installation_id !== installationId) ?? null : null,
  };
}

/** Preconditions inside the installation guard: if any row changed since it
 *  was read, the guard writes nothing, so nothing commits (R1). */
function preconditions(installationId: string, tokenHash: string | null, own: TokenRow | null, holder: TokenRow | null) {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (own) {
    parts.push(`EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ? AND token_hash = ? AND token_version = ?)`);
    params.push(installationId, own.token_hash, own.token_version);
  } else {
    parts.push(`NOT EXISTS (SELECT 1 FROM apns_tokens WHERE installation_id = ?)`);
    params.push(installationId);
  }
  if (tokenHash) {
    if (holder) {
      parts.push(`EXISTS (SELECT 1 FROM apns_tokens WHERE token_hash = ? AND installation_id = ? AND token_version = ?)`);
      params.push(tokenHash, holder.installation_id, holder.token_version);
    } else {
      parts.push(`NOT EXISTS (SELECT 1 FROM apns_tokens WHERE token_hash = ? AND installation_id <> ?)`);
      params.push(tokenHash, installationId);
    }
  }
  return { extraWhere: parts.join(" AND "), extraParams: params };
}

const removal = (row: TokenRow, moved: boolean): LiveOp => ({
  subject: `inst:${row.installation_id}`,
  action: "token_removed",
  payload: { installationId: row.installation_id, tokenHash: row.token_hash, tokenVersion: row.token_version, moved },
});

async function withRetry<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "installation_changed") throw error;
  }
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof ApiError && error.code === "installation_changed") {
      throw new ApiError(409, "token_conflict", { retryAfter: 2 });
    }
    throw error;
  }
}

export async function handleTokenPut(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const body = parseJson(rc);
  const status = body.authorizationStatus;
  if (typeof status !== "string" || (!USABLE.has(status) && !WITHDRAWN.has(status))) throw badRequest("authorizationStatus");
  if (WITHDRAWN.has(status)) {
    await removeOwn(rc);
    return json(200, { state: "not_authorized", fingerprint: null });
  }
  const token = body.token;
  if (typeof token !== "string" || !/^[0-9a-fA-F]{64,200}$/.test(token) || token.length % 2 !== 0) throw badRequest("token");
  const raw = token.toLowerCase();
  const tokenHash = await sha256Hex(raw);
  const db = rc.env.DB;

  await withRetry(async () => {
    const { own, holder } = await readRows(db, auth.installationId, tokenHash);
    const guard = installationGuard(rc, preconditions(auth.installationId, tokenHash, own, holder));
    const sameUsable = own?.token_hash === tokenHash && own.disabled_version !== own.token_version;
    if (sameUsable) {
      await commit(rc, (g) => [
        db.prepare(`UPDATE apns_tokens SET authorization_status = ?, registration_id = ${RANDOM_TOKEN}, updated_at = ${NOW_MS} WHERE installation_id = ? AND ${g.where}`)
          .bind(status, auth.installationId),
        db.prepare(`UPDATE installations SET token_unusable_since = NULL WHERE id = ? AND ${g.where}`).bind(auth.installationId),
      ], guard);
      return;
    }
    const version = newTokenVersion();
    const store = (where: string) => [
      db.prepare(
        `INSERT INTO apns_tokens (installation_id, token, token_hash, token_version, authorization_status, updated_at, registration_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ${NOW_MS}, ${RANDOM_TOKEN} WHERE ${where}
         ON CONFLICT (installation_id) DO UPDATE SET token = excluded.token, token_hash = excluded.token_hash,
           token_version = excluded.token_version, authorization_status = excluded.authorization_status,
           updated_at = excluded.updated_at, disabled_version = NULL, registration_id = excluded.registration_id`,
      ).bind(auth.installationId, raw, tokenHash, version, status),
      db.prepare(`UPDATE installations SET token_unusable_since = NULL WHERE id = ? AND ${where}`).bind(auth.installationId),
    ];
    const ops: LiveOp[] = [];
    // Replacing this installation's own different token (a re-grant of the
    // same disabled token just gets a new version: nothing is withdrawn).
    if (own && own.token_hash !== tokenHash) ops.push(removal(own, false));
    if (holder) ops.push(removal(holder, true));
    if (ops.length === 0) {
      await commit(rc, (g) => store(g.where), guard); // first registration: not journaled (§4.2)
    } else {
      await runLiveOps(rc, ops, (g) => store(g.where), guard);
    }
  });
  return json(200, { state: "usable", fingerprint: tokenHash.slice(0, 8) });
}

async function removeOwn(rc: RequestContext): Promise<void> {
  const auth = requireAuth(rc);
  await withRetry(async () => {
    const { own } = await readRows(rc.env.DB, auth.installationId, null);
    if (!own) return;
    await runLiveOps(rc, [removal(own, false)], () => [],
      installationGuard(rc, preconditions(auth.installationId, null, own, null)));
  });
}

export async function handleTokenDelete(rc: RequestContext): Promise<Response> {
  await removeOwn(rc);
  return json(204, null);
}
