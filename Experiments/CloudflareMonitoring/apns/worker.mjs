const sandboxHost = "https://api.sandbox.push.apple.com";
const testTopic = "com.TrialByFyre.NextSeason.APNsSandbox";
const encoder = new TextEncoder();
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function providerToken({ APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY }, now) {
  const pem = APNS_PRIVATE_KEY.trim();
  const match = /^-----BEGIN PRIVATE KEY-----\s+([\w+/=\s]+?)\s+-----END PRIVATE KEY-----$/.exec(pem);
  if (!match) throw new Error("Expected a PKCS#8 private key");
  const bytes = Uint8Array.from(atob(match[1].replace(/\s/g, "")), (character) => character.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  const encode = (value) => base64url(encoder.encode(JSON.stringify(value)));
  const protectedInput = encode({ alg: "ES256", kid: APNS_KEY_ID })
    + "." + encode({ iss: APNS_TEAM_ID, iat: Math.floor(now / 1000) });
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(protectedInput),
  );
  return protectedInput + "." + base64url(new Uint8Array(signature));
}

function decision(status, reason) {
  if (status === 200) return "accepted";
  if (reason === "TooManyProviderTokenUpdates") return "check-token-refresh";
  if (status === 429) return "rate-limited";
  if (status >= 500) return "temporary-apns-error";
  if (status === 403) return "authentication-or-permission";
  if (status === 410 || reason === "BadDeviceToken") return "device-token";
  if (["BadTopic", "DeviceTokenNotForTopic", "TopicDisallowed"].includes(reason)) return "topic-or-environment";
  return "rejected";
}

export async function submit(env, requestId, send = fetch, now = Date.now()) {
  const inputValid = /^[A-Z0-9]{10}$/.test(env.APNS_KEY_ID ?? "")
    && /^[A-Z0-9]{10}$/.test(env.APNS_TEAM_ID ?? "")
    && /^(?:[a-f0-9]{2}){8,256}$/i.test(env.APNS_DEVICE_TOKEN ?? "")
    && uuid.test(requestId) && env.APNS_TOPIC === testTopic
    && typeof env.APNS_PRIVATE_KEY === "string";
  if (!inputValid) return { outcome: "invalid-test-configuration" };

  let jwt;
  try {
    jwt = await providerToken(env, now);
  } catch {
    return { outcome: "key-signing-failed" };
  }

  let response;
  try {
    response = await send(sandboxHost + "/3/device/" + env.APNS_DEVICE_TOKEN, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        authorization: "bearer " + jwt,
        "apns-topic": testTopic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": "0",
        "apns-id": requestId,
        "content-type": "application/json",
      },
      body: JSON.stringify({ aps: { alert: {
        title: "NextSeason APNs Sandbox",
        body: "Validation " + requestId.slice(0, 8),
      } } }),
    });
  } catch {
    // The network can fail after APNs accepts a request. Never resend automatically.
    return { outcome: "transport-outcome-unknown", requestId };
  }

  // The body and headers are untrusted. Capture only bounded diagnostics.
  const knownReasons = [
    "BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered", "ExpiredToken",
    "BadTopic", "TopicDisallowed", "BadEnvironmentKeyIdInToken", "ExpiredProviderToken",
    "InvalidProviderToken", "MissingProviderToken", "UnrelatedKeyIdInToken", "Forbidden",
    "TooManyRequests", "TooManyProviderTokenUpdates", "InternalServerError",
    "ServiceUnavailable", "Shutdown", "MissingTopic", "BadPriority", "BadPath",
  ];
  let reason = null;
  if (response.status !== 200) {
    const payload = await response.json().catch(() => null);
    reason = knownReasons.includes(payload?.reason) ? payload.reason : "unrecognized";
  }
  const responseId = response.headers.get("apns-id");
  return {
    outcome: decision(response.status, reason),
    status: response.status,
    reason,
    requestId,
    apnsId: uuid.test(responseId ?? "") ? responseId : null,
  };
}

export default {
  async scheduled(_controller, env) {
    const now = Math.floor(Date.now() / 1000);
    // Claim before the network request. If recording the result fails, the
    // durable claim remains, and a second cron run cannot send the same alert.
    const claim = await env.DB.prepare(`
      UPDATE apns_sandbox_runs SET started_at = ?
      WHERE run_id = ? AND started_at IS NULL AND expires_at > ?
      RETURNING run_id
    `).bind(now, env.APNS_RUN_ID, now).first();
    if (!claim) return;
    const result = await submit(env, claim.run_id);
    await env.DB.prepare(`
      UPDATE apns_sandbox_runs SET finished_at = ?, result = ? WHERE run_id = ?
    `).bind(Math.floor(Date.now() / 1000), JSON.stringify(result), claim.run_id).run();
    console.log({ stage: "apns-sandbox", ...result });
  },
};
