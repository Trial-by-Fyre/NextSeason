// Devices before iOS 27 send no App Attest authenticator extensions (#25 device
// validation, Dec 22). Policy approved by the owner and ChatGPT: legacy mode
// relaxes ONLY the extension requirement; malformed or partial extensions are
// never treated as absent; a journaled switch gates new registrations and
// upgrades; the reported (unauthenticated) build number enforces
// min_bundle_version for legacy devices.

import { decode, encode } from "cbor2";
import { describe, expect, it } from "vitest";
import { classify, createAttestationVerifier, extensionsPresent, policyFor, reportedBundleVersion } from "../src/identity/attest";
import { reportLegacyAttestations } from "../src/ops";
import { runOwnerRequests } from "../src/security/owner-requests";
import { runReplayJob } from "../src/security/replay";
import { apiEnv, Client } from "./api";
import { ATTESTATION_2024 } from "./fixtures/app-attest-2024";
import { db, journal, restoreSnapshot, setFlag, takeSnapshot, useFreshDatabases } from "./helpers";
import { runSqlFile } from "./sqlfiles";

useFreshDatabases();

const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll("-", "");
const der = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const FIXTURE_APP = { TEAM_ID: "V8H6LQ9448", BUNDLE_ID: "io.uebelacker.AppAttestExample" };
const whenValid = Date.UTC(2024, 5, 1);
const fixture = (attestation = der(ATTESTATION_2024.attestation)) => ({
  attestation, clientData: der(ATTESTATION_2024.challenge), keyId: ATTESTATION_2024.keyId,
});

/** The fixture with `extra` CBOR appended to its authenticator data. */
function withAuthDataSuffix(extra: Uint8Array): Uint8Array<ArrayBuffer> {
  const obj = decode(der(ATTESTATION_2024.attestation)) as { fmt: string; attStmt: unknown; authData: Uint8Array };
  const authData = new Uint8Array(obj.authData.length + extra.length);
  authData.set(obj.authData);
  authData.set(extra, obj.authData.length);
  return new Uint8Array(encode({ fmt: obj.fmt, attStmt: obj.attStmt, authData }));
}
const category = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

describe("verifier: legacy relaxes only the extension requirement", () => {
  it("accepts the real (pre-iOS 27) fixture on dev as legacy, with every other check intact", async () => {
    const v = createAttestationVerifier(policyFor({ BACKEND: "dev", ...FIXTURE_APP })!);
    const r = await v.verify(fixture(), whenValid);
    expect(r).toMatchObject({ keyId: ATTESTATION_2024.keyId, environment: "development", legacy: true, validationCategory: null, bundleVersion: null });
    // Certificate dates, App ID, key ID and the challenge still apply.
    await expect(v.verify(fixture(), Date.UTC(2026, 0, 1))).rejects.toThrow();
    await expect(createAttestationVerifier(policyFor({ BACKEND: "dev", TEAM_ID: "V8H6LQ9448", BUNDLE_ID: "com.TrialByFyre.NextSeason" })!)
      .verify(fixture(), whenValid)).rejects.toThrow();
    await expect(v.verify({ ...fixture(), keyId: "AAAA" }, whenValid)).rejects.toThrow();
    await expect(v.verify({ ...fixture(), clientData: new TextEncoder().encode("other") }, whenValid)).rejects.toThrow();
  });

  it("keeps the environment restriction: a development key is refused on beta and prod", async () => {
    for (const BACKEND of ["beta", "prod"] as const) {
      await expect(createAttestationVerifier(policyFor({ BACKEND, ...FIXTURE_APP })!).verify(fixture(), whenValid)).rejects.toThrow();
    }
  });

  it("authData is bound by the nonce: adding or removing extensions breaks verification", async () => {
    // We have no public iOS 27 attestation, so the strip test runs in reverse:
    // the same fixture with a complete, valid-looking extensions map appended
    // fails, because authData (extensions included) is hashed into the nonce
    // the credential certificate signs. Removing a map from an extended
    // attestation changes authData the same way. (Gap: a real extended
    // fixture from the iOS 27 device run would make this literal.)
    const v = createAttestationVerifier(policyFor({ BACKEND: "dev", ...FIXTURE_APP })!);
    const full = encode(new Map<string, unknown>([["apple_validation_category_01", category(3)], ["apple_bundle_version_01", "1"]]));
    await expect(v.verify(fixture(withAuthDataSuffix(full)), whenValid)).rejects.toThrow();
  });
});

describe("extensionsPresent: malformed or partial extensions are never 'absent'", () => {
  it("decides from the bytes", async () => {
    expect(await extensionsPresent(der(ATTESTATION_2024.attestation))).toBe(false);
    expect(await extensionsPresent(withAuthDataSuffix(encode(new Map())))).toBe(true); // empty map
    expect(await extensionsPresent(withAuthDataSuffix(encode(new Map([["apple_validation_category_01", category(3)]]))))).toBe(true); // partial
    expect(await extensionsPresent(withAuthDataSuffix(encode("junk")))).toBe(true); // not even a map
    await expect(extensionsPresent(withAuthDataSuffix(new Uint8Array([0xff, 0x00])))).rejects.toThrow(); // undecodable
  });

  it("the verifier refuses every present-but-incomplete form", async () => {
    const v = createAttestationVerifier(policyFor({ BACKEND: "dev", ...FIXTURE_APP })!);
    for (const extra of [encode(new Map()), encode(new Map([["apple_bundle_version_01", "1"]])), new Uint8Array([0xff])]) {
      await expect(v.verify(fixture(withAuthDataSuffix(extra)), whenValid)).rejects.toThrow();
    }
  });
});

