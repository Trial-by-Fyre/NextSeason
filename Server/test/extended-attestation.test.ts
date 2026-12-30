// A real iOS 27 App Attest attestation WITH the authenticator extensions
// (captured Dec 29 from the owner's test phone, development environment,
// a throwaway key deregistered right after capture). ChatGPT's criterion:
// stripping the extensions from a valid extended attestation must fail.

import { decode, decodeSequence, encode } from "cbor2";
import { describe, expect, it } from "vitest";
import { createAttestationVerifier, extensionsPresent, policyFor } from "../src/identity/attest";
import { ATTESTATION_IOS27 } from "./fixtures/app-attest-ios27";

const der = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const policy = () => createAttestationVerifier(policyFor({ BACKEND: "dev", TEAM_ID: "JTVUXCB28U", BUNDLE_ID: "com.TrialByFyre.NextSeason" })!);
const input = (attestation = der(ATTESTATION_IOS27.attestation)) => ({
  attestation, clientData: new TextEncoder().encode(ATTESTATION_IOS27.clientData), keyId: ATTESTATION_IOS27.keyId,
});
const at = ATTESTATION_IOS27.capturedAt;

/** The attestation with its authData rebuilt by `edit(credentialPart, extensions)`. */
function rebuild(edit: (credential: Uint8Array, extensions: Map<string, unknown>) => Uint8Array): Uint8Array<ArrayBuffer> {
  const obj = decode(der(ATTESTATION_IOS27.attestation)) as { fmt: string; attStmt: unknown; authData: Uint8Array };
  const a = obj.authData;
  const offset = 55 + ((a[53]! << 8) | a[54]!);
  const [key, ext] = [...decodeSequence(a.subarray(offset))] as [unknown, Map<string, unknown>];
  const credential = new Uint8Array([...a.subarray(0, offset), ...encode(key)]);
  return new Uint8Array(encode({ fmt: obj.fmt, attStmt: obj.attStmt, authData: edit(credential, ext) }));
}

describe("a real extended (iOS 27) attestation", () => {
  it("verifies with the full check: category 3 and the bundle version, not legacy", async () => {
    expect(await extensionsPresent(der(ATTESTATION_IOS27.attestation))).toBe(true);
    const r = await policy().verify(input(), at);
    expect(r).toMatchObject({ legacy: false, validationCategory: 3, bundleVersion: ATTESTATION_IOS27.bundleVersion, environment: "development" });
  });

  it("is refused on beta and prod (development key, category 3)", async () => {
    for (const BACKEND of ["beta", "prod"] as const) {
      const v = createAttestationVerifier(policyFor({ BACKEND, TEAM_ID: "JTVUXCB28U", BUNDLE_ID: "com.TrialByFyre.NextSeason" })!);
      await expect(v.verify(input(), at)).rejects.toThrow();
    }
  });

  it("stripping the extensions fails verification (no downgrade to legacy)", async () => {
    const stripped = rebuild((credential) => credential);
    expect(await extensionsPresent(stripped)).toBe(false); // looks legacy...
    await expect(policy().verify(input(stripped), at)).rejects.toThrow(); // ...but the nonce no longer matches
  });

  it("removing one extension, or emptying the map, fails too", async () => {
    for (const keep of [["apple_validation_category_01"], ["apple_bundle_version_01"], []]) {
      const partial = rebuild((credential, ext) => {
        const m = new Map((ext instanceof Map ? [...ext] : Object.entries(ext as object)).filter(([k]) => keep.includes(k)));
        return new Uint8Array([...credential, ...encode(m)]);
      });
      expect(await extensionsPresent(partial)).toBe(true);
      await expect(policy().verify(input(partial), at)).rejects.toThrow();
    }
  });
});
