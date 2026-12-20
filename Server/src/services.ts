// External verifiers and clients, injectable for tests (Phase 2 §16: crypto
// paths are tested with fixtures; most behavior tests use fakes).

import { createAppleApi, type AppleApi } from "./entitlements/apple-api";
import { createStoreKitVerifier, type StoreKitVerifier } from "./entitlements/storekit";
import type { Env } from "./env";
import { createAttestationVerifier, policyFor, type AttestationVerifier } from "./identity/attest";

export interface Services {
  attestation: AttestationVerifier;
  storekit: StoreKitVerifier;
  apple: AppleApi;
}

export function defaultServices(env: Env): Services {
  return {
    attestation: createAttestationVerifier(policyFor(env)),
    storekit: createStoreKitVerifier(env),
    apple: createAppleApi(env),
  };
}
