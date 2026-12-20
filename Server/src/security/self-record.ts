// Every catalog effect records itself (Phase 2 §4.1, §13): applying an
// operation a second time changes these fields even when nothing else changes,
// so the restore drill can detect it.

import { NOW_MS } from "../db/sql";

export function selfRecord(
  db: D1Database,
  where: string,
  subject: string,
  opId: string,
  rows: { installationId?: string; claimId?: string } | string = {},
): D1PreparedStatement[] {
  const target = typeof rows === "string" ? { installationId: rows } : rows;
  const statements = [
    db.prepare(
      `INSERT INTO security_effects (subject, op_id, at) SELECT ?1, ?2, ${NOW_MS} WHERE ${where}
       ON CONFLICT (subject) DO UPDATE SET op_id = excluded.op_id, at = excluded.at`,
    ).bind(subject, opId),
  ];
  if (target.installationId) {
    statements.push(db.prepare(
      `UPDATE installations SET last_security_op = ?, security_changed_at = ${NOW_MS}
        WHERE id = ? AND ${where}`,
    ).bind(opId, target.installationId));
  }
  if (target.claimId) {
    statements.push(db.prepare(
      `UPDATE complimentary_claims SET last_security_op = ?, security_changed_at = ${NOW_MS}
        WHERE id = ? AND ${where}`,
    ).bind(opId, target.claimId));
  }
  return statements;
}
