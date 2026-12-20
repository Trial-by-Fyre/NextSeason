// Crypto paths with fixtures (Phase 2 §16): StoreKit JWS through the real
// library with the TEST-ONLY chain (dev only), the trust anchors each backend
// uses, App Attest with the public 2024 fixture, and log redaction.

import { describe, expect, it } from "vitest";
import {
  APPLE_ROOT_CA_G3_B64, createStoreKitVerifier, EvidenceInvalid, storeKitVerifierFor, trustedRootsFor,
} from "../src/entitlements/storekit";
import type { Env } from "../src/env";
import { createAttestationVerifier, policyFor, testOnlyPolicy } from "../src/identity/attest";
import { sanitize } from "../src/log";
import { apiEnv, PLUS_MONTHLY } from "./api";
import { ATTESTATION_2024 } from "./fixtures/app-attest-2024";
import { TEST_INTERMEDIATE_B64, TEST_LEAF_B64, TEST_LEAF_PKCS8_B64, TEST_ROOT_B64 } from "./fixtures/storekit-test-ca";

const b64url = (bytes: Uint8Array | string) => {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let s = "";
  for (const b of data) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const der = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Signs a JWS the way the App Store does, with the TEST chain. */
async function testJws(payload: object): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", der(TEST_LEAF_PKCS8_B64), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = { alg: "ES256", x5c: [TEST_LEAF_B64, TEST_INTERMEDIATE_B64, TEST_ROOT_B64] };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

const transaction = (bundleId = "com.TrialByFyre.NextSeason", environment = "Sandbox") => ({
  transactionId: "2000000000000001", originalTransactionId: "2000000000000000", bundleId, productId: PLUS_MONTHLY,
  purchaseDate: Date.now() - 1000, expiresDate: Date.now() + 30 * 86_400_000, signedDate: Date.now(),
  environment, type: "Auto-Renewable Subscription", inAppOwnershipType: "PURCHASED",
});

describe("StoreKit verification with the test chain", () => {
  const devEnv = (backend: Env["BACKEND"]) => apiEnv({ BACKEND: backend, STOREKIT_TEST_ROOT_B64: TEST_ROOT_B64 });

  it("dev trusts the test root (offline) and decodes a transaction", async () => {
    const v = createStoreKitVerifier(devEnv("dev"));
    const t = await v.transaction(await testJws(transaction()));
    expect(t).toMatchObject({ originalTransactionId: "2000000000000000", productId: PLUS_MONTHLY, revocationDate: null });
  });

  it("refuses the wrong bundle ID and the wrong environment", async () => {
    const v = createStoreKitVerifier(devEnv("dev"));
    await expect(v.transaction(await testJws(transaction("com.example.other")))).rejects.toBeInstanceOf(EvidenceInvalid);
    await expect(v.transaction(await testJws(transaction(undefined, "Production")))).rejects.toBeInstanceOf(EvidenceInvalid);
  });

  it("beta and prod trust only Apple's root, even with the test root configured", async () => {
    for (const backend of ["beta", "prod"] as const) {
      expect(trustedRootsFor(devEnv(backend))).toEqual([APPLE_ROOT_CA_G3_B64]);
    }
    // A test-signed JWS fails the chain against Apple's root before any OCSP call.
    const v = storeKitVerifierFor({ bundleId: "com.TrialByFyre.NextSeason", environment: "Sandbox", configs: [{ roots: [APPLE_ROOT_CA_G3_B64], online: false }] });
    await expect(v.transaction(await testJws(transaction()))).rejects.toBeInstanceOf(EvidenceInvalid);
  });

  it("pins Apple Root CA - G3 by fingerprint", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", der(APPLE_ROOT_CA_G3_B64)));
    const hex = [...digest].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
    expect(hex.startsWith("63:34:3A:BF")).toBe(true);
    expect(hex.endsWith("91:79")).toBe(true);
  });
});

