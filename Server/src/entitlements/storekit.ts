// StoreKit JWS verification (spec §4.1, Phase 2 §5.1, §5.7) with Apple's
// @apple/app-store-server-library 4.0.0. The library is imported lazily:
// jsrsasign seeds its RNG at module load, which workerd forbids in global
// scope (Phase 0 finding).

import type { Backend, Env } from "../env";

/** Must match NextSeason/Services/Purchases/StoreProductID.swift. Tips and
 *  any other product are ignored, not errors (§5.1). */
export const PLUS_PRODUCTS = new Set([
  "com.trialbyfyre.nextseason.plus.monthly",
  "com.trialbyfyre.nextseason.plus.annual",
]);

export interface VerifiedTransaction {
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  purchaseDate: number;
  expiresDate: number | null;
  revocationDate: number | null;
  isUpgraded: boolean;
  signedDate: number;
  environment: string;
  appTransactionId: string | null;
}

export interface VerifiedRenewal {
  originalTransactionId: string;
  autoRenewStatus: number | null;
  expirationIntent: number | null;
  isInBillingRetryPeriod: boolean | null;
  gracePeriodExpiresDate: number | null;
  signedDate: number;
  environment: string;
  /** Apple Account binding from Apple's signed renewal info, when present (Q2). */
  appTransactionId?: string | null;
}

export interface VerifiedAppTransaction {
  appTransactionId: string;
  environment: string;
  signedDate: number;
}

export interface VerifiedNotification {
  notificationUUID: string;
  notificationType: string;
  subtype: string | null;
  signedDate: number;
  environment: string | null;
  status: number | null;
  signedTransactionInfo: string | null;
  signedRenewalInfo: string | null;
}

/** Invalid signature, chain, bundle, app ID or environment: the client's fault. */
export class EvidenceInvalid extends Error {
  readonly code = "evidence_invalid";
}
/** OCSP or network trouble: retry later. */
export class VerificationUnavailable extends Error {
  readonly code = "verification_unavailable";
}

export interface StoreKitVerifier {
  appTransaction(jws: string): Promise<VerifiedAppTransaction>;
  transaction(jws: string): Promise<VerifiedTransaction>;
  renewal(jws: string): Promise<VerifiedRenewal>;
  notification(signedPayload: string): Promise<VerifiedNotification>;
}

// Apple Root CA - G3 (DER, base64). Public certificate; the trust anchor for
// production and Sandbox JWS.
export const APPLE_ROOT_CA_G3_B64 =
  "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==";

/** Which StoreKit environments each backend accepts (spec §1.1). */
export function storeKitEnvironment(backend: Backend): "Sandbox" | "Production" {
  return backend === "prod" ? "Production" : "Sandbox";
}

