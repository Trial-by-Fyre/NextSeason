//
//  BackendRegistrationTests.swift
//  NextSeasonTests
//

import CryptoKit
import Foundation
import StoreKit
import Synchronization
import Testing

@testable import NextSeason

@Suite(.timeLimit(.minutes(1)))
struct BackendRegistrationTests {
    // MARK: Off switch

    @Test("With the flag off, no trigger touches the network, App Attest, or storage")
    func disabledClientDoesNothing() async {
        let harness = BackendHarness()
        harness.secrets.seed("leftover", for: .credential)
        let client = harness.client(isEnabled: false)

        await client.activate()
        await client.networkDidRecover()
        await client.watchlistDidChange()
        await client.entitlementsDidChange()
        await client.pushRegistrationDidChange(
            BackendPushRegistration(authorizationStatus: "authorized", token: Data([1])))
        await client.setCountry("CA")
        await client.rotateCredential()
        await client.requestDeletion()
        await client.registerAgain()

        #expect(await harness.server.requests.isEmpty)
        #expect(harness.attestor.keyCount == 0)
        #expect(harness.secrets.writeCount == 0)
        #expect(harness.secrets.items.count == 1)
        #expect(harness.stateStore.load() == nil)
        #expect(harness.stateStore.hasLaunchMarker == false)
    }

