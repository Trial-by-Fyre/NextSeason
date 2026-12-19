// APNs token versions (design §2.4, ChatGPT criterion b). A random 128-bit
// value per registration, move or re-registration. Compared only for
// equality, so it can't repeat after any restore, inside or outside the
// runbook. #27 must never order versions.

export function newTokenVersion(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The only comparison the delivery path may make (spec §6.2). */
export function sameTokenVersion(sent: string, current: string | null | undefined): boolean {
  return current !== null && current !== undefined && sent === current;
}

/** Statement for #27: disables only the version that was sent. */
export function disableTokenVersionStatement(db: D1Database, where: string, installationId: string, sentVersion: string) {
  return db.prepare(
    `UPDATE apns_tokens SET disabled_version = token_version
      WHERE installation_id = ? AND token_version = ? AND ${where}`,
  ).bind(installationId, sentVersion);
}
