// The only logger the backend may use (spec §3.4). It writes structured JSON
// and keeps only allowlisted fields. Everything else is dropped, and values
// that look like secrets are redacted even in allowlisted fields.

const allowedFields = new Set([
  "stage", "key", "severity", "code", "count", "kind", "queue", "attempt",
  "backend", "ms", "outcome", "reason", "state", "provider", "job", "step",
  "installationHash", "status",
  // Counts and window bounds for history recovery (numbers only).
  "pages", "fetched", "applied", "recorded", "duplicate", "invalid", "windowStart", "windowEnd",
  // Provider runs (#26): counts only.
  "requests", "events", "calendar", "checked", "lookups", "removed", "used",
  // Push runs (#27): counts only.
  "sent", "accepted", "ambiguous", "refused", "suppressed", "expired", "reminders", "background",
]);

const secretPatterns: RegExp[] = [
  /nsc_[A-Za-z0-9-]+\.[A-Za-z0-9_-]+/g,                       // installation credential
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,        // JWS / JWT
  /\b[0-9a-f]{32,}\b/gi,                                      // APNs tokens (64–200 hex), hashes, verifiers
  /[A-Za-z0-9_+/-]{40,}={0,2}/g,                              // raw secrets, base64 blobs (receipts, keys)
  /Bearer\s+\S+/gi,
];

export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const pattern of secretPatterns) out = out.replace(pattern, "[redacted]");
    return out.length > 200 ? out.slice(0, 200) + "…" : out;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return "[dropped]";
}

export function sanitize(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (allowedFields.has(k)) out[k] = redact(v);
  }
  return out;
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...sanitize(fields) }));
}

/** Error codes only: messages can carry payloads. */
export function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code.slice(0, 64);
  }
  if (error instanceof Error) return error.name.slice(0, 64);
  return "unknown";
}