describe("classification", () => {
  it("legacy: dev development, beta the capped sandbox_store_build, prod store; extended unchanged", () => {
    expect(classify("dev", null)).toBe("development");
    expect(classify("beta", null)).toBe("sandbox_store_build");
    expect(classify("prod", null)).toBe("store");
    expect(classify("beta", 2)).toBe("testflight");
    expect(classify("prod", 2)).toBeNull();
    expect(policyFor({ BACKEND: "prod", TEAM_ID: "T" })).toMatchObject({ categories: [4], allowDevelopment: false });
  });

  it("reads the reported build number from the client's User-Agent", () => {
    expect(reportedBundleVersion("NextSeason/1.0.2.59")).toBe("59");
    expect(reportedBundleVersion("NextSeason/1.1.60 CFNetwork/1")).toBe("60");
    expect(reportedBundleVersion("Mozilla/5.0")).toBeNull();
    expect(reportedBundleVersion(null)).toBeNull();
  });
});

describe("registration", () => {
  const state = async (id: string) => db().prepare(
    `SELECT class, attestation_state, validation_category, bundle_version FROM installations WHERE id = ?`,
  ).bind(id).first();

  it("registers a legacy device with its own attestation state", async () => {
    const c = new Client();
    c.services.attestation.legacy = true;
    const d = await c.register();
    expect(await state(d.installationId)).toEqual({ class: "development", attestation_state: "verified_legacy", validation_category: null, bundle_version: null });
    c.services.attestation.legacy = false;
    const e = await c.register();
    expect(await state(e.installationId)).toMatchObject({ attestation_state: "verified", validation_category: 3 });
  });

  it("the daily report counts legacy installations by class and status (Dec 30 follow-up)", async () => {
    const c = new Client();
    c.services.attestation.legacy = true;
    const a = await c.register();
    await c.register();
    c.services.attestation.legacy = false;
    await c.register(); // extended: not counted
    await db().prepare(`UPDATE installations SET status = 'suspended' WHERE id = ?`).bind(a.installationId).run();
    expect(await reportLegacyAttestations(db())).toEqual({
      legacy: { "development:active": 1, "development:suspended": 1 }, flaggedSandboxStoreLinks: 0,
    });
  });

  it("the switch refuses new legacy registrations only; extended devices and existing credentials are unaffected", async () => {
    const c = new Client();
    c.services.attestation.legacy = true;
    const existing = await c.register();
    await setFlag("legacy_attestation_enabled", "0");
    await expect(c.register()).rejects.toThrow(/register 400/);
    expect((await c.call("GET", "/v1/installations/current", { device: existing })).status).toBe(200);
    c.services.attestation.legacy = false;
    await expect(c.register()).resolves.toBeDefined();
  });

  it("enforces min_bundle_version against the reported build number for legacy devices", async () => {
    const c = new Client();
    c.services.attestation.legacy = true;
    await setFlag("min_bundle_version", "60");
    c.userAgent = "NextSeason/1.0.2.59";
    await expect(c.register()).rejects.toThrow(/register 426/);
    c.userAgent = undefined;
    await expect(c.register()).rejects.toThrow(/register 426/);
    c.userAgent = "NextSeason/1.0.2.60";
    await expect(c.register()).resolves.toBeDefined();
    // Extended devices still use the attested version, whatever they report.
    c.services.attestation.legacy = false;
    c.services.attestation.bundleVersion = "59";
    await expect(c.register()).rejects.toThrow(/register 426/);
  });
});

describe("the switch is journaled: a disable survives a restore", () => {
  it("replays config_set legacy_attestation_enabled = 0 after restoring to before it", async () => {
    const c = new Client();
    const snap = await takeSnapshot(db());
    const [row] = await runSqlFile(journal(), "owner-request.sql", {
      request_id: uuid(), op_id: uuid(), action: "config_set", subject: "config:legacy_attestation_enabled", args_json: JSON.stringify({ value: "0" }),
    });
    expect(row).toBeDefined();
    expect(await runOwnerRequests(c.env)).toEqual({ done: 1 });
    const value = async () => (await db().prepare(`SELECT value FROM config WHERE key = 'legacy_attestation_enabled'`).first<{ value: string }>())?.value;
    expect(await value()).toBe("0");

    const id = uuid();
    await runSqlFile(journal(), "step1-journal.sql", { journal_fence: hex(), restore_id: id });
    await runSqlFile(db(), "step1-main.sql", { fence: hex() });
    await runSqlFile(journal(), "step1b-journal.sql", { restore_id: id });
    await journal().prepare(`UPDATE flags SET drain_started_at = drain_started_at - 660000`).run();
    await runSqlFile(journal(), "step2-journal.sql", { bookmark: "bm", restore_id: id });
    await restoreSnapshot(db(), snap);
    expect(await value()).toBe("1"); // the restored database predates the disable
    await runSqlFile(journal(), "step3-journal.sql", { restore_id: id });
    await runSqlFile(journal(), "step4-request-replay.sql", { restore_id: id });
    expect(await runReplayJob(apiEnv())).toBe("done");
    expect(await value()).toBe("0");
  });
});
