// Recording what became of a try (#27 §3.2a, §3.5, §3.6). One function serves
// current, late and recovered outcomes, so they can't differ.
//
// An outcome is current while the delivery is still submitting that very try.
// Otherwise it is late: it completes its own attempt row, and only an
// acceptance changes the delivery.

import { NOW_MS } from "../db/sql";
import type { Answer } from "./apns";
import { dateTold, reminded } from "./reminder";
import { DATE_KINDS } from "./rules";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RETRIES = [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];
export const EXTRA_TRY_AFTER = 5 * MINUTE;
/** How long a registration that fails for an unclear reason is left alone. */
export const TOKEN_WAIT = HOUR;

export interface Try { attemptId: string; deliveryId: string; installationId: string; registrationId: string; setup: string }
/** What gets recorded. `not_sent_again`: our own fault, so it costs no try. */
export type Outcome = Exclude<Answer, { is: "token_expired" | "token_updates" | "fault" }> | { is: "put_back"; status: number | null; reason: string };

const inKinds = `('${DATE_KINDS.join("','")}')`;

/** What a later request to the same registration showed. Rows are written before
 *  each request, so their order is the order of the requests, however late the
 *  answers come. `attempt` is the SQL for the earlier attempt's ID. */
const laterOne = (attempt: string, outcomes: string) => `EXISTS (SELECT 1 FROM delivery_attempts o JOIN delivery_attempts n
  ON n.registration_id = o.registration_id AND n.rowid > o.rowid WHERE o.id = ${attempt} AND n.outcome IN (${outcomes}))`;
export const acceptedSince = (attempt: string) => laterOne(attempt, "'accepted'");

/** An unclear try (`attempt`: SQL for its ID) to a token that then proved dead. */
export const diedSince = (attempt: string) => laterOne(attempt, "'token_bad'");

/** What the tries that Apple accepted were about (#28 §4.4). The phone drops its
 *  own alert for good when it hears of this, so it only ever grows. */
const COVERED = `covered_seqs = (SELECT json_group_array(DISTINCT value) FROM (SELECT value FROM json_each(deliveries.covered_seqs)
  UNION ALL SELECT n.value FROM delivery_attempts a, json_each(a.named_seqs) n WHERE a.id = ?2))`;

/**
 * `mayDisable`: bad tokens may be disabled now. Without that, or without proof
 * that our setup works, a bad token only makes its registration wait.
 */