describe("App Attest", () => {
  it("has no policy, so refuses registration, until TEAM_ID is configured", async () => {
    expect(policyFor({ BACKEND: "prod" })).toBeNull();
    await expect(createAttestationVerifier(null).verify({ attestation: new Uint8Array(1), clientData: new Uint8Array(1), keyId: "k" }, Date.now()))
      .rejects.toThrow();
  });

  it("requires the authenticator extensions and the backend's categories", () => {
    expect(policyFor({ BACKEND: "prod", TEAM_ID: "T" })).toMatchObject({ extensionsRequired: true, categories: [4], allowDevelopment: false });
    expect(policyFor({ BACKEND: "beta", TEAM_ID: "T" })).toMatchObject({ categories: [2, 4], allowDevelopment: false });
    expect(policyFor({ BACKEND: "dev", TEAM_ID: "T" })).toMatchObject({ categories: [3], allowDevelopment: true });
  });

  it("refuses the test-only policy for beta and prod", () => {
    const app = { teamId: "V8H6LQ9448", bundleId: "io.uebelacker.AppAttestExample" };
    expect(() => testOnlyPolicy("beta", app)).toThrow();
    expect(() => testOnlyPolicy("prod", app)).toThrow();
  });

  const fixture = () => ({
    attestation: der(ATTESTATION_2024.attestation),
    clientData: der(ATTESTATION_2024.challenge),
    keyId: ATTESTATION_2024.keyId,
  });
  const whenValid = Date.UTC(2024, 5, 1);

  it("verifies the public fixture with the dev test-only policy, within its certificates' dates", async () => {
    const v = createAttestationVerifier(testOnlyPolicy("dev", { teamId: "V8H6LQ9448", bundleId: "io.uebelacker.AppAttestExample" }));
    const r = await v.verify(fixture(), whenValid);
    expect(r).toMatchObject({ keyId: ATTESTATION_2024.keyId, environment: "development" });
    await expect(v.verify(fixture(), Date.UTC(2026, 0, 1))).rejects.toThrow(); // expired leaf
  });

  it("refuses the fixture under the real policy (no extensions) and for another app", async () => {
    const real = createAttestationVerifier({ ...policyFor({ BACKEND: "dev", TEAM_ID: "V8H6LQ9448", BUNDLE_ID: "io.uebelacker.AppAttestExample" })! });
    await expect(real.verify(fixture(), whenValid)).rejects.toThrow();
    const other = createAttestationVerifier(testOnlyPolicy("dev", { teamId: "V8H6LQ9448", bundleId: "com.TrialByFyre.NextSeason" }));
    await expect(other.verify(fixture(), whenValid)).rejects.toThrow();
  });
});

describe("log redaction (Phase 2 fixtures)", () => {
  it("never keeps credentials, JWS, tokens, verifiers or Watchlists", () => {
    const fixtures = {
      reason: "Bearer nsc_6f0d6a3e-2b1c-4a57-9d1e-2f2b5c9a1e00.AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCd",
      code: "eyJhbGciOiJFUzI1NiJ9.eyJ0cmFuc2FjdGlvbklkIjoiMSJ9.c2ln",
      kind: "ab".repeat(80), // a 160-hex APNs token
      state: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", // a verifier
      stage: "MIIBcDCCARagAwIBAgIBATAKBggqhkjOPQQDAjA3MSYwJAYDVQQDDB1OZXh0U2Vhc29u", // base64 blob
      outcome: { shows: [{ tvmazeId: 1 }] },
      countryHint: "DE",
    };
    const out = sanitize(fixtures);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/nsc_|eyJ|abab|e3b0c442|MIIB|tvmazeId|DE/);
    expect(out).toEqual({
      reason: "[redacted]", code: "[redacted]", kind: "[redacted]", state: "[redacted]", stage: "[redacted]", outcome: "[dropped]",
    });
  });
});
