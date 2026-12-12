# Apple App Attest feasibility

NextSeason · December 11, 2026 · [Issue #18](https://github.com/Trial-by-Fyre/NextSeason/issues/18)

## Executive summary

**App Attest is technically feasible on Cloudflare Workers at low cost and moderate complexity.** A maintained MIT library, `node-app-attest` 2.2.0, validated genuine Apple attestations inside workerd under `nodejs_compat`. It ran in local Wrangler with no custom cryptography. On a development-signed physical iPhone, the full flow passed against local Wrangler: key generation, Apple attestation, registration, credential authentication and two assertions. Replay and a wrong bundle ID were rejected. Fourteen local tests and a seven-check workerd smoke test also passed. They covered challenges, registration, credentials, assertions, replay and the main rejection paths. The Worker bundle is 150 KiB gzipped. App Attest itself has no published Apple fee. The Cloudflare cost of registration is negligible relative to the ~$5/month platform estimate.

**Still unverified:** the production environment (TestFlight/App Store), hosted Workers execution, and Apple failure modes that cannot be induced, such as outages, throttling and lost keys after restore (see [Outstanding risks](#outstanding-risks-and-unverified-assumptions)).

**Recommendation (for architecture review, not adoption):** use App Attest at registration and then a device-bound installation credential (option B below). Make attestation *required by default but fail-soft*. Unsupported devices and Apple outages get a provisional registration under stricter rate and Watchlist limits, upgraded once attestation succeeds. Defer per-request assertions. Rate limiting, Watchlist caps, StoreKit entitlement checks and provider quota guards remain the primary cost controls. App Attest raises the cost of automated registration; it does not bound spend.

## Relevant Apple requirements

Sources: [Establishing your app's integrity](https://developer.apple.com/documentation/devicecheck/establishing-your-app-s-integrity) · [Validating apps that connect to your server](https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server) · [Preparing to use the App Attest service](https://developer.apple.com/documentation/devicecheck/preparing-to-use-the-app-attest-service) · [DCAppAttestService](https://developer.apple.com/documentation/devicecheck/dcappattestservice) · [DCError.Code](https://developer.apple.com/documentation/devicecheck/dcerror-swift.struct/code) · [Assessing fraud risk](https://developer.apple.com/documentation/devicecheck/assessing-fraud-risk) · [App Attest environment entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.devicecheck.appattest-environment)

| Topic | Requirement |
| --- | --- |
| Availability | iOS 14+. Check `DCAppAttestService.isSupported` and "gracefully bypass" when false. Only some app extension types are supported. NextSeason targets iOS 18, so OS version is not a constraint. Simulator behavior is not documented on these pages. |
| Key and attestation | `generateKey()` creates a Secure Enclave key and returns its key ID. `attestKey(_:clientDataHash:)` asks Apple to certify it. The result is a CBOR object with a two-certificate `x5c` chain, `authData` and a receipt. |
| Server attestation validation | Verify the chain to Apple's App Attestation Root CA. Recompute `nonce = SHA256(authData ‖ SHA256(clientData))` and compare it with certificate extension `1.2.840.113635.100.8.2`. Check `SHA256(public key) == keyId`, `rpIdHash == SHA256(TeamID.bundleID)`, `counter == 0`, environment AAGUID and `credentialId == keyId`. Store the public key and receipt per installation. Ensure the key is not already bound to another registration. |
| Assertions | `generateAssertion(_:clientDataHash:)` signs per request. The server verifies the signature over `SHA256(authenticatorData ‖ SHA256(clientData))`, the RP ID, a counter strictly greater than the stored one, and the embedded challenge. |
| Challenges | Server-generated, unique, one-time, at least 16 bytes. The server must retain them to compare later. |
| Key lifecycle | Keys survive app updates. Reinstallation, device migration and restore from backup lose them. The app then needs a new key. Apple recommends one key per user per device. Generate new keys only for those events. On `serverUnavailable`, retry later with the same key. On other attestation errors, discard the key and generate a new one. |
| Environments | `development` or `production` via the entitlement. Development builds ignore the default and use the sandbox when omitted. TestFlight and App Store builds always use production. Keys and receipts do not cross environments. The AAGUID distinguishes them. |
| Rate limits | Roll out gradually. Keep `attestKey` traffic below about 100 requests/second across all installs. Apple may throttle, so back off. Assertions have no published limit. |
| Fraud metric (optional) | The stored receipt can be exchanged at `data.appattest.apple.com` (or the `data-development` host) for a 30-day count of attested keys on the device. It needs a DeviceCheck-enabled key JWT. Not prototyped. |
| Cost | Apple's pages list no fee. Use requires the Apple Developer Program membership NextSeason already has. |

## Cloudflare compatibility findings

| Need | Finding | Evidence |
| --- | --- | --- |
| CBOR decoding | `cbor2` (pure JS, via the library) | Real fixtures decoded in Node and workerd. |
| X.509 chain and Apple extension | `node:crypto` `X509Certificate` and `verify` plus `pkijs`/`asn1js` for the nonce extension | A real Apple chain (a P-384 intermediate signing a P-256 leaf) verified in local workerd. Cloudflare lists no relevant `node:crypto` exceptions. [Workers node:crypto](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/) |
| Signature verification | ECDSA P-256 with DER signatures via `node:crypto` `createVerify` | An assertion signed by a locally generated key verified in workerd. Web Crypto ECDSA expects raw `r‖s`, which matters only for a Web Crypto-based alternative. [Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/) |
| Secure challenge generation | `crypto.getRandomValues` (32 bytes) and `crypto.randomUUID` | Test asserts length and uniqueness. |
| Atomic challenge consumption | One `UPDATE … WHERE consumed_at IS NULL AND expires_at > now … RETURNING` | Reuse, expiry, wrong purpose and wrong installation tested in SQLite and workerd. D1 executes each database's queries serially. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| Counter persistence | Compare-and-set `UPDATE … WHERE sign_count < ?new RETURNING` | A stale concurrent update is refused, so the counter never rolls back (SQLite test). |
| Size and limits | 931 KiB raw, 150 KiB gzipped bundle | `wrangler deploy --dry-run`. Within the Free 3 MB compressed limit. CPU time per verification was not measured. Workers Free allows 10 ms CPU per request, and Paid is far higher. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |

## Library evaluation

| Candidate | Status | Assessment |
| --- | --- | --- |
| **`node-app-attest` 2.2.0** ([repo](https://github.com/uebelack/node-app-attest)) | MIT. Latest release Nov 13, 2026. One open feature request. Dependencies: `cbor2` (MIT), `pkijs` and `asn1js` (BSD-3-Clause). `npm audit`: 0 vulnerabilities. | **Selected for the POC.** It is small (≈530 lines), readable, tested with real Apple fixtures, and implements every attestation and assertion step except the challenge comparison. Gaps the POC fills: certificate validity dates are not checked; challenge comparison and atomic counter storage are left to the caller. Counters are read as signed 32-bit values, which would fail above 2³¹ assertions (not a practical concern). It is maintained by a single developer, many recent commits are AI-assisted, and its `engines` field says Node ≥ 24. Pin exactly and review diffs on upgrade. |
| `appattest-checker-node` 1.0.3 | Apache-2.0. Last published Oct 2024. | Older `@peculiar/x509` 1.x and `cbor` dependencies. Not selected for maintenance reasons. Not run. |
| `dryan-org/app-attest-worker` | `UNLICENSED`, private, 0 stars | Web Crypto design with a validity-date check, but it has no licence to use. Useful as a reference only. |
| `@simplewebauthn/server` 14.2.0 | MIT, active, Workers-compatible | Supports WebAuthn's `apple` format, not App Attest's `apple-appattest`. Not applicable. |
| Custom code on `@peculiar/x509` + `cbor-x` | All maintained, MIT | Feasible (pure Web Crypto), but it adds security-critical code we would own. Keep as a fallback if `nodejs_compat` or the selected library becomes a problem. |

## Proof-of-concept architecture

The code is in [Experiments/AppAttest](../../Experiments/AppAttest/README.md) and was not deployed. It runs as one Worker with one D1 database, has no Queue, and is isolated from the monitoring POC.

1. `POST /v1/challenges {purpose:"attest"}` stores 32 random bytes with a five-minute expiry.
2. The app calls `generateKey()` and keeps the key ID in the Keychain as device-only.
3. The app calls `attestKey(keyId, SHA256(challenge bytes))`.
4. `POST /v1/installations {challengeId, keyId, attestation}`. The Worker **consumes the challenge first**, so a rejected attempt cannot retry it.
5. The Worker runs `verifyAttestation` with the configured Team ID, bundle ID and environment policy, then checks certificate validity dates.
6. It inserts an anonymous installation with `key_id UNIQUE`, the public key, the environment, `sign_count = 0` and the receipt.
7. It returns `nsi_<32 random bytes>` once. Only its SHA-256 is stored. The app keeps it in the Keychain with `AfterFirstUnlockThisDeviceOnly`.
8. `GET /v1/installations/current` authenticates with `Authorization: Bearer`.
9. Optionally, `POST /v1/challenges {purpose:"assert"}` (authenticated) issues a challenge bound to that installation. The app signs JSON client data containing the challenge ID, challenge, installation ID and action. The Worker consumes the challenge, compares the fields, verifies the assertion and advances the counter by compare-and-set.

No personal data, device name or APNs token is stored. Logs record event names and library rejection reasons only. A scheduled purge deletes challenges a day after expiry. Rate limiting is intentionally absent from the POC.

The iOS harness has five SwiftUI files, written using the `swiftui-pro` and `swift-concurrency-pro` guidance. It builds under Swift 6 strict concurrency for iOS 18. A first-launch marker clears Keychain items left from a previous install. Keychain items can survive app deletion; App Attest keys do not.

## Test results and supporting evidence

**Evidence levels.** *Local* means Node 24 with in-memory SQLite. *workerd* means `wrangler dev` 4.173.1 with local D1. *Device* means a physical iPhone. *Docs* means derived from documentation only.

| Scenario | Result | Level |
| --- | --- | --- |
| Challenge issuance: 32 bytes, unique, five-minute expiry. Bad purpose → 400. Assert challenge without credential → 401 | Pass | Local, workerd |
| Genuine development attestation registers; credential stored hashed; GET with credential → 200; bad or missing credential → 401 | Pass | Local (fixture with clock set to 2024) |
| Genuine attestation chain, nonce, key, App ID, counter and AAGUID verified inside workerd | Pass. Reached the later date check, which rejected the expired 2024 leaf as designed. | workerd |
| Production attestation accepted; development rejected when disallowed (`development environment is not allowed`) | Pass | Local |
| Wrong Team ID or bundle ID → `appId does not match` | Pass | Local. Bundle ID also on device. |
| Tampered `authData` → `nonce does not match`; non-CBOR → `invalid attestation`; wrong key ID → `keyId does not match`; non-base64 → 400 | Pass | Local |
| Attestation over a different challenge → 403, then that challenge → `challenge_invalid` | Pass | Local |
| Reused, expired (301 s), unknown and wrong-purpose challenge → `challenge_invalid` | Pass | Local. Reuse also in workerd. |
| Same App Attest key registered twice → 409 `key_already_registered`, one row | Pass | Local |
| Expired leaf certificate at registration time → rejected | Pass | Local, workerd |
| Valid assertions advance the counter (1, then 5) | Pass | Local, workerd |
| Exact replay → `challenge_invalid`. Old assertion with new client data → `invalid signature`. Non-increasing counter → `invalid signCount`. Other key → `invalid signature`. Other RP ID → `appId does not match`. Altered action or challenge echo → `client data mismatch`. | Pass | Local. Replay also in workerd. |
| Assertion challenge issued to another installation → `challenge_invalid` | Pass | Local |
| Concurrent counter race: stale update refused, counter stays at 7 | Pass | Local (simulated) |
| `isSupported == true`; `generateKey`, then `attestKey` returned a 5,904-byte attestation in 0.91 s; Worker registered a **development** installation for `JTVUXCB28U.com.TrialByFyre.NextSeason.AppAttestPOC` | Pass | Device |
| Credential authenticated a later request (`GET /v1/installations/current` → 200) | Pass | Device |
| Two `generateAssertion` calls accepted; stored counter 1, then 2, matching the device | Pass | Device |
| Exact replay of the second assertion → 403 `challenge_invalid` | Pass | Device |
| Re-attesting the already-attested key: Apple returned `DCError.invalidInput`, and the server received no second registration | Observed | Device. Undocumented by Apple. |
| New key attested for the real App ID, Worker configured with the wrong bundle ID → 403, logged `appId does not match` | Pass | Device |
| Worker logs contained event names, environment and rejection reasons only | Pass | Device run, Wrangler log reviewed |
| `isSupported == false` in Simulator | **Not run.** The simulator access prompt went unanswered. | Docs and community reports only |
| `serverUnavailable`, throttling, `invalidKey` after restore, reinstall behavior | **Not run.** These cannot be induced on demand. The harness clears an invalid key and resets after reinstall. | Docs |

Commands: `npm test` (14 passed) and `node test/smoke.local.mjs` (7 passed) in `Experiments/AppAttest/worker`. The iOS harness built for the Simulator with `xcodebuild` (BUILD SUCCEEDED, no Swift warnings).

**Device run (December 11, 16:19–16:24 PST).** The owner ran the harness from Xcode on a development-signed iPhone. The phone reached `wrangler dev` on the Mac over the local network using the Mac’s `.local` hostname. The owner reported the app log, and the Wrangler log and redacted D1 queries confirmed the server side. The local database also holds one row seeded by the earlier smoke test with a throwaway key. It is separate from the device registration and is excluded from the results above. The iPhone model and iOS version were not recorded.

## Security benefits and limitations

**Benefits.** A registration must come from a genuine Apple device running our signed app, with a Secure Enclave key Apple vouches for. Scripts, emulators and modified builds cannot fabricate registrations. One-time challenges prevent replay. Each key registers at most once, so mass registration needs mass genuine devices or app reinstalls.

**Limitations.**

- **It bounds attackers by real devices, not by count.** A person with one iPhone can reinstall repeatedly to get new keys. Apple's receipt risk metric (keys per device over 30 days) addresses this but was not prototyped.
- **The credential is the real long-term secret.** After registration, attestation protects nothing unless sensitive requests also carry assertions. Device-only Keychain storage limits theft, but a jailbroken device could extract the credential. Assertions bind requests to the Secure Enclave key, which cannot be extracted.
- **The fallback reopens the door.** If unsupported devices or Apple outages fall back to unattested registration, an attacker claims to be unsupported. Fallback must therefore be strictly limited: low Watchlist cap, tight per-IP and global rate limits, no entitlement-dependent features, and an upgrade to attested status later.
- **It is not authorization.** It proves app integrity, not entitlement. StoreKit verification, Watchlist limits, provider quota guards and rate limits remain required (see [Issue #18](https://github.com/Trial-by-Fyre/NextSeason/issues/18#issuecomment-7639357070)).
- **Development builds are a weaker tier.** Production should reject the development AAGUID (`ALLOW_DEVELOPMENT_ENVIRONMENT` off in production).

## Architectural alternatives

| | A. Credentials + rate limiting only | **B. App Attest at registration, then credential** | C. B plus assertions on sensitive requests |
| --- | --- | --- | --- |
| Blocks scripted mass registration | Weakly (IP-based limits; botnets evade them) | Yes, subject to the fallback policy | Yes |
| Protects later requests if credential is stolen | No | No | Yes, for asserted endpoints |
| Client complexity | Minimal | +1 key generation and attestation, Keychain lifecycle | Plus one assertion and challenge round trip per protected request |
| Server complexity | Low | Library, challenge table, environment policy, fallback tier | Plus counter compare-and-set, per-request challenge (an extra request each time) |
| Apple dependency at runtime | None | Registration only | Every protected request (local signing, no Apple network call) |
| Failure modes added | — | Unsupported devices, Apple outages, throttling, lost keys | Plus counter races between concurrent requests and lost keys forcing re-registration |

For about 1,000 users, abuse risk is low, but each registered show consumes metered MotN quota. **B** gives most of the protection for a bounded one-time cost. **C** suits only a few endpoints whose misuse costs money, such as adding many monitored shows. It is easy to add later because B already stores the public key and counter. Revisit C if credential theft or replay is observed.

**Fallback policy (product decision needed).** Suggested approach:

- **Unsupported device:** grant a provisional registration under stricter limits. NextSeason's iOS 18 audience makes this rare.
- **`serverUnavailable` or throttling:** grant a provisional registration and retry attestation in the background with the same key.
- **Other errors:** generate a new key and retry once, then fall back to provisional.

Also add a server-side kill switch that turns off provisional registrations if abuse appears.

## Estimated implementation complexity

| Area | Estimate | Notes |
| --- | --- | --- |
| Worker registration with attestation | 2–3 days | POC code is a starting point. Add rate limits, provisional tier and upgrade path, environment policy, structured errors. |
| iOS client | 2–3 days | Key and Keychain lifecycle, reinstall detection, retry and backoff, error mapping, registration state in the monitoring flow. Needs `swift-testing-pro` tests with an injectable attest service. |
| Assertions (option C) | +2 days | Per-request challenge round trip, counter handling, re-registration on `invalidKey`. |
| Receipt risk metric (optional) | +1–2 days | Uses a DeviceCheck key JWT, receipt refresh schedule and a scheduled job. |
| Verification | 2 days | Physical-device matrix in development and TestFlight production, restore and reinstall checks. |

Risk classification for production work: **High** under [FEATURE_DEVELOPMENT.md](../../FEATURE_DEVELOPMENT.md). It involves security, identity lifecycle, and external platform behavior. Independent design review is required before implementation.

## Operating costs and maintenance

- **Apple:** no published fee. Throttling is the practical limit, at about 100 attestations/s, far above NextSeason's scale.
- **Cloudflare:** each registration takes about 3 Worker requests and about 4 D1 row writes. At 1,000 installations plus reinstalls, monthly use is a few thousand requests and rows, well within the Workers Paid inclusions already in the ~$5/month estimate. Challenge rows are purged daily. Per-request CPU for verification is unmeasured. Confirm it on the hosted runtime before relying on Workers Free.
- **Maintenance:** Track the pinned library and its two cryptographic dependencies, and re-run the fixture and device tests on upgrade. Watch Apple root and intermediate certificate changes; the intermediate expires March 2030 and the root in 2045. Watch `nodejs_compat` behavior changes when the compatibility date advances. Monitor attestation failure rates by reason, the share of provisional registrations, and 409 duplicates.

## Recommended approach

1. The development-environment device test passed. Repeat it with a TestFlight build to cover the production environment before implementation.
2. Adopt option B with fail-soft provisional registration, subject to architecture review and a product decision on fallback limits.
3. Build rate limiting, Watchlist caps and provider quota guards first. They are needed regardless.
4. Defer assertions and the receipt risk metric. Design the schema so both can be added without migration (public key, counter and receipt are already stored).
5. Pin `node-app-attest`, keep our certificate date check, and keep the Web Crypto custom path as a documented fallback.

## Outstanding risks and unverified assumptions

- **One device run.** The physical-device test covered one iPhone, one session and the development environment only. Background, locked-device and poor-network behavior were not exercised.
- **Simulator `isSupported`** is unverified locally.
- **Apple failure modes** (`serverUnavailable`, throttling, `invalidKey` after restore) cannot be induced. Handling follows Apple's documentation and is untested.
- **Production environment:** TestFlight/App Store builds use the production AAGUID. That path was tested with a third-party fixture only.
- **Hosted runtime:** CPU time, the Free-plan 10 ms CPU limit and deployed `nodejs_compat` parity are unmeasured. Only local workerd ran.
- **Lost registration response.** On the device, Apple refused to attest an already-attested key (`DCError.invalidInput`), so re-attesting the same key is not a recovery path. If a registration response is lost, the client should discard the key and generate a new one. The server may leave an orphaned registration, which needs the same bounded cleanup as reinstalls. Apple does not document this behavior, so it may change. The POC client reuses a stored key only before it has been attested successfully; a production client must track that state explicitly.
- **Backup restore.** Keychain items are device-only and UserDefaults restore with the backup, so a restore to a new device starts without a credential. That matches the agreed direction of a new registration. Restore to the *same* device was not tested.
- **Old registrations** from reinstalls and restores accumulate. Bounded cleanup, as agreed in #18, still needs a retention rule.

## Experimental resource cleanup

Nothing was deployed. There are no Cloudflare Workers, D1 databases, secrets, schedules, routes or DNS changes. Locally:

- Remove `Experiments/AppAttest/worker/.wrangler/` and `worker/node_modules/`. Both are ignored by git.
- Delete the AttestPOC app from the iPhone. If Xcode created the `com.TrialByFyre.NextSeason.AppAttestPOC` App ID and development profile, remove them when the harness is retired.
- The library source review copy is in a temporary scratch directory outside the repository.

Recorded by Claude Code (Opus 5.5).