    @Test("The flag defaults to off and is never on under UI tests or the recovery fixture")
    func flagDefaults() {
        let on = [BackendFeatureFlag.key: true]
        #expect(
            BackendFeatureFlag.isEnabled(
                infoDictionary: [:], launchOverride: false, isUITesting: false,
                isRecoveryFixture: false) == false)
        #expect(
            BackendFeatureFlag.isEnabled(
                infoDictionary: on, launchOverride: false, isUITesting: false,
                isRecoveryFixture: false))
        #expect(
            BackendFeatureFlag.isEnabled(
                infoDictionary: on, launchOverride: true, isUITesting: true,
                isRecoveryFixture: false) == false)
        #expect(
            BackendFeatureFlag.isEnabled(
                infoDictionary: on, launchOverride: true, isUITesting: false,
                isRecoveryFixture: true) == false)
    }

    @MainActor
    @Test("This build ships with the flag off, so the app composes no backend runtime")
    func shippedConfigurationIsOff() {
        #expect(BackendFeatureFlag.isEnabled == false)
        #expect(BackendRuntime.makeIfEnabled(repository: InMemoryWatchlistRepository()) == nil)
    }

    // MARK: Routing

    @Test(
        "A verified app transaction selects the backend",
        arguments: [
            (AppStore.Environment.xcode, BackendName.dev), (.sandbox, .beta), (.production, .prod),
        ])
    func routing(environment: AppStore.Environment, expected: BackendName) {
        #expect(BackendName(environment: environment, isVerified: true) == expected)
        #expect(BackendName(environment: environment, isVerified: false) == nil)
    }

    @Test("Without a verified app transaction the client does not register")
    func unverifiedDoesNotRegister() async {
        let harness = BackendHarness()
        await harness.client(backend: nil).activate()
        #expect(await harness.server.requests.isEmpty)
        #expect(harness.attestor.keyCount == 0)
    }

    @Test("An existing registration keeps its backend while verification is unavailable")
    func registeredClientSurvivesUnavailableVerification() async {
        let harness = BackendHarness()
        _ = await harness.registeredClient()
        await harness.client(backend: nil).activate()
        let requests = await harness.server.requests
        #expect(requests.isEmpty == false)
        #expect(requests.allSatisfy { $0.backend == .beta })
    }

    @Test("Changing backend registers again and never sends the old credential there")
    func backendChangeResets() async throws {
        let harness = BackendHarness()
        _ = await harness.registeredClient()
        let old = try #require(harness.secrets.items[.credential])
        await harness.client(backend: .prod).activate()

        let requests = await harness.server.requests
        #expect(requests.allSatisfy { $0.backend == .prod })
        #expect(
            requests.allSatisfy { $0.credential != String(decoding: old, as: UTF8.self) })
        #expect(harness.secrets.items[.backendName] == Data("prod".utf8))
    }

    // MARK: Reinstall

    @Test("A first launch wipes Keychain items left by an earlier install")
    func reinstallWipes() async {
        let harness = BackendHarness()
        for item in BackendSecretItem.allCases { harness.secrets.seed("old", for: item) }
        let client = harness.client(backend: nil)
        await client.activate()
        #expect(harness.secrets.items.isEmpty)
        #expect(harness.stateStore.hasLaunchMarker)
        #expect(await client.state.phase == .unregistered)
    }

    @Test("A locked Keychain is not mistaken for a reinstall")
    func lockedKeychainDoesNotWipe() async {
        let harness = BackendHarness()
        harness.secrets.seed("old", for: .credential)
        harness.secrets.isLocked = true
        await harness.client().activate()
        harness.secrets.isLocked = false
        #expect(harness.secrets.items.count == 1)
        #expect(harness.stateStore.hasLaunchMarker == false)
        #expect(await harness.server.requests.isEmpty)
    }

    @Test("State restored without its Keychain items registers as a new installation")
    func restoredBackupReregisters() async {
        var state = BackendState()
        state.phase = .registered
        state.registrationEpoch = 4
        state.watchlist.revision = 9
        state.watchlist.acknowledgedRevision = 9
        let harness = BackendHarness(
            stateStore: FakeStateStore(state: state, hasLaunchMarker: true))
        let client = harness.client()
        await client.activate()
        #expect(await client.state.phase == .registered)
        #expect(await client.state.registrationEpoch == 5)
        #expect(await harness.server.requests(.enrollment).count == 1)
        #expect(await harness.server.requests(.watchlist).count == 1)
    }

    // MARK: Registration

    @Test("Registration sends canonical client data, its attestation, and the credential")
    func registration() async throws {
        let harness = BackendHarness()
        let client = harness.client()
        await client.activate()

        let challenge = try #require(await harness.server.requests(.challenge).first)
        #expect(challenge.path == "v1/challenges")
        #expect(challenge.json["purpose"] as? String == "register")
        #expect(challenge.credential == nil)

        let request = try #require(await harness.server.requests(.enrollment).first)
        #expect(request.method == "POST")
        #expect(request.path == "v1/installations")
        #expect(request.backend == .beta)
        #expect(request.credential == nil)

        let token = String(
            decoding: try #require(harness.secrets.items[.credential]), as: UTF8.self)
        let credential = try #require(InstallationCredential(token: token))
        #expect(credential.installationID == "inst-1")

        let clientData = try #require(request.json["clientData"] as? String)
        #expect(
            clientData
                == #"{"challenge":"AAAA1","challengeId":"c1","credentialVerifier":"\#(credential.secret.verifier)","env":"beta","purpose":"register","v":1}"#
        )
        #expect(
            harness.attestor.attestations.first?.hash
                == Data(SHA256.hash(data: Data(clientData.utf8))))
        #expect(request.json["keyId"] as? String == "key-1")
        #expect(
            request.json["attestation"] as? String
                == Data("attestation/key-1+?".utf8).base64EncodedString())

        let watchlist = try #require(await harness.server.requests(.watchlist).first)
        #expect(watchlist.credential == token)
        #expect(harness.secrets.items[.pendingEnrollment] == nil)
        #expect(await client.state.phase == .registered)
    }

    @Test("The verifier and credential use the agreed formats")
    func credentialFormat() throws {
        let secret = InstallationSecret(bytes: Data(0..<32))
        // Computed independently: SHA-256 of "nsc-v1:" followed by bytes 00…1f.
        #expect(
            secret.verifier
                == "f2466f5a8aad6220a0cd4bdb91c7cc06058a440fc68fb7ca9e0da35dd5123853")
        let credential = try #require(
            InstallationCredential(installationID: "ab-1", secret: secret))
        #expect(credential.token == "nsc_ab-1.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        #expect(InstallationCredential(token: credential.token) == credential)
        #expect(InstallationCredential(installationID: "a\r\nb", secret: secret) == nil)
    }

    @Test("A lost 201 is replayed byte for byte and yields one installation")
    func lostResponseReplay() async throws {
        let harness = BackendHarness()
        await harness.server.script(
            .enrollment, .offline, .response(200, #"{"installationId":"inst-1","status":"active"}"#)
        )
        let first = harness.client()
        await first.activate()
        #expect(await first.state.phase == .submitting)

        // A new process finds the stored request.
        let second = harness.client()
        await second.activate()
        let sent = await harness.server.requests(.enrollment)
        try #require(sent.count == 2)
        #expect(sent[0].body == sent[1].body)
        #expect(await harness.server.requests(.challenge).count == 1)
        #expect(harness.attestor.attestations.count == 1)
        #expect(await second.state.phase == .registered)

        // The credential matches the verifier that was registered.
        let token = String(
            decoding: try #require(harness.secrets.items[.credential]), as: UTF8.self)
        #expect(
            sent[0].clientData["credentialVerifier"] as? String
                == InstallationCredential(token: token)?.secret.verifier)
    }

    @Test("challenge_restart keeps the key and gets a new challenge")
    func challengeRestart() async {
        let harness = BackendHarness()
        await harness.server.script(.enrollment, .response(409, #"{"error":"challenge_restart"}"#))
        let client = harness.client()
        await client.activate()
        #expect(await harness.server.requests(.challenge).count == 2)
        #expect(harness.attestor.keyCount == 1)
        #expect(await client.state.phase == .registered)
    }

    @Test("key_already_registered uses a new key")
    func keyAlreadyRegistered() async {
        let harness = BackendHarness()
        await harness.server.script(
            .enrollment, .response(409, #"{"error":"key_already_registered"}"#))
        let client = harness.client()
        await client.activate()
        #expect(harness.attestor.keyCount == 2)
        #expect(await client.state.phase == .registered)
    }

    @Test("An invalid attestation waits instead of retrying or going provisional")
    func attestationInvalid() async {
        let harness = BackendHarness()
        await harness.server.script(
            .enrollment, .response(400, #"{"error":"attestation_invalid"}"#))
        let client = harness.client()
        await client.activate()
        await client.activate()
        let sent = await harness.server.requests(.enrollment)
        #expect(sent.map(\.path) == ["v1/installations"])
        #expect(await client.state.phase == .unregistered)

        harness.advance(days: 1)
        await client.activate()
        #expect(await client.state.phase == .registered)
    }

    @Test("A short Apple outage retries the same key and hash, without going provisional")
    func appleOutage() async throws {
        let harness = BackendHarness()
        harness.attestor.failNextAttestation(.serverUnavailable)
        let client = harness.client()
        await client.activate()
        #expect(await client.state.phase == .attesting)
        #expect(await harness.server.requests(.enrollment).isEmpty)
        // Too soon: the retry schedule has not reached its next attempt.
        await client.activate()
        #expect(harness.attestor.attestations.count == 1)

        harness.advance(minutes: 1)
        await client.activate()
        let attempts = harness.attestor.attestations
        try #require(attempts.count == 2)
        #expect(attempts[0].keyID == attempts[1].keyID)
        #expect(attempts[0].hash == attempts[1].hash)
        #expect(await client.state.phase == .registered)
    }

    @Test("After the challenge expires, an outage retry starts with a new challenge")
    func expiredChallenge() async {
        let harness = BackendHarness()
        harness.attestor.failNextAttestation(.serverUnavailable)
        let client = harness.client()
        await client.activate()
        harness.advance(days: 1)
        await client.activate()
        #expect(await harness.server.requests(.challenge).count == 2)
        #expect(harness.attestor.keyCount == 1)
        #expect(await client.state.phase == .registered)
    }

    @Test(
        "Stop answers end all traffic, including after relaunch",
        arguments: [
            (403, "environment_mismatch", BackendStop.Reason.environmentMismatch),
            (426, "app_version_unsupported", .appVersionUnsupported),
            (403, "installation_suspended", .installationSuspended),
        ])
    func stopStates(status: Int, code: String, reason: BackendStop.Reason) async {
        let harness = BackendHarness()
        await harness.server.script(.enrollment, .response(status, #"{"error":"\#(code)"}"#))
        let client = harness.client()
        await client.activate()
        #expect(await client.state.stop?.reason == reason)
        await harness.server.clearRequests()

        await client.activate()
        await client.watchlistDidChange()
        await harness.client().activate()
        #expect(await harness.server.requests.isEmpty)
    }

    @Test("An updated app tries again after app_version_unsupported")
    func updateClearsVersionStop() async {
        let harness = BackendHarness()
        await harness.server.script(
            .enrollment, .response(426, #"{"error":"app_version_unsupported"}"#))
        await harness.client().activate()
        let updated = harness.client(appVersion: "2.0.2")
        await updated.activate()
        #expect(await updated.state.phase == .registered)
        #expect(await updated.state.stop == nil)
    }

    // MARK: Provisional and upgrade

    @Test("Unsupported devices register provisionally and still sync")
    func provisional() async throws {
        let harness = BackendHarness(attestor: FakeAttestor(isSupported: false))
        await harness.setStatus(status: "provisional")
        let client = harness.client()
        await client.activate()
        let request = try #require(await harness.server.requests(.enrollment).first)
        #expect(request.path == "v1/installations/provisional")
        #expect(request.json.keys.sorted() == ["credentialVerifier", "idempotencyKey", "reason"])
        #expect(request.json["reason"] as? String == "unsupported")
        #expect(UUID(uuidString: request.json["idempotencyKey"] as? String ?? "") != nil)
        let stored = try #require(harness.secrets.items[.credential])
        #expect(
            request.json["credentialVerifier"] as? String
                == InstallationCredential(token: String(decoding: stored, as: UTF8.self))?
                .secret.verifier)
        #expect(await harness.server.requests(.challenge).isEmpty)
        // Authenticated requests report why the installation is still provisional.
        #expect(request.attestFailure == nil)
        #expect(
            await harness.server.requests.filter { $0.credential != nil }
                .allSatisfy { $0.attestFailure == .unsupported })
        #expect(await client.state.phase == .provisional)
        #expect(harness.attestor.keyCount == 0)
        #expect(await harness.server.requests(.watchlist).count == 1)
    }

    @Test("A lost provisional answer repeats its idempotency key, for at most 24 hours")
    func provisionalReplay() async throws {
        let harness = BackendHarness(attestor: FakeAttestor(isSupported: false))
        await harness.setStatus(status: "provisional")
        await harness.server.script(.enrollment, .offline, .offline)
        await harness.client().activate()
        harness.advance(days: 0.9)
        await harness.client().activate()
        harness.advance(days: 0.2)
        let client = harness.client()
        await client.activate()
        let sent = await harness.server.requests(.enrollment)
        try #require(sent.count == 3)
        #expect(sent[0].body == sent[1].body)
        #expect(
            sent[1].json["idempotencyKey"] as? String != sent[2].json["idempotencyKey"] as? String)
        #expect(await client.state.phase == .provisional)
    }

    /// Activates on the retry schedule: at once, then after 1, 5, and 30 minutes.
    private func exhaustRetries(_ harness: BackendHarness, _ client: BackendClient) async {
        await client.activate()
        for minutes in [1.0, 5, 30] {
            #expect(await client.state.phase != .provisional)
            harness.advance(minutes: minutes)
            await client.activate()
        }
    }

    @Test("A lasting Apple outage falls back to provisional, then upgrades in place")
    func outageFallback() async throws {
        let harness = BackendHarness()
        await harness.setStatus(status: "provisional", attention: #"["upgrade_available"]"#)
        for _ in 0..<4 { harness.attestor.failNextAttestation(.serverUnavailable) }
        let client = harness.client()
        await exhaustRetries(harness, client)

        let request = try #require(await harness.server.requests(.enrollment).first)
        #expect(request.path == "v1/installations/provisional")
        #expect(request.json["reason"] as? String == "server_unavailable")
        // Apple is given time before the upgrade is tried.
        #expect(harness.attestor.attestations.count == 4)
        #expect(
            await harness.server.requests(.status).last?.attestFailure == .serverUnavailable)

        harness.advance(minutes: 30)
        await harness.setStatus()
        await client.activate()
        #expect(
            await harness.server.requests(.enrollment).map(\.path) == [
                "v1/installations/provisional", "v1/installations/current/upgrade",
            ])
        #expect(await client.state.phase == .registered)
    }

    @Test(
        "Lasting 429s fall back as throttled",
        arguments: [BackendRequestKind.challenge, .enrollment])
    func throttledFallback(kind: BackendRequestKind) async {
        let harness = BackendHarness()
        await harness.setStatus(status: "provisional")
        let limited = FakeBackend.Reply.response(429, #"{"error":"rate_limited"}"#)
        await harness.server.script(kind, limited, limited, limited, limited)
        let client = harness.client()
        await exhaustRetries(harness, client)
        let last = await harness.server.requests(.enrollment).last
        #expect(last?.path == "v1/installations/provisional")
        #expect(last?.json["reason"] as? String == "throttled")
        #expect(await client.state.phase == .upgradePending)
    }

    @Test(
        "An unusable key never leads to provisional access",
        arguments: [AppAttestError.invalidInput, .other])
    func noFallbackForUnusableKey(error: AppAttestError) async {
        let harness = BackendHarness()
        for _ in 0..<40 { harness.attestor.failNextAttestation(error) }
        let client = harness.client()
        for _ in 0..<8 {
            await client.activate()
            harness.advance(days: 1)
        }
        #expect(await harness.server.requests(.enrollment).isEmpty)
    }

    @Test("A refused attestation never leads to provisional access")
    func noFallbackForInvalidAttestation() async {
        let harness = BackendHarness()
        let client = harness.client()
        for _ in 0..<6 {
            await harness.server.script(
                .enrollment, .response(400, #"{"error":"attestation_invalid"}"#))
            await client.activate()
            harness.advance(days: 1.1)
        }
        let paths = await harness.server.requests(.enrollment).map(\.path)
        #expect(paths == Array(repeating: "v1/installations", count: 6))
    }

    @Test("On the dev backend a lasting outage keeps retrying")
    func noFallbackOnDev() async {
        let harness = BackendHarness()
        for _ in 0..<4 { harness.attestor.failNextAttestation(.serverUnavailable) }
        let client = harness.client(backend: .dev)
        await exhaustRetries(harness, client)
        #expect(await harness.server.requests(.enrollment).isEmpty)
        harness.advance(minutes: 30)
        await client.activate()
        #expect(await client.state.phase == .registered)
    }

    @Test("The dev backend refuses provisional access, so none is requested")
    func noProvisionalOnDev() async {
        let harness = BackendHarness(attestor: FakeAttestor(isSupported: false))
        let client = harness.client(backend: .dev)
        await client.activate()
        #expect(await harness.server.requests.isEmpty)
        #expect(await client.state.stop == nil)
    }

    @Test("While an upgrade keeps failing, requests say why; after it succeeds they do not")
    func renewalHeader() async throws {
        let harness = BackendHarness(attestor: FakeAttestor(isSupported: false))
        await harness.setStatus(status: "provisional")
        await harness.client().activate()
        harness.attestor.isSupported = true
        harness.attestor.failNextAttestation(.serverUnavailable)
        await harness.server.clearRequests()
        let client = harness.client()
        await client.activate()
        #expect(await client.state.phase == .upgradePending)
        #expect(
            await harness.server.requests(.status).map(\.attestFailure) == [.serverUnavailable])

        await harness.setStatus()
        await harness.server.clearRequests()
        harness.advance(minutes: 1)
        await client.activate()
        #expect(await client.state.phase == .registered)
        #expect(await harness.server.requests(.status).map(\.attestFailure) == [nil])
    }

    @Test("A provisional installation upgrades in place once App Attest works")
    func upgrade() async throws {
        let harness = BackendHarness(attestor: FakeAttestor(isSupported: false))
        await harness.setStatus(status: "provisional")
        await harness.client().activate()
        let credential = harness.secrets.items[.credential]
        harness.attestor.isSupported = true
        await harness.setStatus()

        let client = harness.client()
        await client.activate()
        let request = try #require(await harness.server.requests(.enrollment).last)
        #expect(request.path == "v1/installations/current/upgrade")
        #expect(request.credential.map { Data($0.utf8) } == credential)
        #expect(request.clientData["installationId"] as? String == "inst-1")
        #expect(request.clientData["purpose"] as? String == "upgrade")
        #expect(await client.state.phase == .registered)
        #expect(harness.secrets.items[.credential] == credential)
    }

    @Test("If the server lost an upgrade, the client upgrades again with a new key")
    func reupgradeAfterLostUpgrade() async throws {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.setStatus(status: "provisional")
        await client.activate()

        let upgrade = try #require(await harness.server.requests(.enrollment).first)
        #expect(upgrade.path == "v1/installations/current/upgrade")
        #expect(upgrade.json["keyId"] as? String == "key-2")
        #expect(await client.state.phase == .registered)
        #expect(await client.state.registrationEpoch == 0)
    }

    // MARK: Lost credentials, rotation, deletion

    @Test(
        "A refused credential is discarded and the app registers again",
        arguments: ["unauthenticated", "credential_reset"])
    func reregistersAfter401(code: String) async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        let old = harness.secrets.items[.credential]
        await harness.server.script(.status, .response(401, #"{"error":"\#(code)"}"#))
        await client.activate()
        #expect(await client.state.phase == .registered)
        #expect(await client.state.registrationEpoch == 1)
        #expect(harness.secrets.items[.credential] != old)
        #expect(await harness.server.requests(.watchlist).count == 1)
    }

    @Test("A server that always answers 401 causes only one new registration per trigger")
    func repeated401IsBounded() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        let refusal = FakeBackend.Reply.response(401, #"{"error":"unauthenticated"}"#)
        await harness.server.script(.status, refusal, refusal, refusal)
        await client.activate()
        #expect(await harness.server.requests(.enrollment).count == 1)
    }

    @Test("Rotation switches to the new secret on the request after the 202")
    func rotation() async throws {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        let old = String(
            decoding: try #require(harness.secrets.items[.credential]), as: UTF8.self)
        await client.rotateCredential()

        let rotate = try #require(await harness.server.requests(.rotation).first)
        #expect(rotate.credential == old)
        let next = try #require(await harness.server.requests(.status).first?.credential)
        #expect(next != old)
        #expect(
            InstallationCredential(token: next)?.secret.verifier
                == rotate.json["newVerifier"] as? String)
        #expect(harness.secrets.items[.credential] == Data(next.utf8))
        #expect(harness.secrets.items[.pendingRotationSecret] == nil)
    }

    @Test("rotation_required rotates once, even if the server keeps asking")
    func rotationRequired() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.setStatus(attention: #"["rotation_required"]"#)
        await client.activate()
        #expect(await harness.server.requests(.rotation).count == 1)
        #expect(await harness.server.requests(.status).count == 2)
    }

    @Test("A lost rotation answer repeats the same verifier with the old credential")
    func lostRotation() async throws {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.server.script(.rotation, .offline)
        await client.rotateCredential()
        await harness.client().activate()
        let sent = await harness.server.requests(.rotation)
        try #require(sent.count == 2)
        #expect(sent[0] == sent[1])
    }

    @Test("rotation_pending finishes our own lost rotation, or leaves another one alone")
    func rotationPending() async throws {
        let pending = FakeBackend.Reply.response(409, #"{"error":"rotation_pending"}"#)
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        let old = harness.secrets.items[.credential]

        await harness.server.script(.rotation, pending)
        await client.rotateCredential()
        #expect(harness.secrets.items[.credential] == old)
        #expect(harness.secrets.items[.pendingRotationSecret] == nil)

        await harness.server.script(.rotation, .offline, pending)
        await client.rotateCredential()
        let verifier = await harness.server.requests(.rotation).last?.json["newVerifier"] as? String
        await client.activate()
        let token = String(
            decoding: try #require(harness.secrets.items[.credential]), as: UTF8.self)
        #expect(InstallationCredential(token: token)?.secret.verifier == verifier)
        #expect(await client.state.isRotationAccepted == false)
    }

    @Test("If the rotated secret is refused, the old credential is used again")
    func rotationFallsBack() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        let old = harness.secrets.items[.credential]
        await harness.server.script(.status, .response(401, #"{"error":"unauthenticated"}"#))
        await client.rotateCredential()
        #expect(await client.state.phase == .registered)
        #expect(await client.state.registrationEpoch == 0)
        #expect(harness.secrets.items[.credential] == old)
    }

    @Test("Deletion persists until the server answers, and sends nothing else")
    func deletionPending() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.server.script(.deletion, .offline, .response(500, ""))
        await client.requestDeletion()
        #expect(await client.state.phase == .deletionPending)

        harness.setPlus([1])
        await client.watchlistDidChange()
        await client.entitlementsDidChange()
        // Relaunch, even into a build that now routes to another backend.
        let relaunched = harness.client(backend: .prod)
        await relaunched.activate()

        let requests = await harness.server.requests
        #expect(requests.isEmpty == false)
        #expect(requests.allSatisfy { $0.kind == .deletion && $0.backend == .beta })
        #expect(requests.allSatisfy { $0.path == "v1/installations/current" })
        #expect(await relaunched.state.phase == .serverDeleted)
        #expect(await relaunched.state.isDeletionUnconfirmed == false)
        #expect(harness.secrets.items.isEmpty)
    }

    @Test("A deleted installation stays deleted until the app registers again")
    func deletedStaysDeleted() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.server.script(.status, .response(410, #"{"error":"installation_deleted"}"#))
        await client.activate()
        #expect(await client.state.phase == .serverDeleted)
        await harness.server.clearRequests()
        await client.activate()
        #expect(await harness.server.requests.isEmpty)

        await client.registerAgain()
        #expect(await client.state.phase == .registered)
    }

    @Test("Moving to another backend does not undo deletion; registering again uses the new one")
    func deletionSurvivesBackendSwitch() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
        await harness.server.clearRequests()
        let keys = harness.attestor.keyCount

        // For example an Xcode or TestFlight build replaced by the App Store build.
        let switched = harness.client(backend: .prod)
        await switched.activate()
        await switched.networkDidRecover()
        await switched.watchlistDidChange()
        await switched.entitlementsDidChange()
        #expect(await switched.state.phase == .serverDeleted)
        #expect(harness.stateStore.load()?.phase == .serverDeleted)
        #expect(await harness.server.requests.isEmpty)
        #expect(harness.attestor.keyCount == keys)
        #expect(harness.secrets.items.isEmpty)

        await switched.registerAgain()
        #expect(await switched.state.phase == .registered)
        let requests = await harness.server.requests
        #expect(requests.isEmpty == false)
        #expect(requests.allSatisfy { $0.backend == .prod })
    }

    @Test("Deletion refused with 401 ends, and is recorded as unconfirmed")
    func unconfirmedDeletion() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.server.script(.deletion, .response(401, #"{"error":"credential_reset"}"#))
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
        #expect(await client.state.isDeletionUnconfirmed)
        #expect(await harness.server.requests(.enrollment).isEmpty)
    }

    @Test("A 201 that arrives after deletion is discarded")
    func lateRegistrationDiscarded() async {
        let harness = BackendHarness()
        await harness.server.script(
            .enrollment, .hold(201, #"{"installationId":"late","status":"active"}"#))
        let client = harness.client()
        async let activation: Void = client.activate()
        await harness.server.waitUntilHeld(.enrollment)
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)

        await harness.server.release(.enrollment)
        await activation
        #expect(await client.state.phase == .serverDeleted)
        #expect(harness.secrets.items.isEmpty)
    }

    @Test("A 200 that arrives after re-registration does not acknowledge the new one")
    func lateWatchlistResponseDiscarded() async {
        let harness = BackendHarness()
        let client = await harness.registeredClient()
        await harness.server.script(.watchlist, .hold(200, "{}"))
        harness.shows.withLock { $0 = [] }
        async let change: Void = client.watchlistDidChange()
        await harness.server.waitUntilHeld(.watchlist)

        // Deletion does not wait for the slow request.
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
        await client.registerAgain()
        // The old PUT is still in flight, so a second one is not started.
        #expect(await harness.server.requests(.watchlist).count == 1)
        #expect(await client.state.watchlist.acknowledgedRevision == nil)

        await harness.server.release(.watchlist)
        await change
        await client.networkDidRecover()
        #expect(await harness.server.requests(.watchlist).count == 2)
        #expect(await client.state.watchlist.acknowledgedRevision == 2)
        #expect(await harness.server.maxConcurrentPerKind == 1)
    }
}
