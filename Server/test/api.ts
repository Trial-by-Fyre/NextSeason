// Phase 2 API test harness: fake verifiers and Apple API, request helpers and
// a registration shortcut. Crypto paths have their own fixture tests (§16).

import { env } from "cloudflare:workers";
import { AppleRateLimited, AppleUnavailable, type AppleApi, type HistoryPage, type StatusItem } from "../src/entitlements/apple-api";
import {
  EvidenceInvalid, VerificationUnavailable, type StoreKitVerifier, type VerifiedAppTransaction,
  type VerifiedNotification, type VerifiedRenewal, type VerifiedTransaction,
} from "../src/entitlements/storekit";
import type { Env } from "../src/env";
import { base64urlEncode, credentialVerifier } from "../src/http/auth";
import { handleRequest } from "../src/http/entry";
import { canonicalJson } from "../src/identity/client-data";
import { AttestationInvalid, type AttestationVerifier } from "../src/identity/attest";
import type { Services } from "../src/services";
import { FakeQueue, setFlag } from "./helpers";

const NOTIFICATION_SECRET = "0123456789abcdef0123";
export const NOTIFICATION_PATH = `/v1/appstore/notifications/${NOTIFICATION_SECRET}`;
export const PLUS_MONTHLY = "com.trialbyfyre.nextseason.plus.monthly";
export const DAY = 86_400_000;

export function apiEnv(overrides: Partial<Env> = {}): Env {
  return {
    BACKEND: "dev", DB: env.DB, JOURNAL: env.JOURNAL, DISPATCH: new FakeQueue().asQueue(),
    NOTIFICATION_PATH: NOTIFICATION_SECRET, ...overrides,
  };
}

// ------------------------------------------------------------ fake JWS
const b64 = (s: string) => base64urlEncode(new TextEncoder().encode(s));
/** A fake JWS: the fake verifier reads the payload and trusts it. */
export const fakeJws = (payload: object) => `fake.${b64(JSON.stringify(payload))}.sig`;
function readFake<T>(jws: string): T {
  if (jws === "invalid") throw new EvidenceInvalid("bad signature");
  if (jws === "unavailable") throw new VerificationUnavailable("ocsp");
  const part = jws.split(".")[1] ?? "";
  return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as T;
}

export function tx(p: Partial<VerifiedTransaction> & { originalTransactionId: string }): VerifiedTransaction {
  return {
    transactionId: p.transactionId ?? `${p.originalTransactionId}-1`,
    productId: PLUS_MONTHLY,
    purchaseDate: Date.now() - DAY,
    expiresDate: Date.now() + 30 * DAY,
    revocationDate: null,
    isUpgraded: false,
    signedDate: Date.now(),
    environment: "Xcode",
    appTransactionId: null,
    ...p,
  };
}
export function renewal(p: Partial<VerifiedRenewal> & { originalTransactionId: string }): VerifiedRenewal {
  return {
    autoRenewStatus: 1, expirationIntent: null, isInBillingRetryPeriod: false, gracePeriodExpiresDate: null,
    signedDate: Date.now(), environment: "Xcode", appTransactionId: null, ...p,
  };
}

// --------------------------------------------------------- fake services
export class FakeApple implements AppleApi {
  configured = true;
  statuses = new Map<string, StatusItem[]>();
  calls: string[] = [];
  failure: "unavailable" | "rate_limited" | null = null;
  history: HistoryPage[] = [];
  /** Called inside a lookup, before it answers (for races). */
  during?: () => Promise<void>;
  setActive(otid: string, t: Partial<VerifiedTransaction> = {}, status = 1, r: Partial<VerifiedRenewal> = {}) {
    this.statuses.set(otid, [{
      originalTransactionId: otid, status,
      signedTransactionInfo: fakeJws(tx({ originalTransactionId: otid, ...t })),
      signedRenewalInfo: fakeJws(renewal({ originalTransactionId: otid, ...r })),
    }]);
  }
  async getAllSubscriptionStatuses(transactionId: string): Promise<StatusItem[]> {
    this.calls.push(transactionId);
    await this.during?.();
    if (this.failure === "unavailable") throw new AppleUnavailable("down");
    if (this.failure === "rate_limited") throw new AppleRateLimited(Date.now() + 120_000);
    return this.statuses.get(transactionId) ?? [];
  }
  historyCalls: { token: string | null }[] = [];
  /** Thrown once by the next history call. */
  historyError: Error | null = null;
  async getNotificationHistory(_window: { startDate: number; endDate: number }, token: string | null): Promise<HistoryPage> {
    this.historyCalls.push({ token });
    if (this.historyError) {
      const e = this.historyError;
      this.historyError = null;
      throw e;
    }
    return this.history.shift() ?? { signedPayloads: [], hasMore: false, paginationToken: null };
  }
}

