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
  /** apple_validation_category_01; null for a legacy attestation. */
  validationCategory: number | null;
  /** apple_bundle_version_01; null for a legacy attestation. */
  bundleVersion: string | null;
  /**
   * Legacy: the authenticator data carries no extensions map at all (devices
   * before iOS 27). Only the extension requirement is relaxed; every other
   * check, including the AAGUID environment, still applies (#25, Dec 22).
   */
  legacy: boolean;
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
  /** Validation categories accepted when the extensions are present. */
  categories: number[];
}

/**
 * Installation class by backend and validation category (spec §1.1). A legacy
 * attestation (no category) gets the backend's conservative class: on `beta`
 * TestFlight and App Store-signed Sandbox builds can't be told apart, so it is
 * `sandbox_store_build` (capped at 20 holding links, flagged).
 */
export function classify(backend: Backend, category: number | null): string | null {
  if (category === null) return backend === "dev" ? "development" : backend === "beta" ? "sandbox_store_build" : "store";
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
  };
}

type AttestLib = typeof import("node-app-attest");
let attestLib: AttestLib | undefined;

/**
 * Whether the authenticator data carries a second CBOR item (the extensions
 * map) after the credential public key. Decided from the bytes, never from
 * what parsed out of them: an empty, partial or malformed map is "present"
 * and then must hold both extensions. Unparseable data throws.
 */
export async function extensionsPresent(attestation: Uint8Array): Promise<boolean> {
  const { decode, decodeSequence } = await import("cbor2");
  const decoded = decode(attestation) as { authData?: Uint8Array };
  const authData = decoded?.authData;
  if (!(authData instanceof Uint8Array) || authData.length < 55) throw new Error("invalid authenticator data");
  const credentialIdLength = (authData[53]! << 8) | authData[54]!;
  const offset = 55 + credentialIdLength;
  if (offset > authData.length) throw new Error("invalid authenticator data");
  const items = [...decodeSequence(authData.subarray(offset))];
  if (items.length === 0) throw new Error("invalid authenticator data");
  return items.length >= 2;
}

export function createAttestationVerifier(policy: AttestationPolicy | null): AttestationVerifier {
  return {
    async verify(input, now) {
      if (!policy) throw new AttestationInvalid("not configured");
      attestLib ??= await import("node-app-attest");
      let present: boolean;
      let result: Awaited<ReturnType<AttestLib["verifyAttestation"]>>;
      try {
        present = await extensionsPresent(input.attestation);
        result = await attestLib.verifyAttestation({
          attestation: input.attestation,
          challenge: input.clientData,
          keyId: input.keyId,
          bundleIdentifier: policy.bundleId,
          teamIdentifier: policy.teamId,
          allowDevelopmentEnvironment: policy.allowDevelopment,
          // Present: both extensions required and the category allow-listed.
          // Absent: the library returns no extension values (legacy).
          authenticatorExtensions: { required: present, allowedValidationCategories: policy.categories },
        });
        await checkCertificateDates(input.attestation, now);
      } catch {
        throw new AttestationInvalid("verification failed");
      }
      const category = result.validationCategory ?? null;
      const bundleVersion = result.bundleVersion ?? null;
      const legacy = !present;
      // Defence in depth: the two views of the bytes must agree.
      if (legacy ? category !== null || bundleVersion !== null : category === null || bundleVersion === null) {
        throw new AttestationInvalid("extensions");
      }
      // dev accepts only the development AAGUID; beta and prod only production
      // (the library already refuses development unless allowed). Legacy too.
      if (policy.backend === "dev" && result.environment !== "development") {
        throw new AttestationInvalid("wrong environment");
      }
      if (!legacy && !policy.categories.includes(category!)) throw new AttestationInvalid("category");
      return {
        keyId: result.keyId,
        publicKey: result.publicKey,
        receipt: new Uint8Array(result.receipt),
        environment: result.environment,
        validationCategory: category,
        bundleVersion,
        legacy,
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

/**
 * The client-reported build number for a legacy attestation, which carries no
 * attested bundle version. NOT authenticated: the client sets it. Taken from
 * `User-Agent: NextSeason/<CFBundleShortVersionString>.<CFBundleVersion>`;
 * the last component is the build number (CFBundleVersion), the same value
 * min_bundle_version is compared against.
 */
export function reportedBundleVersion(userAgent: string | null): string | null {
  const m = (userAgent ?? "").match(/^NextSeason\/([0-9]+(?:\.[0-9]+)*)(?:\s|$)/);
  return m ? m[1]!.split(".").at(-1)! : null;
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
