#!/usr/bin/env node
// Asks Apple whether an APNs key, team, topic and host belong together (#27
// §3.7, V-2). Runs on the owner's computer, before the key is given to the push
// Worker. Each request goes to a made-up device token, so no phone gets anything.
// It changes nothing, and prints neither the key nor a token.
//
// Usage: scripts/ops/push-check.mjs <dev|beta|prod> --key-id ID --key-file PATH
//          [--topic TOPIC]   another app than NextSeason
//          [--compare]       also a wrong key, a wrong topic and the other host,
//                            to see what Apple's answer to this check can prove

import { generateKeyPairSync, randomBytes, sign, createPrivateKey, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:http2";
import { parseArgs } from "node:util";

const TEAM = "JTVUXCB28U";
const SANDBOX = "api.sandbox.push.apple.com", PRODUCTION = "api.push.apple.com";

let options;
try {
  options = parseArgs({
    allowPositionals: true,
    options: { "key-id": { type: "string" }, "key-file": { type: "string" }, topic: { type: "string" }, compare: { type: "boolean" } },
  });
} catch { options = { values: {}, positionals: [] }; }
const { values: v, positionals: [backend, extra] } = options;
if (!["dev", "beta", "prod"].includes(backend) || extra || !/^[A-Z0-9]{10}$/.test(v["key-id"] ?? "") || !v["key-file"]) {
  console.error("Usage: push-check.mjs <dev|beta|prod> --key-id ID --key-file PATH [--topic TOPIC] [--compare]");
  process.exit(2);
}
let key;
try { key = createPrivateKey(readFileSync(v["key-file"])); } catch { console.error("The key file can't be read as a private key."); process.exit(2); }
const topic = v.topic ?? "com.TrialByFyre.NextSeason";
const host = backend === "dev" ? SANDBOX : PRODUCTION;

const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function providerToken(privateKey) {
  const input = `${part({ alg: "ES256", kid: v["key-id"] })}.${part({ iss: TEAM, iat: Math.floor(Date.now() / 1000) })}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** One background push that expires at once, to a token nobody has. */
function ask(to, token, forTopic) {
  return new Promise((resolve) => {
    // For trying the script out without Apple.
    const session = connect(process.env.PUSH_CHECK_ORIGIN ?? `https://${to}`);
    const done = (answer) => { clearTimeout(timer); session.destroy(); resolve(answer); };
    const timer = setTimeout(() => done({ status: null, reason: "no answer in 10 seconds" }), 10_000);
    session.on("error", (e) => done({ status: null, reason: e.code ?? "connection failed" }));
    const request = session.request({
      ":method": "POST", ":path": `/3/device/${randomBytes(32).toString("hex")}`, authorization: `bearer ${token}`,
      "apns-topic": forTopic, "apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0", "apns-id": randomUUID(),
    });
    let status = null, text = "";
    request.on("response", (h) => { status = h[":status"]; });
    request.on("data", (d) => { if (text.length < 2000) text += d; });
    request.on("error", (e) => done({ status: null, reason: e.code ?? "request failed" }));
    request.on("end", () => {
      let reason = null;
      try { reason = JSON.parse(text).reason; } catch { /* not from Apple */ }
      done({ status, reason: /^[A-Za-z]{1,40}$/.test(reason ?? "") ? reason : "unreadable" });
    });
    request.end(JSON.stringify({ aps: { "content-available": 1 } }));
  });
}
const show = (what, a) => console.log(`${what.padEnd(34)} ${a.status ?? "-"}  ${a.reason}`);

const good = providerToken(key);
const real = await ask(host, good, topic);
show(`${backend}: your key, ${topic}`, real);
if (v.compare) {
  const other = host === SANDBOX ? PRODUCTION : SANDBOX;
  const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  show("a different key, same key ID", await ask(host, providerToken(stranger), topic));
  show("a topic that isn't ours", await ask(host, good, `${topic}.nope${randomBytes(3).toString("hex")}`));
  show(other === PRODUCTION ? "your key, Apple's production host" : "your key, Apple's sandbox host", await ask(other, good, topic));
}
// The made-up token is the only thing that may be wrong.
const ok = real.status === 400 && real.reason === "BadDeviceToken";
console.log(ok
  ? "\nApple objected only to the made-up device token. Key, team and host are accepted. Apple doesn't check the topic this way (V-2): only a real alert shows that the key may use it."
  : real.status === null ? "\nApple couldn't be reached, so this says nothing about the key."
    : "\nApple objected to something else. Don't use this key and topic together yet.");
process.exit(ok ? 0 : 1);
