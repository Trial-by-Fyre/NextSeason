// Phase 0 (#23) isolated validation: does Apple's official App Store Server Library
// verify signed data inside workerd? No secrets, no D1, no real customer data.
import { X509Certificate } from "node:crypto";
// The library's jsrsasign dependency seeds its RNG with crypto.getRandomValues at module
// load, which workerd forbids in global scope. Load it lazily inside the handler.
let SignedDataVerifier, Environment, VerificationException, ChainProbe;
async function loadLibrary() {
  if (SignedDataVerifier) return;
  ({ SignedDataVerifier, Environment, VerificationException } = await import("@apple/app-store-server-library"));
  ChainProbe = class extends SignedDataVerifier {
    async probe(leaf, intermediate, date) {
      return this.verifyCertificateChain(this.rootCertificates, new X509Certificate(b(leaf)), new X509Certificate(b(intermediate)), date);
    }
  };
}
import testNotification from "../fixtures/testNotification.js";
import wrongBundleId from "../fixtures/wrongBundleId.js";
import transactionInfo from "../fixtures/transactionInfo.js";
import testCA from "../fixtures/testCA.js";
import * as real from "../fixtures/realAppleChain.js";
import attestDev from "../fixtures/attestation-development.js";
import attestProd from "../fixtures/attestation-production.js";
import { verifyAttestation } from "node-app-attest";

const b = (s) => Buffer.from(s, "base64");


async function timed(name, fn, expectFailure = false) {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { name, ok: !expectFailure, outcome: "accepted", detail: value, ms: Date.now() - t0 };
  } catch (e) {
    const status = e instanceof VerificationException ? `VerificationStatus ${e.status}` : String(e?.message ?? e);
    return { name, ok: expectFailure, outcome: "rejected", detail: status, ms: Date.now() - t0 };
  }
}

function tamper(jws) {
  const [h, p, s] = jws.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  payload.notificationType = "REFUND";
  return [h, Buffer.from(JSON.stringify(payload)).toString("base64url"), s].join(".");
}

export default {
  async fetch(request) {
    await loadLibrary();
    const url = new URL(request.url);
    const online = url.searchParams.get("online") === "1";
    const suite = url.searchParams.get("suite") ?? "all"; // all | storekit | attest | ocsp
    const results = [];
    if (suite === "attest") return runAttest(results);
    if (suite === "ocsp") {
      await ocsp(results);
      return finish(results);
    }
    const sandbox = new SignedDataVerifier([b(testCA)], false, Environment.SANDBOX, "com.example", 1234);

    results.push(await timed("test notification decodes (test CA, sandbox)", async () => {
      const n = await sandbox.verifyAndDecodeNotification(testNotification);
      return { notificationType: n.notificationType, environment: n.data?.environment };
    }));
    results.push(await timed("signed transaction decodes", async () => {
      const t = await sandbox.verifyAndDecodeTransaction(transactionInfo);
      return { productId: t.productId, environment: t.environment };
    }));
    results.push(await timed("wrong bundle ID rejected", () => sandbox.verifyAndDecodeNotification(wrongBundleId), true));
    results.push(await timed("tampered payload rejected", () => sandbox.verifyAndDecodeNotification(tamper(testNotification)), true));
    const prod = new SignedDataVerifier([b(testCA)], false, Environment.PRODUCTION, "com.example", 1234);
    results.push(await timed("sandbox notification rejected by production verifier", () => prod.verifyAndDecodeNotification(testNotification), true));
    const otherApp = new SignedDataVerifier([b(testCA)], false, Environment.PRODUCTION, "com.example", 1235);
    results.push(await timed("wrong appAppleId rejected", () => otherApp.verifyAndDecodeNotification(testNotification), true));

    const realRoot = [b(real.REAL_APPLE_ROOT_BASE64_ENCODED)];
    const effective = new Date(1761962975000); // Oct 2025, inside the real leaf's validity
    results.push(await timed("real Apple chain verifies offline", async () => {
      await new ChainProbe(realRoot, false, Environment.PRODUCTION, "com.example", 1234)
        .probe(real.REAL_APPLE_SIGNING_CERTIFICATE_BASE64_ENCODED, real.REAL_APPLE_INTERMEDIATE_BASE64_ENCODED, effective);
      return "chain valid";
    }));
    results.push(await timed("real Apple chain rejected after leaf expiry", () =>
      new ChainProbe(realRoot, false, Environment.PRODUCTION, "com.example", 1234)
        .probe(real.REAL_APPLE_SIGNING_CERTIFICATE_BASE64_ENCODED, real.REAL_APPLE_INTERMEDIATE_BASE64_ENCODED, new Date("2028-01-01")), true));
    results.push(await timed("test leaf rejected under real Apple root", () =>
      new ChainProbe(realRoot, false, Environment.PRODUCTION, "com.example", 1234)
        .probe(real.REAL_APPLE_SIGNING_CERTIFICATE_BASE64_ENCODED, real.REAL_APPLE_ROOT_BASE64_ENCODED, effective), true));
    if (suite === "storekit") return finish(results);
    if (online) {
      // Online checks fetch Apple's OCSP responders. Must succeed when reachable, fail closed when not.
      results.push(await timed("real Apple chain with OCSP (online checks)", async () => {
        await new ChainProbe(realRoot, true, Environment.PRODUCTION, "com.example", 1234)
          .probe(real.REAL_APPLE_SIGNING_CERTIFICATE_BASE64_ENCODED, real.REAL_APPLE_INTERMEDIATE_BASE64_ENCODED, new Date());
        return "chain valid with OCSP";
      }));
    }
    return runAttest(results);
  },
};

async function ocsp(results) {
  const realRoot = [b(real.REAL_APPLE_ROOT_BASE64_ENCODED)];
  results.push(await timed("real Apple chain with OCSP (online checks)", async () => {
    await new ChainProbe(realRoot, true, Environment.PRODUCTION, "com.example", 1234)
      .probe(real.REAL_APPLE_SIGNING_CERTIFICATE_BASE64_ENCODED, real.REAL_APPLE_INTERMEDIATE_BASE64_ENCODED, new Date());
    return "chain valid with OCSP";
  }));
}

function finish(results) {
  const pass = results.every((r) => r.ok);
  return Response.json({ pass, results }, { status: pass ? 200 : 500 });
}

async function runAttest(results) {
    // App Attest verifier (node-app-attest 2.2.0) on public Apple fixtures (MIT, published with the library).
    const appId = { teamIdentifier: "V8H6LQ9448", bundleIdentifier: "io.uebelacker.AppAttestExample" };
    const att = (f, extra = {}) => verifyAttestation({ attestation: Buffer.from(f.attestation, "base64"), challenge: Buffer.from(f.challenge, "base64"), keyId: f.keyId, ...appId, ...extra });
    results.push(await timed("App Attest development fixture verifies", async () => (await att(attestDev, { allowDevelopmentEnvironment: true })).environment));
    results.push(await timed("App Attest production fixture verifies", async () => (await att(attestProd)).environment));
    results.push(await timed("App Attest development rejected when not allowed", () => att(attestDev), true));
    results.push(await timed("App Attest wrong bundle rejected", () => att(attestProd, { bundleIdentifier: "com.example.other" }), true));
    // The public 2024 fixtures predate Apple's authenticator extensions, so requiring them must reject.
    results.push(await timed("App Attest 2024 fixture rejected when extensions required", () => att(attestProd, { authenticatorExtensions: { required: true } }), true));
    return finish(results);
}
