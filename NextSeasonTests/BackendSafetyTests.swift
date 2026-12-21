//
//  BackendSafetyTests.swift
//  NextSeasonTests
//

import DeviceCheck
import Foundation
import Testing

@testable import NextSeason

/// Late answers after deletion, and the App Attest retry safeguards.
@Suite(.timeLimit(.minutes(1)))
struct BackendSafetyTests {
    /// How an outstanding App Attest call ends.
    enum Ending: String, CaseIterable, Sendable {
        case success
        case serverUnavailable
        case invalidInput
        case other
        case unsupported
        case cancelled

        var error: (any Error)? {
            switch self {
            case .success: nil
            case .serverUnavailable: AppAttestError.serverUnavailable
            case .invalidInput: AppAttestError.invalidInput
            case .other: AppAttestError.other
            case .unsupported: AppAttestError.unsupported
            case .cancelled: CancellationError()
            }
        }
    }

    /// Asserts that a deleted installation stayed deleted and nothing was sent or stored.
    private func expectStillDeleted(
        _ harness: BackendHarness, _ client: BackendClient, keychainWrites: Int,
        sourceLocation: SourceLocation = #_sourceLocation
    ) async {
        let state = await client.state
        #expect(state.phase == .serverDeleted, sourceLocation: sourceLocation)
        #expect(state.enrollmentRetries == 0, sourceLocation: sourceLocation)
        #expect(state.provisionalFallback == nil, sourceLocation: sourceLocation)
        #expect(harness.stateStore.load()?.phase == .serverDeleted, sourceLocation: sourceLocation)
        #expect(await harness.server.requests.isEmpty, sourceLocation: sourceLocation)
        #expect(harness.secrets.writeCount == keychainWrites, sourceLocation: sourceLocation)
        #expect(harness.secrets.items.isEmpty, sourceLocation: sourceLocation)
    }

    // MARK: H4: late App Attest results after deletion

    @Test(
        "Deleting while App Attest is outstanding stays deleted, however the call ends",
        arguments: [FakeAttestor.Call.generateKey, .attestKey], Ending.allCases)
    func lateAttestResult(call: FakeAttestor.Call, ending: Ending) async {
        let harness = BackendHarness()
        harness.attestor.hold(call)
        let client = harness.client()
        async let activation: Void = client.activate()
        await harness.attestor.waitUntilHeld(call)
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
        await harness.server.clearRequests()
        let writes = harness.secrets.writeCount

        harness.attestor.release(call, throwing: ending.error)
        await activation
        await expectStillDeleted(harness, client, keychainWrites: writes)

        // Later triggers, and a relaunch, do not register again either.
        await client.activate()
        await client.watchlistDidChange()
        await harness.client().activate()
        await expectStillDeleted(harness, client, keychainWrites: writes)
    }

