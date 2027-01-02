// Talking to Apple's push service (#27 §3.5, §3.8, §3.9): the provider token,
// one request, and what its answer means. No database.

import { base64urlEncode } from "../http/auth";
import type { Message } from "./text";

const MINUTE = 60_000;
/** Apple refuses tokens older than an hour, and renewals within 20 minutes. */
export const RENEW_AFTER = 45 * MINUTE;
export const RENEW_NOT_BEFORE = 20 * MINUTE;
const TIMEOUT_MS = 10_000;
export const MAX_PAYLOAD = 4096;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface Keys { backend: string; keyId: string; teamId: string; topic: string; privateKey: string }
export const hostFor = (backend: string) => (backend === "dev" ? "api.sandbox.push.apple.com" : "api.push.apple.com");
/** What an answer about a token depends on besides the token. Not secret. */
export const setupOf = (k: Keys) => `${k.keyId}|${hostFor(k.backend)}|${k.topic}`;

const bytes = (text: string) => new TextEncoder().encode(text);
const unbase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const base64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));

/** The key file's contents. Throws if it isn't a PKCS#8 key. */
function keyData(pem: string): Uint8Array {
  const match = pem.trim().match(/^-----BEGIN PRIVATE KEY-----([\w+/=\s]+)-----END PRIVATE KEY-----$/);
  if (!match) throw new Error("APNS_PRIVATE_KEY is not a PKCS#8 key");
  return unbase64(match[1]!.replace(/\s/g, ""));
}

export async function signProviderToken(k: Keys, now: number): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", keyData(k.privateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (value: unknown) => base64urlEncode(bytes(JSON.stringify(value)));
  const input = `${part({ alg: "ES256", kid: k.keyId })}.${part({ iss: k.teamId, iat: Math.floor(now / 1000) })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, bytes(input));
  return `${input}.${base64urlEncode(new Uint8Array(signature))}`;
}

/** The stored token is encrypted with a key derived from the APNs key, and bound
 *  to where and when it was made, so a copy of the database can't push. */
async function sealing(k: Keys, issuedAt: number) {
  const secret = await crypto.subtle.importKey("raw", keyData(k.privateKey), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: bytes("nextseason apns provider token v1") },
    secret, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { key, additionalData: bytes(JSON.stringify([k.backend, k.keyId, k.teamId, k.topic, issuedAt])) };
}

export async function sealToken(k: Keys, token: string, issuedAt: number): Promise<string> {
  const { key, additionalData } = await sealing(k, issuedAt);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, bytes(token));
  return `${base64(iv)}.${base64(new Uint8Array(data))}`;
}

/** Null if it was made with another key or setup, or is damaged. */
export async function openToken(k: Keys, sealed: string, issuedAt: number): Promise<string | null> {
  const { key, additionalData } = await sealing(k, issuedAt);
  try {
    const [iv, data] = sealed.split(".");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unbase64(iv!), additionalData }, key, unbase64(data!));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

// -------------------------------------------------------------- one request
export interface Push {
  apnsId: string;
  deviceToken: string;
  /** Without one it is a background push, which shows nothing. */
  collapseId: string | null;
  expiresAt: number;
  payload: string;
}

/** The notification's JSON, never over Apple's limit: the longer of title and
 *  body is shortened, by whole characters, until it fits. With nothing left to
 *  shorten, it goes without `seqs`, so this always ends. */
export function payloadFor(message: Message, showID: number, event: { epoch: number; seq: number; seqs?: number[] } | null): string {
  const alert = { title: message.title, body: message.body };
  const size = (text: string) => bytes(JSON.stringify(text)).length;
  for (;;) {
    const json = JSON.stringify({ aps: { alert, sound: "default" }, showID, ...(event ? { event } : {}) });
    if (bytes(json).length <= MAX_PAYLOAD) return json;
    if (alert.title === "" && alert.body === "") {
      if (!event?.seqs) throw new Error("payload_too_large");
      return payloadFor(message, showID, { epoch: event.epoch, seq: event.seq });
    }
    const longer = size(alert.title) >= size(alert.body) ? "title" : "body";
    const all = [...new Intl.Segmenter("en").segment(alert[longer])].map((s) => s.segment);
    alert[longer] = all.slice(0, Math.floor(all.length * 0.8)).join("");
  }
}

/** Wakes the app so that it checks its readiness again (§6). */
export const READINESS_PAYLOAD = JSON.stringify({ aps: { "content-available": 1 }, readiness: true });

/** Shared by everything that replaces an older notification on screen (§3.9). */
export async function collapseId(d: { kind: string; show_id: number; season: number | null; alert_key: string }, eventKey: string): Promise<string> {
  const short = async (text: string) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(text)));
    return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  if (d.kind.startsWith("season_") && ["season_available", "season_new_option", "season_returned"].includes(d.kind)) return `av.${await short(eventKey)}`;
  if (d.kind === "series_ended") return `tv.${d.show_id}.ended`;
  if (d.alert_key.startsWith("g:")) return `tv.${d.show_id}.g${await short(d.alert_key)}`;
  return `tv.${d.show_id}.S${d.season}`;
}

export type Answer =
  | { is: "accepted"; status: 200 }
  /** Apple may have taken it. */
  | { is: "unknown"; status: number | null; reason: string }
  /** Our provider token is too old. */
  | { is: "token_expired"; status: number; reason: string }
  | { is: "token_updates"; status: number; reason: string }
  /** Key, team, topic or host is wrong: nothing we send can work. */
  | { is: "fault"; status: number; reason: string }
  /** The device token stopped being valid at `since`. */
  | { is: "gone"; status: number; reason: string; since: number | null }
  | { is: "bad_token"; status: number; reason: string }
  | { is: "refused"; status: number; reason: string; retryAfterMs: number }
  | { is: "defect"; status: number; reason: string };

/** Sends one notification. Never throws: no answer is an answer too. */
export async function send(fetcher: Fetcher, k: Keys, providerToken: string, push: Push): Promise<Answer> {
  try {
    const response = await fetcher(`https://${hostFor(k.backend)}/3/device/${push.deviceToken}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: `bearer ${providerToken}`, "content-type": "application/json",
        "apns-topic": k.topic, "apns-push-type": push.collapseId === null ? "background" : "alert", "apns-priority": push.collapseId === null ? "5" : "10", "apns-id": push.apnsId,
        "apns-expiration": String(Math.floor(push.expiresAt / 1000)), ...(push.collapseId === null ? {} : { "apns-collapse-id": push.collapseId }),
      },
      body: push.payload,
    });
    const sameId = response.headers.get("apns-id")?.toLowerCase() === push.apnsId.toLowerCase();
    if (response.status === 200) {
      await response.body?.cancel();
      return sameId ? { is: "accepted", status: 200 } : { is: "unknown", status: 200, reason: "other_apns_id" };
    }
    return classify(response.status, sameId, await readSmall(response), response.headers.get("retry-after"));
  } catch (error) {
    return { is: "unknown", status: null, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "no_answer" };
  }
}

