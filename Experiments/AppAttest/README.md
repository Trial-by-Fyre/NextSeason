# NextSeason App Attest feasibility experiment

This experiment is isolated from the shipping app and the monitoring proof of concept. It uses the bundle ID `com.TrialByFyre.NextSeason.AppAttestPOC`, the local D1 database `nextseason-poc-appattest`, and the Worker name `nextseason-poc-appattest`. Nothing here is deployed. See the [feasibility report](../../Documentation/Reviews/2026-12-11-app-attest-feasibility.md) for findings.

| Path | Contents |
| --- | --- |
| `worker/src/worker.mjs` | Challenge issuance, attestation registration, bearer credential and an optional assertion-protected request. |
| `worker/migrations/` | D1 schema for challenges and anonymous installations. |
| `worker/test/worker.test.mjs` | Local tests with in-memory SQLite. They use real Apple attestation fixtures and a locally generated assertion key. |
| `worker/test/smoke.local.mjs` | Smoke test against `wrangler dev`, which runs the real workerd runtime. |
| `iOS/` | SwiftUI harness for a development-signed physical iPhone. |

## Worker tests

Use Node.js 24 or later. Install the one pinned dependency, then run the tests from `worker/`. Neither command uses a Cloudflare account.

```sh
npm ci --ignore-scripts
npm test
```

For the workerd smoke test, apply the migration and start Wrangler with the App ID of the public fixtures. Then run the smoke script from a second terminal.

```sh
npx wrangler@4 d1 migrations apply DB --local --persist-to .wrangler/state
npx wrangler@4 dev --local --persist-to .wrangler/state --ip 127.0.0.1 --port 8788 \
  --var APP_TEAM_ID:V8H6LQ9448 --var APP_BUNDLE_ID:io.uebelacker.AppAttestExample
node test/smoke.local.mjs
```

The fixture attestation is genuine but its leaf certificate expired in 2024. The expected result is a 403. Wrangler's log should show `certificate outside validity period`. The Worker checks certificate dates only after the library's chain, nonce, key, App ID, counter and environment checks pass.

## Physical iPhone test

App Attest needs a physical device. The simulator reports it as unsupported. The test uses local Wrangler on the Mac over the local network, and needs no hosted resources.

1. In `worker/`, start Wrangler with the configured POC App ID. It listens on all of the Mac's interfaces only while it runs. Use a trusted network.

   ```sh
   npx wrangler@4 dev --local --persist-to .wrangler/state --ip 0.0.0.0 --port 8788
   ```

2. Open [AppAttestPOC.xcodeproj](iOS/AppAttestPOC.xcodeproj) in Xcode. Choose the Trial by Fyre team and the connected iPhone. Automatic signing creates an explicit App ID with the App Attest capability and a development profile if needed. The entitlement selects the App Attest `development` environment.
3. Run the app. Enter `http://<Mac name>.local:8788` and allow local network access when asked.
4. Tap **Register This Installation**, **Check Credential** and **Send Assertion**. Then use the failure checks. The log shows outcomes and error codes only.

For a wrong App ID check, restart Wrangler with `--var APP_BUNDLE_ID:com.TrialByFyre.NextSeason.Wrong`, and register after **Forget Local State**. Expect `attestation_rejected`. Inspect the local database with `npx wrangler@4 d1 execute DB --local --persist-to .wrangler/state --command "SELECT installation_id, environment, sign_count FROM installations"`. Avoid selecting key IDs, public keys, receipts or credential hashes into shared output.

## Cleanup

- Stop Wrangler. Delete `worker/.wrangler/` and `worker/node_modules/`.
- Delete the app from the iPhone. Its Keychain items are device-only. A later reinstall clears any leftovers on first launch.
- If automatic signing created the `com.TrialByFyre.NextSeason.AppAttestPOC` App ID and development profile, remove them in Certificates, Identifiers & Profiles when the harness is retired.
- No Cloudflare resources, secrets, schedules or DNS records exist for this experiment.
