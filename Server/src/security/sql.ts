// Statement builders shared by catalog effects, evidence, the projection and
// lifecycle jobs (Phase 2 §4.1 "monitoring off in the same batch", §6.6).

import { NOW_MS } from "../db/sql";

export const RANDOM_TOKEN = "lower(hex(randomblob(16)))";
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Marks installations' projections due with a fresh token (§6.6). `idsSql`
 *  is a subquery or list of IDs; `params` are bound into it. */
export function bumpProjection(db: D1Database, where: string, idsSql: string, ...params: unknown[]) {
  return db.prepare(
    `UPDATE installations SET projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS}
      WHERE id IN (${idsSql}) AND status <> 'deleted' AND ${where}`,
  ).bind(...params);
}

/** Removes an installation's monitoring immediately (§4.1): every effective
 *  association turns off and is flagged for fresh state; the projection and
 *  the readiness push are due. */
export function monitoringOff(db: D1Database, where: string, installationId: string): D1PreparedStatement[] {
  return [
    db.prepare(
      `UPDATE watchlist_associations SET needs_fresh_state = 1, effective_monitoring = 0, monitored_since = NULL
        WHERE installation_id = ? AND effective_monitoring = 1 AND ${where}`,
    ).bind(installationId),
    db.prepare(
      `UPDATE installations SET projection_token = ${RANDOM_TOKEN}, projection_due_at = ${NOW_MS},
              readiness_push_due_at = ${NOW_MS}
        WHERE id = ? AND ${where}`,
    ).bind(installationId),
  ];
}

/** Other installations sharing any entitlement with this one: a slot or a
 *  link changed for them (§6.6). Must run before this installation's links go. */
export function bumpSharers(db: D1Database, where: string, installationId: string) {
  return bumpProjection(db, where,
    `SELECT l2.installation_id FROM entitlement_links l1
       JOIN entitlement_links l2 ON l2.entitlement_kind = l1.entitlement_kind
        AND l2.entitlement_id = l1.entitlement_id AND l2.installation_id <> l1.installation_id
      WHERE l1.installation_id = ?
     UNION SELECT p.installation_id FROM entitlement_links l1
       JOIN pending_links p ON p.entitlement_kind = l1.entitlement_kind
        AND p.entitlement_id = l1.entitlement_id AND p.installation_id <> l1.installation_id
      WHERE l1.installation_id = ?`,
    installationId, installationId);
}

/** Suspended and reset installations keep their links, displaced (D25-2). */
export function displaceLinks(db: D1Database, where: string, installationId: string): D1PreparedStatement[] {
  return [
    bumpSharers(db, where, installationId),
    db.prepare(
      `UPDATE entitlement_links SET state = 'displaced'
        WHERE installation_id = ? AND state = 'effective' AND ${where}`,
    ).bind(installationId),
  ];
}

/** Ends waiting alerts without sending them. Once a try may have reached Apple
 *  the alert can't end as "never sent" (#27 §3.1). */
export function endPending(db: D1Database, where: string, reason: string, which = "1", ...params: unknown[]) {
  if (!/^[a-z_]+$/.test(reason)) throw new Error("bad reason");
  return db.prepare(
    `UPDATE deliveries SET state = CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'suppressed' END,
            reason = '${reason}', updated_at = ${NOW_MS}
      WHERE state = 'pending' AND ${which} AND ${where}`,
  ).bind(...params);
}

/**
 * Every private table with an installation-ID column (§3.6). The
 * completeness test (P2-46) compares this list with sqlite_master, so a table
 * added later fails until it joins here.
 */
export const INSTALLATION_ROW_TABLES = {
  delete: ["apns_tokens", "season_push_history", "watchlist_associations", "entitlement_links", "pending_links", "deliveries", "challenges"],
  nullify: [
    ["complimentary_claims", "installation_id"],
    ["link_displacements", "displaced_installation_id"],
    ["link_displacements", "admitted_installation_id"],
  ],
} as const;

/** Deletes or detaches every row that refers to the installation (§3.6). */
export function deleteInstallationRows(db: D1Database, where: string, installationId: string): D1PreparedStatement[] {
  return [
    bumpSharers(db, where, installationId),
    ...INSTALLATION_ROW_TABLES.delete.map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE installation_id = ? AND ${where}`).bind(installationId)),
    ...INSTALLATION_ROW_TABLES.nullify.map(([table, column]) =>
      db.prepare(`UPDATE ${table} SET ${column} = NULL WHERE ${column} = ? AND ${where}`).bind(installationId)),
  ];
}