/** Apple's error bodies are tiny. Anything else isn't from Apple. */
async function readSmall(response: Response): Promise<{ reason?: unknown; timestamp?: unknown }> {
  if (Number(response.headers.get("content-length") ?? 0) > 2000) {
    await response.body?.cancel();
    return {};
  }
  const reader = response.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > 2000) {
      await reader.cancel();
      return {};
    }
  }
  try {
    const body: unknown = JSON.parse(text);
    return body !== null && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

/** §3.5: the first match wins. */
function classify(status: number, sameId: boolean, body: { reason?: unknown; timestamp?: unknown }, retryAfter: string | null): Answer {
  const reason = typeof body.reason === "string" && /^[A-Za-z]{1,40}$/.test(body.reason) ? body.reason : null;
  if (!sameId || reason === null) return { is: "unknown", status, reason: "unreadable" };
  if (reason === "ExpiredProviderToken") return { is: "token_expired", status, reason };
  if (reason === "TooManyProviderTokenUpdates") return { is: "token_updates", status, reason };
  if (status === 403 || ["BadTopic", "MissingTopic", "TopicDisallowed"].includes(reason)) return { is: "fault", status, reason };
  if (status === 410) {
    return { is: "gone", status, reason, since: typeof body.timestamp === "number" && Number.isFinite(body.timestamp) ? body.timestamp : null };
  }
  if (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return { is: "bad_token", status, reason };
  if (status >= 500 || status === 429) {
    const seconds = retryAfter !== null && /^\d{1,6}$/.test(retryAfter) ? Math.min(Number(retryAfter), 86_400) : 0;
    return { is: "refused", status, reason, retryAfterMs: seconds * 1000 };
  }
  return { is: "defect", status, reason };
}
