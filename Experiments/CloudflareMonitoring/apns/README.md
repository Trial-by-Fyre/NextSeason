# NextSeason APNs sandbox experiment

The app and Worker are isolated from the shipping NextSeason target. The test topic is `com.TrialByFyre.NextSeason.APNsSandbox`. The Worker sends only through the APNs sandbox and has no HTTP handler. Each unexpired D1 run ID can be claimed once.

## iPhone setup

Open [APNsSandbox.xcodeproj](iOS/APNsSandbox.xcodeproj) in Xcode. Connect and unlock the designated physical iPhone. Choose the Trial by Fyre development team and the connected iPhone. Let Xcode use the existing development certificate and device registration if they are available. If provisioning needs updating, limit changes to the sandbox bundle ID and the designated device. This target requires an explicit push-enabled App ID and a development profile. Check the signed app's `aps-environment` entitlement for `development` before testing.

Run the app from Xcode and tap **Register This iPhone**. The test app requests alert permission, then calls UIKit's APNs registration API. Registration status is visible in the app. The token is placed in a file protected while the iPhone is locked. It is excluded from backup by storing it in the app's cache directory.

For transfer, use `xcrun devicectl device copy from` with the designated device, domain type `appDataContainer`, domain identifier `com.TrialByFyre.NextSeason.APNsSandbox`, and source `Library/Caches/apns-device-token`. Keep the phone unlocked. Copy into a private temporary directory on the Mac, then stream the file to the isolated Worker's `APNS_DEVICE_TOKEN` secret over standard input and remove the temporary copy. Keep the token out of console output, chat, and version control.

## Worker and verification

Use an eligible sandbox APNs signing key. Prefer an existing key authorized for the test topic and use a sandbox topic-specific key if a new key is required. Store the private key in the isolated Worker's `APNS_PRIVATE_KEY` secret. Set the matching `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_TOPIC`, with public routes and previews disabled. The test can reuse the existing isolated D1 binding with the separate table defined in `001-sandbox.sql`. Apply the SQL only to the POC database.

For a controlled send, pair the configured `APNS_RUN_ID` with one explicitly armed, short-lived D1 row. The scheduled handler claims that row before sending. The app displays the validation code from received foreground test alerts and requests a banner and Notification Center entry. Record APNs status and request ID separately from what the designated iPhone actually displayed. A claimed row with no recorded result warrants investigation before arming a new attempt.

Run the local fixtures with `node --test worker.test.mjs` from this directory. The tests use a disposable key and simulated APNs responses. The D1 claim SQL is executed against local SQLite. Hosted HTTP/2 transport and physical device receipt require the controlled send.

After the test, remove only the sandbox Worker's schedules and secrets, and uninstall the isolated app when it is no longer needed. Preserve the redacted D1 result and original hosted monitoring evidence for review.
