// App Store Server API client (Phase 2 §5.2). Only two endpoints are used:
// Get All Subscription Statuses and Get Notification History. Requests are
// signed with a small ES256 JWT built with WebCrypto (not the library's API
// client, which pulls in jsonwebtoken and Node crypto). Responses are only
// trusted after SignedDataVerifier checks each embedded JWS.

import type { Env } from "../env";

export interface StatusItem {
  originalTransactionId: string;
  status: number;
  signedTransactionInfo: string;
  signedRenewalInfo: string;
}

export interface HistoryPage {
  signedPayloads: string[];
  hasMore: boolean;
  paginationToken: string | null;
}

export class AppleRateLimited extends Error {
  readonly code = "apple_rate_limited";
  constructor(readonly retryAtMs: number) {
    super("rate limited");
  }
}
export class AppleUnavailable extends Error {
  readonly code = "apple_unavailable";
}
/** Apple rejected the pagination token: restart the window (§5.7, F13). */
export class ApplePaginationRejected extends Error {
  readonly code = "apple_pagination_rejected";
}

export interface AppleApi {
  /** False when no In-App Purchase key is configured (lookups stay due). */
  readonly configured: boolean;
  getAllSubscriptionStatuses(transactionId: string): Promise<StatusItem[]>;
  getNotificationHistory(window: { startDate: number; endDate: number }, paginationToken: string | null): Promise<HistoryPage>;
}

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array | string) => {
  const data = typeof bytes === "string" ? enc.encode(bytes) : bytes;
  let s = "";
  for (const b of data) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export interface JwtClaims {
  issuerId: string;
  keyId: string;
  bundleId: string;
  /** Seconds since epoch. */
  issuedAt: number;
}

/** Apple's documented claims: iss, iat, exp (≤ 60 min), aud, bid; header
 *  alg ES256, kid, typ JWT. Signature is raw r‖s (JWS ES256). */
export async function signAppleJwt(claims: JwtClaims, privateKeyPem: string): Promise<string> {
  const header = { alg: "ES256", kid: claims.keyId, typ: "JWT" };
  const payload = {
    iss: claims.issuerId,
    iat: claims.issuedAt,
    exp: claims.issuedAt + 20 * 60,
    aud: "appstoreconnect-v1",
    bid: claims.bundleId,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = await importP8(privateKeyPem);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function importP8(pem: string): Promise<CryptoKey> {
  let key = keyCache.get(pem);
  if (!key) {
    const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
    key = crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    keyCache.set(pem, key);
  }
  return key;
}

export function appleApiHost(backend: Env["BACKEND"]): string {
  return backend === "prod" ? "https://api.storekit.apple.com" : "https://api.storekit-sandbox.apple.com";
}

export function createAppleApi(env: Env, fetcher: typeof fetch = fetch): AppleApi {
  const configured = Boolean(env.APPLE_API_ISSUER_ID && env.APPLE_API_KEY_ID && env.APPLE_API_PRIVATE_KEY);
  const host = appleApiHost(env.BACKEND);

  async function call(path: string, init: RequestInit = {}): Promise<unknown> {
    if (!configured) throw new AppleUnavailable("not configured");
    const token = await signAppleJwt({
      issuerId: env.APPLE_API_ISSUER_ID!,
      keyId: env.APPLE_API_KEY_ID!,
      bundleId: env.BUNDLE_ID ?? "com.TrialByFyre.NextSeason",
      issuedAt: Math.floor(Date.now() / 1000),
    }, env.APPLE_API_PRIVATE_KEY!);
    let response: Response;
    try {
      response = await fetcher(`${host}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AppleUnavailable("network");
    }
    if (response.status === 429) {
      const header = Number(response.headers.get("retry-after"));
      await response.body?.cancel();
      // Apple sends Retry-After as a UNIX time in milliseconds (§1).
      throw new AppleRateLimited(Number.isFinite(header) && header > 0 ? header : Date.now() + 60_000);
    }
    const body = await response.json().catch(() => null) as { errorCode?: number } | null;
    if (!response.ok) {
      // 4040006 / 4000006 family: invalid pagination token.
      if (response.status === 400 && body?.errorCode !== undefined && String(body.errorCode).endsWith("0006")) {
        throw new ApplePaginationRejected("pagination");
      }
      throw new AppleUnavailable(`status ${response.status}`);
    }
    return body;
  }

  return {
    configured,
    async getAllSubscriptionStatuses(transactionId) {
      const body = await call(`/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`) as {
        data?: { lastTransactions?: { originalTransactionId?: string; status?: number; signedTransactionInfo?: string; signedRenewalInfo?: string }[] }[];
      };
      const items: StatusItem[] = [];
      for (const group of body?.data ?? []) {
        for (const t of group.lastTransactions ?? []) {
          if (typeof t.originalTransactionId === "string" && typeof t.status === "number" &&
              typeof t.signedTransactionInfo === "string" && typeof t.signedRenewalInfo === "string") {
            items.push(t as StatusItem);
          }
        }
      }
      return items;
    },
    async getNotificationHistory(window, paginationToken) {
      const query = paginationToken ? `?paginationToken=${encodeURIComponent(paginationToken)}` : "";
      const body = await call(`/inApps/v1/notifications/history${query}`, {
        method: "POST",
        body: JSON.stringify({ startDate: window.startDate, endDate: window.endDate }),
      }) as { notificationHistory?: { signedPayload?: string }[]; hasMore?: boolean; paginationToken?: string };
      return {
        signedPayloads: (body?.notificationHistory ?? []).map((n) => n.signedPayload).filter((p): p is string => typeof p === "string"),
        hasMore: body?.hasMore === true,
        paginationToken: typeof body?.paginationToken === "string" ? body.paginationToken : null,
      };
    },
  };
}