export class FakeStoreKit implements StoreKitVerifier {
  verifications = 0;
  /** Runs while an AppTransaction is being verified (race tests). */
  during?: () => Promise<void>;
  async appTransaction(jws: string): Promise<VerifiedAppTransaction> {
    this.verifications++;
    await this.during?.();
    return readFake<VerifiedAppTransaction>(jws);
  }
  async transaction(jws: string): Promise<VerifiedTransaction> {
    this.verifications++;
    return readFake<VerifiedTransaction>(jws);
  }
  async renewal(jws: string): Promise<VerifiedRenewal> {
    this.verifications++;
    return readFake<VerifiedRenewal>(jws);
  }
  async notification(payload: string): Promise<VerifiedNotification> {
    this.verifications++;
    return readFake<VerifiedNotification>(payload);
  }
}

export class FakeAttestation implements AttestationVerifier {
  category = 3;
  bundleVersion: string | null = "100";
  /** A device before iOS 27: no extensions, so no category or bundle version. */
  legacy = false;
  invalid = false;
  async verify(input: { keyId: string }) {
    if (this.invalid) throw new AttestationInvalid("bad");
    return {
      keyId: input.keyId, publicKey: "pk", receipt: new Uint8Array([1]), environment: "development" as const,
      validationCategory: this.legacy ? null : this.category, bundleVersion: this.legacy ? null : this.bundleVersion,
      legacy: this.legacy,
    };
  }
}

export interface Fakes extends Services {
  attestation: FakeAttestation;
  storekit: FakeStoreKit;
  apple: FakeApple;
}
export const fakes = (): Fakes => ({ attestation: new FakeAttestation(), storekit: new FakeStoreKit(), apple: new FakeApple() });

// --------------------------------------------------------------- client
export interface Device {
  installationId: string;
  secret: Uint8Array;
  bearer: string;
  keyId: string;
}

export class Client {
  pending: Promise<unknown>[] = [];
  /** Sent as User-Agent when set (the iOS client sends NextSeason/<short>.<build>). */
  userAgent?: string;
  constructor(readonly services: Fakes = fakes(), readonly env: Env = apiEnv()) {}

  async call(method: string, path: string, options: { body?: unknown; device?: Device; bearer?: string; raw?: string } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" };
    const bearer = options.bearer ?? options.device?.bearer;
    if (bearer) headers.authorization = bearer;
    if (this.userAgent) headers["user-agent"] = this.userAgent;
    const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    const response = await handleRequest(
      new Request(`https://dev.example${path}`, { method, headers, body }), this.env, this.services,
      (p) => this.pending.push(p),
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  }

  /** Waits for waitUntil work (contact updates, usage flush). */
  async settle(): Promise<void> {
    while (this.pending.length) await Promise.allSettled(this.pending.splice(0));
  }

  async register(options: { keyId?: string } = {}): Promise<Device> {
    await setFlag("registration_enabled", "1");
    const challenge = await this.call("POST", "/v1/challenges", { body: { purpose: "register" } });
    if (challenge.status !== 201) throw new Error(`challenge ${challenge.status} ${JSON.stringify(challenge.body)}`);
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const keyId = options.keyId ?? btoa(crypto.randomUUID()).slice(0, 43);
    const clientData = canonicalJson({
      challenge: challenge.body.challenge, challengeId: challenge.body.challengeId,
      credentialVerifier: await credentialVerifier(secret), env: "dev", purpose: "register", v: 1,
    });
    const response = await this.call("POST", "/v1/installations", {
      body: { keyId, attestation: "AAAA", clientData },
    });
    if (response.status !== 201) throw new Error(`register ${response.status} ${JSON.stringify(response.body)}`);
    const installationId = response.body.installationId as string;
    return { installationId, secret, keyId, bearer: bearerFor(installationId, secret) };
  }
}

export const bearerFor = (id: string, secret: Uint8Array) => `Bearer nsc_${id}.${base64urlEncode(secret)}`;

export function watchlist(revision: number, ids: number[], options: { country?: string | null; state?: "active" | "paused" } = {}) {
  return {
    revision, complete: true, country: options.country ?? "US",
    shows: ids.map((tvmazeId, order) => ({
      tvmazeId, state: options.state ?? "active", order,
      addedAt: new Date(Date.UTC(2024, 0, 1) + tvmazeId * 1000).toISOString(),
    })),
  };
}

export const appTx = (appTransactionId: string) => fakeJws({ appTransactionId, environment: "Xcode", signedDate: Date.now() });
