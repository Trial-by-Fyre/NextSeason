// POST /v1/entitlements/evidence (spec §4.1, Phase 2 §5.1). Evidence is a hint,
// never status: status comes from Apple lookups and notifications. Apple facts
// merge whatever the revision; installation-specific changes happen only in a
// batch guarded by `evidence_revision` (F5).

import { NOW_MS } from "../db/sql";
import { sha256Hex } from "../http/auth";
import { parseJson } from "../http/body";
import { requireAuth, type RequestContext } from "../http/context";
import { ApiError, badRequest, guardError, json, subjectBusy, unavailable } from "../http/errors";
import { reserveVerifications } from "../identity/verifications";
import { installationGuard, commit } from "../security/live";
import { emptyFacts, type FactSet } from "./facts";
import { admissionStatements, noConflictingAccountSql, unlinkOtherAccounts, type AdmissionRequest } from "./links";
import { lookupDoneStatement, lookupStatus } from "./lookup";
import { mergeFactsBatch } from "./merge";
import { computePlan } from "./plan";
import { EvidenceInvalid, PLUS_PRODUCTS, VerificationUnavailable, type VerifiedAppTransaction } from "./storekit";

const MAX_ITEM = 16 * 1024;

export function parseRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw badRequest("evidenceRevision");
  return value;
}

export async function verifyAppTransaction(rc: RequestContext, jws: unknown): Promise<VerifiedAppTransaction> {
  if (typeof jws !== "string" || jws.length === 0 || jws.length > MAX_ITEM) throw badRequest("appTransactionJWS");
  try {
    return await rc.services.storekit.appTransaction(jws);
  } catch (error) {
    throw mapVerification(error);
  }
}

export function mapVerification(error: unknown): ApiError {
  if (error instanceof EvidenceInvalid) return new ApiError(400, "evidence_invalid");
  if (error instanceof VerificationUnavailable) return new ApiError(503, "apple_unavailable", { retryAfter: 300 });
  return unavailable();
}

/**
 * The installation batch shared by evidence and claims (F5): set the
 * revision, then the given statements, guarded by revision and request hash.
 * Throws 409 stale_revision when a newer request has already won.
 */
export async function revisionGuardedCommit(
  rc: RequestContext,
  revision: number,
  requestHash: string,
  build: (where: string) => D1PreparedStatement[],
): Promise<void> {
  const auth = requireAuth(rc);
  const db = rc.env.DB;
  try {
    await commit(rc, (g) => [
      db.prepare(
        `UPDATE installations SET evidence_revision = ?2, evidence_request_hash = ?3 WHERE id = ?1 AND ${g.where}`,
      ).bind(auth.installationId, revision, requestHash),
      ...build(g.where),
    ], installationGuard(rc, {
      extraWhere: "(evidence_revision < ? OR (evidence_revision = ? AND evidence_request_hash = ?))",
      extraParams: [revision, revision, requestHash],
    }));
  } catch (error) {
    if (error instanceof ApiError && error.code === "installation_changed") {
      const row = await db.prepare(`SELECT evidence_revision FROM installations WHERE id = ?`)
        .bind(auth.installationId).first<{ evidence_revision: number }>();
      throw new ApiError(409, "stale_revision", { currentEvidenceRevision: row?.evidence_revision ?? 0 });
    }
    throw error;
  }
}