type Lib = typeof import("@apple/app-store-server-library");
let lib: Lib | undefined;
async function loadLibrary(): Promise<Lib> {
  lib ??= await import("@apple/app-store-server-library");
  return lib;
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

interface VerifierConfig {
  roots: string[];
  online: boolean;
}

/**
 * Production verifier. `beta` and `prod` trust only Apple's root with online
 * (OCSP) checks. `dev` additionally trusts STOREKIT_TEST_ROOT_B64, offline,
 * tried first so a test-signed JWS never reaches the network (§1.5, §13).
 */
export function createStoreKitVerifier(env: Env): StoreKitVerifier {
  const bundleId = env.BUNDLE_ID ?? "com.TrialByFyre.NextSeason";
  const environment = storeKitEnvironment(env.BACKEND);
  const appAppleId = env.APP_APPLE_ID ? Number(env.APP_APPLE_ID) : undefined;
  const configs: VerifierConfig[] = [];
  if (env.BACKEND === "dev" && env.STOREKIT_TEST_ROOT_B64) {
    configs.push({ roots: [env.STOREKIT_TEST_ROOT_B64], online: false });
  }
  configs.push({ roots: [APPLE_ROOT_CA_G3_B64], online: true });
  return storeKitVerifierFor({ bundleId, environment, appAppleId, configs });
}

/** Exposed for tests that assert which roots each backend trusts. */
export function trustedRootsFor(env: Env): string[] {
  return env.BACKEND === "dev" && env.STOREKIT_TEST_ROOT_B64
    ? [env.STOREKIT_TEST_ROOT_B64, APPLE_ROOT_CA_G3_B64]
    : [APPLE_ROOT_CA_G3_B64];
}

export function storeKitVerifierFor(options: {
  bundleId: string;
  environment: "Sandbox" | "Production";
  appAppleId?: number;
  configs: VerifierConfig[];
}): StoreKitVerifier {
  type Verifier = InstanceType<Lib["SignedDataVerifier"]>;
  let verifiers: Verifier[] | undefined;

  async function run<T>(call: (v: Verifier) => Promise<T>): Promise<T> {
    const { SignedDataVerifier, Environment, VerificationException, VerificationStatus } = await loadLibrary();
    verifiers ??= options.configs.map((c) => new SignedDataVerifier(
      c.roots.map((r) => Buffer.from(b64(r))),
      c.online,
      options.environment === "Production" ? Environment.PRODUCTION : Environment.SANDBOX,
      options.bundleId,
      options.appAppleId,
    ));
    let last: unknown;
    for (let i = 0; i < verifiers.length; i++) {
      try {
        return await call(verifiers[i]!);
      } catch (error) {
        last = error;
        if (!(error instanceof VerificationException)) throw new VerificationUnavailable("verifier error");
        if (error.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
          throw new VerificationUnavailable("retryable");
        }
        // A chain that doesn't match this root may match the next one. Any
        // other failure (bundle, environment, app ID) is final.
        if (error.status !== VerificationStatus.VERIFICATION_FAILURE &&
            error.status !== VerificationStatus.INVALID_CERTIFICATE) break;
      }
    }
    void last;
    throw new EvidenceInvalid("verification failed");
  }

  return {
    async appTransaction(jws) {
      const d = await run((v) => v.verifyAndDecodeAppTransaction(jws));
      const id = str(d.appTransactionId);
      if (!id) throw new EvidenceInvalid("appTransactionId missing");
      return { appTransactionId: id, environment: String(d.receiptType ?? options.environment), signedDate: num(d.receiptCreationDate) ?? 0 };
    },
    async transaction(jws) {
      const d = await run((v) => v.verifyAndDecodeTransaction(jws));
      const transactionId = str(d.transactionId);
      const originalTransactionId = str(d.originalTransactionId);
      const productId = str(d.productId);
      const signedDate = num(d.signedDate);
      if (!transactionId || !originalTransactionId || !productId || signedDate === null) {
        throw new EvidenceInvalid("transaction fields missing");
      }
      return {
        transactionId, originalTransactionId, productId, signedDate,
        purchaseDate: num(d.purchaseDate) ?? signedDate,
        expiresDate: num(d.expiresDate),
        revocationDate: num(d.revocationDate),
        isUpgraded: d.isUpgraded === true,
        environment: String(d.environment),
        appTransactionId: str((d as { appTransactionId?: unknown }).appTransactionId),
      };
    },
    async renewal(jws) {
      const d = await run((v) => v.verifyAndDecodeRenewalInfo(jws));
      const originalTransactionId = str(d.originalTransactionId);
      const signedDate = num(d.signedDate);
      if (!originalTransactionId || signedDate === null) throw new EvidenceInvalid("renewal fields missing");
      return {
        originalTransactionId, signedDate,
        autoRenewStatus: num(d.autoRenewStatus),
        expirationIntent: num(d.expirationIntent),
        isInBillingRetryPeriod: typeof d.isInBillingRetryPeriod === "boolean" ? d.isInBillingRetryPeriod : null,
        gracePeriodExpiresDate: num(d.gracePeriodExpiresDate),
        environment: String(d.environment),
        appTransactionId: str((d as { appTransactionId?: unknown }).appTransactionId),
      };
    },
    async notification(signedPayload) {
      const d = await run((v) => v.verifyAndDecodeNotification(signedPayload));
      const uuid = str(d.notificationUUID);
      if (!uuid) throw new EvidenceInvalid("notificationUUID missing");
      return {
        notificationUUID: uuid,
        notificationType: String(d.notificationType ?? "UNKNOWN"),
        subtype: str(d.subtype),
        signedDate: num(d.signedDate) ?? 0,
        environment: str(d.data?.environment),
        status: num(d.data?.status),
        signedTransactionInfo: str(d.data?.signedTransactionInfo),
        signedRenewalInfo: str(d.data?.signedRenewalInfo),
      };
    },
  };
}
