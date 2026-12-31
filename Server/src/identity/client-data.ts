// clientData parsing (spec §2.4 step 2): JCS re-serialization must byte-match,
// and `env` must equal this backend. Every field is a string or a small
// integer, so sorted-key compact JSON equals RFC 8785 JCS.

import { badRequest } from "../http/errors";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export interface ClientData {
  challenge: string;
  challengeId: string;
  credentialVerifier: string;
  env: string;
  purpose: "register" | "upgrade";
  v: number;
  installationId?: string;
}

export function parseClientData(text: unknown, backend: string, purpose: "register" | "upgrade"): ClientData {
  if (typeof text !== "string" || text.length === 0 || new TextEncoder().encode(text).length > 1024) {
    throw badRequest("clientData");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest("clientData");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw badRequest("clientData");
  if (canonicalJson(value) !== text) throw badRequest("clientData not canonical");
  const d = value as Record<string, unknown>;
  const allowed = purpose === "register"
    ? ["challenge", "challengeId", "credentialVerifier", "env", "purpose", "v"]
    : ["challenge", "challengeId", "credentialVerifier", "env", "installationId", "purpose", "v"];
  const keys = Object.keys(d).sort();
  if (keys.length !== allowed.length || keys.some((k, i) => k !== allowed[i])) throw badRequest("clientData fields");
  if (d.v !== 1 || d.purpose !== purpose) throw badRequest("clientData purpose");
  if (d.env !== backend) throw badRequest("clientData env");
  for (const k of allowed) if (k !== "v" && typeof d[k] !== "string") throw badRequest("clientData types");
  return d as unknown as ClientData;
}