export async function handleEvidence(rc: RequestContext): Promise<Response> {
  const auth = requireAuth(rc);
  const body = parseJson(rc);
  const revision = parseRevision(body.evidenceRevision);
  const complete = body.complete === true;
  const list = body.transactionJWS ?? [];
  if (!Array.isArray(list) || list.length > 5 || list.some((j) => typeof j !== "string" || j.length === 0 || j.length > MAX_ITEM)) {
    throw badRequest("transactionJWS");
  }
  const requestHash = await sha256Hex(rc.bodyText ?? "");
  // Reserve every verification this request can make before verifying (F12):
  // the AppTransaction, each transaction, and two per status item later.
  await reserveVerifications(rc, 1 + list.length);
  const app = await verifyAppTransaction(rc, body.appTransactionJWS);
  const facts: FactSet = emptyFacts();
  try {
    for (const jws of list as string[]) {
      const tx = await rc.services.storekit.transaction(jws);
      if (tx.appTransactionId !== null && tx.appTransactionId !== app.appTransactionId) throw new EvidenceInvalid("mismatch");
      if (!PLUS_PRODUCTS.has(tx.productId)) continue; // tips: ignored, not errors
      facts.transactions.push({ ...tx, reversal: false });
    }
  } catch (error) {
    throw mapVerification(error);
  }
  const otids = [...new Set(facts.transactions.map((t) => t.originalTransactionId))].slice(0, 5);

  // Current status through the coalesced lookup (§5.2).
  let pendingVerification = false;
  const done: { otid: string; owner: string }[] = [];
  for (const otid of otids) {
    const result = await lookupStatus({
      env: rc.env, services: rc.services, ctx: rc.ctx,
      verificationsHourly: rc.flags.verificationsHourly, statusHourly: statusBudget(rc),
    }, otid);
    if (result.kind === "fetched") {
      facts.transactions.push(...result.facts.transactions);
      facts.renewals.push(...result.facts.renewals);
      facts.statuses.push(...result.facts.statuses);
      done.push({ otid, owner: result.leaseOwner });
    } else if (result.kind === "unavailable") {
      pendingVerification = true;
    }
  }

  // Facts merge (any revision).
  if (facts.transactions.length > 0 || done.length > 0) {
    const merged = await mergeFactsBatch(
      { db: rc.env.DB, journal: rc.env.JOURNAL, backend: rc.env.BACKEND }, rc.ctx, rc.journalFence, facts,
      { before: (g) => done.flatMap((d) => lookupDoneStatement(rc.env.DB, g, d.otid, d.owner)) },
    );
    if (!merged.ok) {
      if (merged.reason === "subject_busy") throw subjectBusy();
      throw merged.reason === "fenced" || merged.reason === "expired" ? guardError(merged.reason) : unavailable();
    }
  }

  // Q2: Apple's own signed transaction info (from the device, a lookup or a
  // notification, persisted on sub_transactions) must not bind a submitted
  // subscription to a different Apple Account. Apple's facts are merged above
  // either way; only this installation's links are refused.
  if (otids.length > 0) {
    const conflict = await rc.env.DB.prepare(
      `SELECT 1 AS x FROM json_each(?1) o WHERE NOT ${noConflictingAccountSql("o.value", "?2")} LIMIT 1`,
    ).bind(JSON.stringify(otids), app.appTransactionId).first();
    if (conflict) throw new ApiError(400, "evidence_invalid");
  }

  // Installation-specific changes, guarded by the evidence revision (F5).
  // Whether this installation's Apple Account allows linking is decided
  // inside the batch (H2): a partial submission links only while the
  // installation's account is still this AppTransaction's.
  const claim = await rc.env.DB.prepare(
    `SELECT id FROM complimentary_claims WHERE backend = ? AND app_transaction_id = ? AND status = 'approved' AND revoked_at IS NULL`,
  ).bind(rc.env.BACKEND, app.appTransactionId).first<{ id: string }>();
  const admissions: AdmissionRequest[] = [
    ...otids.map((otid) => ({ kind: "subscription" as const, entitlementId: otid, installationId: auth.installationId, appTransactionId: app.appTransactionId })),
    ...(claim ? [{ kind: "complimentary" as const, entitlementId: claim.id, installationId: auth.installationId, appTransactionId: app.appTransactionId }] : []),
  ];
  const db = rc.env.DB;
  await revisionGuardedCommit(rc, revision, requestHash, (where) => [
    ...(complete ? [
      ...unlinkOtherAccounts(db, where, auth.installationId, app.appTransactionId),
      db.prepare(`UPDATE installations SET app_transaction_id = ? WHERE id = ? AND ${where}`).bind(app.appTransactionId, auth.installationId),
    ] : []),
    ...admissions.flatMap((a) => admissionStatements(db, where, a)),
    db.prepare(
      `UPDATE installations SET projection_token = lower(hex(randomblob(16))), projection_due_at = ${NOW_MS}
        WHERE id = ? AND ${where}`,
    ).bind(auth.installationId),
  ]);

  const { result, inputs } = await computePlan(db, auth.installationId, rc.now, rc.flags.restoreRefreshUntil);
  const { results: pending } = await db.prepare(
    `SELECT entitlement_kind AS kind FROM pending_links WHERE installation_id = ?`,
  ).bind(auth.installationId).all<{ kind: string }>();
  const links = [
    ...inputs.links.map((l) => ({ kind: l.kind, state: l.state })),
    ...pending.map((p) => ({ kind: p.kind, state: "pending" })),
  ];
  if (pendingVerification && result.plan !== "plus") {
    return json(202, { effectivePlan: result.plan, planReason: "pending_verification", links });
  }
  return json(200, { effectivePlan: result.plan, planReason: result.reason, links });
}

export function statusBudget(rc: RequestContext): number {
  return rc.env.BACKEND === "prod" ? rc.flags.appleStatusHourly : Math.max(1, Math.floor(rc.flags.appleStatusHourly / 10));
}