    @Test(
        "A registration answer that arrives after deletion changes nothing",
        arguments: [
            (400, #"{"error":"attestation_invalid"}"#),
            (409, #"{"error":"challenge_restart"}"#),
            (409, #"{"error":"key_already_registered"}"#),
            (429, #"{"error":"rate_limited","retryAfter":60}"#),
            (503, "{}"),
        ])
    func lateEnrollmentAnswer(status: Int, body: String) async {
        let harness = BackendHarness()
        await harness.server.script(.enrollment, .hold(status, body))
        let client = harness.client()
        async let activation: Void = client.activate()
        await harness.server.waitUntilHeld(.enrollment)
        await client.requestDeletion()
        await harness.server.clearRequests()
        let writes = harness.secrets.writeCount

        await harness.server.release(.enrollment)
        await activation
        await client.activate()
        await expectStillDeleted(harness, client, keychainWrites: writes)
    }

    @Test("A late failure during an upgrade does not undo deletion")
    func lateUpgradeFailure() async {
        let harness = BackendHarness()
        harness.attestor.isSupported = false
        await harness.setStatus(status: "provisional")
        let client = harness.client()
        await client.activate()
        #expect(await client.state.phase == .provisional)

        harness.attestor.isSupported = true
        harness.attestor.hold(.attestKey)
        async let activation: Void = client.activate()
        await harness.attestor.waitUntilHeld(.attestKey)
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
        await harness.server.clearRequests()
        let writes = harness.secrets.writeCount

        harness.attestor.release(.attestKey, throwing: AppAttestError.serverUnavailable)
        await activation
        await expectStillDeleted(harness, client, keychainWrites: writes)
    }

    @Test("A cancelled App Attest call keeps its key and client data for the next try")
    func cancellationKeepsKey() async throws {
        let harness = BackendHarness()
        harness.attestor.hold(.attestKey)
        let client = harness.client()
        async let activation: Void = client.activate()
        await harness.attestor.waitUntilHeld(.attestKey)
        harness.attestor.release(.attestKey, throwing: CancellationError())
        await activation
        #expect(harness.secrets.items[.appAttestKeyID] != nil)

        await client.activate()
        #expect(harness.attestor.keyCount == 1)
        #expect(await harness.server.requests(.challenge).count == 1)
        #expect(await client.state.phase == .registered)
    }

    // MARK: Q3: retry safeguards

    @Test("The outage retry schedule and its key survive relaunch")
    func retriesSurviveRelaunch() async throws {
        let harness = BackendHarness()
        harness.attestor.failNextAttestation(.serverUnavailable)
        await harness.client().activate()
        let stored = harness.stateStore.load()
        #expect(stored?.enrollmentRetries == 1)
        #expect(stored?.retryNotBefore[.enrollment] == BackendHarness.start + 60)

        // Relaunched too soon: App Attest is not called again.
        await harness.client().activate()
        #expect(harness.attestor.attestations.count == 1)

        harness.advance(minutes: 1)
        let relaunched = harness.client()
        await relaunched.activate()
        let attempts = harness.attestor.attestations
        try #require(attempts.count == 2)
        #expect(attempts[1].keyID == attempts[0].keyID)
        #expect(attempts[1].hash == attempts[0].hash)
        #expect(harness.attestor.keyCount == 1)
        #expect(await harness.server.requests(.challenge).count == 1)
        #expect(await relaunched.state.phase == .registered)
    }

    @Test("A lasting outage falls back to provisional even when the app relaunches each time")
    func fallbackAcrossRelaunches() async {
        let harness = BackendHarness()
        await harness.setStatus(status: "provisional")
        for _ in 0..<4 { harness.attestor.failNextAttestation(.serverUnavailable) }
        await harness.client().activate()
        for minutes in [1.0, 5, 30] {
            #expect(await harness.server.requests(.enrollment).isEmpty)
            harness.advance(minutes: minutes)
            await harness.client().activate()
        }
        let paths = await harness.server.requests(.enrollment).map(\.path)
        #expect(paths == ["v1/installations/provisional"])
        #expect(harness.attestor.keyCount == 1)
    }

    @Test("After the challenge expires, an outage retry keeps the key but not the hash")
    func expiredChallengeKeepsKey() async throws {
        let harness = BackendHarness()
        harness.attestor.failNextAttestation(.serverUnavailable)
        let client = harness.client()
        await client.activate()
        harness.advance(minutes: 10)  // The challenge expired after 5.
        await client.activate()
        let attempts = harness.attestor.attestations
        try #require(attempts.count == 2)
        #expect(attempts[1].keyID == attempts[0].keyID)
        #expect(attempts[1].hash != attempts[0].hash)
        #expect(harness.attestor.keyCount == 1)
    }

    @Test(
        "An unusable key between outages restarts the count, so it never adds up to provisional",
        arguments: [AppAttestError.invalidInput, .other])
    func keyErrorResetsOutages(error: AppAttestError) async {
        let harness = BackendHarness()
        for _ in 0..<3 { harness.attestor.failNextAttestation(.serverUnavailable) }
        harness.attestor.failNextAttestation(error)
        harness.attestor.failNextAttestation(.serverUnavailable)
        let client = harness.client()
        await client.activate()
        for minutes in [1.0, 5, 30, 1] {
            harness.advance(minutes: minutes)
            await client.activate()
        }
        let paths = await harness.server.requests(.enrollment).map(\.path)
        #expect(paths == ["v1/installations"])
        #expect(await client.state.phase == .registered)
    }

    @Test("A refused attestation between outages restarts the count")
    func refusalResetsOutages() async {
        let harness = BackendHarness()
        for _ in 0..<3 { harness.attestor.failNextAttestation(.serverUnavailable) }
        await harness.server.script(
            .enrollment, .response(400, #"{"error":"attestation_invalid"}"#))
        let client = harness.client()
        await client.activate()
        for minutes in [1.0, 5, 30] {
            harness.advance(minutes: minutes)
            await client.activate()
        }
        #expect(await client.state.enrollmentRetries == 0)

        harness.attestor.failNextAttestation(.serverUnavailable)
        harness.advance(minutes: 60)
        await client.activate()
        let paths = await harness.server.requests(.enrollment).map(\.path)
        #expect(paths.contains("v1/installations/provisional") == false)
        #expect(await client.state.enrollmentRetries == 1)
    }
}

/// How DeviceCheck's errors are classified.
struct AppAttestErrorMappingTests {
    @Test(
        "Only serverUnavailable is an outage; key and input errors are not",
        arguments: [
            (DCError.Code.serverUnavailable, AppAttestError.serverUnavailable),
            (.featureUnsupported, .unsupported),
            (.invalidInput, .invalidInput),
            (.invalidKey, .other),
            (.unknownSystemFailure, .other),
        ])
    func dcErrors(code: DCError.Code, expected: AppAttestError) {
        #expect(DeviceAppAttestor.map(DCError(code)) as? AppAttestError == expected)
    }

    @Test("Cancellation stays cancellation, so the key is kept")
    func cancellation() {
        #expect(DeviceAppAttestor.map(CancellationError()) is CancellationError)
    }

    @Test("Any other error is treated as an unusable key")
    func otherErrors() {
        #expect(DeviceAppAttestor.map(SimulatedOffline()) as? AppAttestError == .other)
    }
}