export function outcomeStatements(db: D1Database, where: string, t: Try, outcome: Outcome, mayDisable: boolean): D1PreparedStatement[] {
  const current = `EXISTS (SELECT 1 FROM deliveries WHERE id = ?1 AND state = 'submitting' AND attempt_id = ?2)`;
  const open = `EXISTS (SELECT 1 FROM delivery_attempts WHERE id = ?2 AND (outcome IS NULL OR outcome = 'unknown'))`;
  const ids = [t.deliveryId, t.attemptId] as const;
  // --- The try itself. An acceptance for another installation shows that key,
  //     host and topic are right, so the token is at fault.
  const proven = `EXISTS (SELECT 1 FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
    WHERE a.setup = ?3 AND a.outcome = 'accepted' AND a.finished_at > ${NOW_MS} - ${24 * HOUR} AND d.installation_id <> ?4)`;
  const word = {
    accepted: "'accepted'", unknown: "'unknown'", refused: "'refused'", defect: "'rejected'", gone: `CASE WHEN ${acceptedSince("?2")} THEN 'token_unclear' ELSE 'token_bad' END`,
    put_back: "'not_sent_again'", bad_token: mayDisable ? `CASE WHEN ${proven} AND NOT ${acceptedSince("?2")} THEN 'token_bad' ELSE 'token_unclear' END` : "'token_unclear'",
  }[outcome.is];
  const out: D1PreparedStatement[] = [];

  // --- History first, while the delivery still shows whether this is current.
  //     It follows the association the delivery was made for, so a show that
  //     was removed, or saved again, gets none.
  if (outcome.is === "accepted" || outcome.is === "unknown") {
    const applies = outcome.is === "accepted" ? `${open} AND d.state <> 'apns_accepted'` : current;
    out.push(db.prepare(
      `INSERT INTO season_push_history (installation_id, show_id, season, last_seq, last_date, last_certain, date_alert_at)
       SELECT d.installation_id, d.show_id, d.season, d.event_seq, json_extract(e.payload_json, '$.premiereDate'), ?3,
              CASE WHEN json_extract(e.payload_json, '$.premiereDate') IS NOT NULL THEN ${NOW_MS} END
         FROM deliveries d JOIN events e ON e.seq = d.event_seq
         JOIN watchlist_associations a ON a.installation_id = d.installation_id AND a.show_id = d.show_id AND a.tracking_id = d.tracking_id
        WHERE d.id = ?1 AND d.season IS NOT NULL AND d.kind IN ${inKinds} AND ${applies} AND ${where}
       ON CONFLICT (installation_id, show_id, season) DO UPDATE SET
         last_date = excluded.last_date,
         last_certain = CASE WHEN last_seq = excluded.last_seq THEN MAX(last_certain, excluded.last_certain) ELSE excluded.last_certain END,
         date_alert_at = CASE WHEN last_seq = excluded.last_seq THEN date_alert_at ELSE COALESCE(excluded.date_alert_at, date_alert_at) END,
         last_seq = excluded.last_seq
       WHERE excluded.last_seq >= last_seq`,
    ).bind(...ids, outcome.is === "accepted" ? 1 : 0), dateTold(db, where, t.deliveryId, inKinds), reminded(db, where, ...ids, applies));
  }
  out.push(db.prepare(
    `UPDATE delivery_attempts SET outcome = ${word.replaceAll("?3", "?5").replaceAll("?4", "?6")}, finished_at = ${NOW_MS}, status_code = ?3, reason = ?4
      WHERE id = ?2 AND delivery_id = ?1 AND (outcome IS NULL OR (outcome = 'unknown' AND '${outcome.is}' <> 'unknown')) AND ${where}`,
  ).bind(...ids, outcome.status, "reason" in outcome ? outcome.reason : null, ...(word.includes("?3") ? [t.setup, t.installationId] : [])));

  // --- The delivery.
  const change = (set: string, condition: string, ...params: unknown[]) => db.prepare(
    `UPDATE deliveries SET ${set}, updated_at = ${NOW_MS} WHERE id = ?1 AND ${condition} AND ${where}`).bind(...ids, ...params);
  const isCurrent = `state = 'submitting' AND attempt_id = ?2`;
  const final = (state: string) => `state = CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE '${state}' END`;
  const counted = `counted_at = COALESCE(counted_at, ${NOW_MS})`;
  switch (outcome.is) {
    case "accepted":
      // Also when another try was accepted before: this one may have named more.
      out.push(change(`state = 'apns_accepted', reason = NULL, ${counted}, ${COVERED}`, `EXISTS (SELECT 1 FROM delivery_attempts WHERE id = ?2 AND delivery_id = ?1 AND outcome = 'accepted')`));
      break;
    case "unknown":
      // One more try after the first, none after the second.
      out.push(change(`state = CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'pending' END, ambiguous = ambiguous + 1, ${counted},
        reason = ?3, due_at = ${NOW_MS} + ${EXTRA_TRY_AFTER}`, isCurrent, outcome.reason));
      break;
    case "refused":
      out.push(change(
        `state = CASE WHEN premiere = 0 AND refusals >= ${RETRIES.length} THEN CASE WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'apns_rejected' END
                 ELSE 'pending' END, reason = ?3,
         due_at = MIN(MAX(expires_at, ${NOW_MS}), ${NOW_MS} + MAX(?4, CASE WHEN premiere = 1 THEN ${RETRIES[0]}
           ELSE CASE refusals ${RETRIES.map((ms, n) => `WHEN ${n} THEN ${ms}`).join(" ")} ELSE 0 END END)), refusals = refusals + 1`,
        isCurrent, outcome.reason, outcome.retryAfterMs));
      break;
    case "put_back":
      out.push(change(`state = 'pending', reason = ?3`, isCurrent, outcome.reason));
      break;
    case "defect":
      out.push(change(`${final("apns_rejected")}, reason = ?3`, isCurrent, outcome.reason));
      break;
    case "gone":
    case "bad_token": {
      const bad = `(SELECT outcome FROM delivery_attempts WHERE id = ?2) = 'token_bad'`;
      out.push(
        change(`state = CASE WHEN NOT ${bad} THEN 'pending' WHEN ambiguous > 0 THEN 'apns_ambiguous' ELSE 'apns_rejected' END,
          reason = ?3`, isCurrent, outcome.reason),
        // The wait belongs to the registration, not to the alert, so a corrected
        // setup or a new registration ends it at once.
        // Until Apple accepts a push to it, or the app registers again, the phone
        // is told to rely on its local alerts.
        db.prepare(
          `UPDATE apns_tokens SET failing_registration_id = registration_id, failing_setup = ?3,
                  retry_at = CASE WHEN (SELECT outcome FROM delivery_attempts WHERE id = ?4) = 'token_bad' THEN NULL ELSE ${NOW_MS} + ${TOKEN_WAIT} END
            WHERE installation_id = ?1 AND registration_id = ?2 AND NOT ${acceptedSince("?4")} AND ${where}`,
        ).bind(t.installationId, t.registrationId, t.setup, t.attemptId),
      );
      break;
    }
  }
  if (outcome.is === "accepted") {
    out.push(db.prepare(
      `UPDATE apns_tokens SET failing_registration_id = NULL, failing_setup = NULL, retry_at = NULL
        WHERE installation_id = ?1 AND registration_id = ?2 AND failing_registration_id IS NOT NULL
          AND NOT ${laterOne("?3", "'token_bad','token_unclear'")} AND ${where}`,
    ).bind(t.installationId, t.registrationId, t.attemptId));
  }
  return out;
}
