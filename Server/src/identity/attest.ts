// App Attest verification (spec §2.4 step 5, Phase 2 §3.2) with pinned
// node-app-attest 2.2.0, imported lazily. The policy is fixed per backend.

import type { Backend, Env } from "../env";

export interface AttestationInput {
  attestation: Uint8Array;
  /** Exact clientData bytes; the library hashes them (clientDataHash). */
  clientData: Uint8Array;
  keyId: string;
}

export interface VerifiedAttestation {
  keyId: string;
  publicKey: string;
  receipt: Uint8Array;
  environment: "production" | "development";
  validationCategory: number;
  bundleVersion: string | null;
}

export class AttestationInvalid extends Error {
  readonly code = "attestation_invalid";
}

export interface AttestationVerifier {
  verify(input: AttestationInput, now: number): Promise<VerifiedAttestation>;
}

export interface AttestationPolicy {
  backend: Backend;
  teamId: string;
  bundleId: string;
  allowDevelopment: boolean;
  categories: number[];
  extensionsRequired: boolean;
}

/** Installation class by backend and validation category (spec §1.1). */
export function classify(backend: Backend, category: number): string | null {
  if (backend === "dev") return category === 3 ? "development" : null;
  if (backend === "beta") return category === 2 ? "testflight" : category === 4 ? "sandbox_store_build" : null;
  return category === 4 ? "store" : null;
}

export function policyFor(env: Pick<Env, "BACKEND" | "TEAM_ID" | "BUNDLE_ID">): AttestationPolicy | null {
  if (!env.TEAM_ID) return null; // not configured: registration unavailable
  const backend = env.BACKEND;
  return {
    backend,
    teamId: env.TEAM_ID,
    bundleId: env.BUNDLE_ID ?? "com.TrialByFyre.NextSeason",
    allowDevelopment: backend === "dev",
    categories: backend === "dev" ? [3] : backend === "beta" ? [2, 4] : [4],
    extensionsRequired: true,
  };
}

/**
 * TEST ONLY: a policy without required extensions, for the public 2024
 * fixtures that predate them. Refused for every backend except `dev`, and a
 * test proves `beta` and `prod` can't select it (§16).
 */
export function testOnlyPolicy(backend: Backend, appId: { teamId: string; bundleId: string }): AttestationPolicy {
  if (backend !== "dev") throw new Error("test-only attestation policy is dev-only");
  return { backend, ...appId, allowDevelopment: true, categories: [], extensionsRequired: false };
}

type AttestLib = typeof import("node-app-attest");
let attestLib: AttestLib | undefined;

export function createAttestationVerifier(policy: AttestationPolicy | null): AttestationVerifier {
  return {
    async verify(input, now) {
      if (!policy) throw new AttestationInvalid("not configured");
      attestLib ??= await import("node-app-attest");
      let result: Awaited<ReturnType<AttestLib["verifyAttestation"]>>;
      try {
        result = await attestLib.verifyAttestation({
          attestation: input.attestation,
          challenge: input.clientData,
          keyId: input.keyId,
          bundleIdentifier: policy.bundleId,
          teamIdentifier: policy.teamId,
          allowDevelopmentEnvironment: policy.allowDevelopment,
          ...(policy.extensionsRequired
            ? { authenticatorExtensions: { required: true, allowedValidationCategories: policy.categories } }
            : {}),
        });
        await checkCertificateDates(input.attestation, now);
      } catch {
        throw new AttestationInvalid("verification failed");
      }
      // dev accepts only the development AAGUID; beta and prod only production
      // (the library already refuses development unless allowed).
      if (policy.backend === "dev" && policy.extensionsRequired && result.environment !== "development") {
        throw new AttestationInvalid("wrong environment");
      }
      const category = result.validationCategory ?? (policy.extensionsRequired ? -1 : 3);
      if (policy.extensionsRequired && !policy.categories.includes(category)) {
        throw new AttestationInvalid("category");
      }
      return {
        keyId: result.keyId,
        publicKey: result.publicKey,
        receipt: new Uint8Array(result.receipt),
        environment: result.environment,
        validationCategory: category,
        bundleVersion: result.bundleVersion ?? null,
      };
    },
  };
}

/** node-app-attest doesn't check certificate validity dates; Apple asks
 *  servers to validate the chain, so check the leaf and intermediate. */
async function checkCertificateDates(attestation: Uint8Array, now: number): Promise<void> {
  const [{ decode }, { X509Certificate }] = await Promise.all([import("cbor2"), import("node:crypto")]);
  const decoded = decode(attestation) as { attStmt?: { x5c?: Uint8Array[] } };
  for (const der of decoded?.attStmt?.x5c ?? []) {
    const certificate = new X509Certificate(der);
    if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
      throw new Error("certificate outside validity period");
    }
  }
}

/** Compares dotted bundle versions numerically ("1.10" > "1.9"). */
export function versionBelow(version: string | null, minimum: string): boolean {
  if (!minimum || minimum === "0") return false;
  if (version === null) return true;
  const a = version.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const b = minimum.split(".").map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}
