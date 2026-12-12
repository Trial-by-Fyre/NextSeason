import CryptoKit
import DeviceCheck
import Foundation
import Observation

/// Drives the App Attest feasibility steps. Never displays or logs key IDs,
/// attestations, assertions or credentials; only outcomes and error codes.
@MainActor
@Observable
final class AttestationHarness {
    var serverAddress = "http://localhost:8788"
    private(set) var log: [String] = []
    private(set) var isBusy = false

    private let store = DeviceStore()
    private var service: DCAppAttestService { .shared }

    var isSupported: Bool { service.isSupported }
    var hasKey: Bool { store.read(.keyID) != nil }
    var hasCredential: Bool { store.read(.credential) != nil }

    init() {
        if store.clearIfReinstalled() {
            record("First launch after reinstall: cleared stale Keychain items.")
        }
    }

    /// Steps 1–7: challenge, key, attestation, registration and credential.
    func register() {
        run("Register") { [self] client in
            guard service.isSupported else {
                record("App Attest is not supported here. A real app would fall back.")
                return
            }
            let keyID: String
            if let existing = store.read(.keyID) {
                keyID = existing
                record("Reusing the stored, not-yet-registered App Attest key.")
            } else {
                keyID = try await service.generateKey()
                try store.write(keyID, for: .keyID)
                record("Generated an App Attest key.")
            }
            let challenge = try await client.challenge(purpose: "attest")
            guard let challengeBytes = Data(base64URL: challenge.challenge) else {
                record("Challenge was not valid base64url.")
                return
            }
            let started = ContinuousClock.now
            let attestation = try await service.attestKey(
                keyID, clientDataHash: Data(SHA256.hash(data: challengeBytes)))
            record(
                "Apple returned an attestation (\(attestation.count) bytes) in \(started.duration(to: .now))."
            )
            let registration = try await client.register(
                challengeID: challenge.challengeId, keyID: keyID, attestation: attestation)
            try store.write(registration.credential, for: .credential)
            try store.write(registration.installationId, for: .installationID)
            record(
                "Registered a \(registration.environment) installation and stored its credential.")
        }
    }

    /// Repeats attestation for an already registered key, to observe Apple's
    /// and the server's behavior. The server should answer 409.
    func reattestRegisteredKey() {
        run("Re-attest") { [self] client in
            guard let keyID = store.read(.keyID) else {
                record("No stored key to re-attest.")
                return
            }
            let challenge = try await client.challenge(purpose: "attest")
            guard let bytes = Data(base64URL: challenge.challenge) else { return }
            let attestation = try await service.attestKey(
                keyID, clientDataHash: Data(SHA256.hash(data: bytes)))
            record("Apple returned a second attestation for the same key.")
            _ = try await client.register(
                challengeID: challenge.challengeId, keyID: keyID, attestation: attestation)
            record("Unexpected: the server accepted a second registration.")
        }
    }

    /// Step 8: authenticate a later request with only the installation credential.
    func checkCredential() {
        run("Credential") { [self] client in
            guard let credential = store.read(.credential) else {
                record("No credential stored.")
                return
            }
            let installation = try await client.currentInstallation(credential: credential)
            record("Credential accepted. \(installation.assertionCount) assertions so far.")
        }
    }

    /// Optional: a fresh assertion over client data naming a one-time challenge.
    func sendAssertion(replayAfterwards: Bool) {
        run("Assertion") { [self] client in
            guard let credential = store.read(.credential), let keyID = store.read(.keyID),
                let installationID = store.read(.installationID)
            else {
                record("Register first.")
                return
            }
            let challenge = try await client.challenge(purpose: "assert", credential: credential)
            let clientData = try clientDataJSON([
                "challengeId": challenge.challengeId,
                "challenge": challenge.challenge,
                "installationId": installationID,
                "action": "assertion-check",
            ])
            let assertion = try await service.generateAssertion(
                keyID, clientDataHash: Data(SHA256.hash(data: Data(clientData.utf8))))
            let result = try await client.assertionCheck(
                clientData: clientData, assertion: assertion, credential: credential)
            record("Assertion accepted. Counter is now \(result.assertionCount).")
            if replayAfterwards {
                record("Replaying the same assertion…")
                _ = try await client.assertionCheck(
                    clientData: clientData, assertion: assertion, credential: credential)
                record("Unexpected: the replay was accepted.")
            }
        }
    }

    /// Forgets local state, approximating a new installation without deleting the app.
    func forgetLocalState() {
        store.clearAll()
        record("Forgot the key ID and credential on this device.")
    }

    private func clientDataJSON(_ fields: [String: String]) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return String(decoding: try encoder.encode(fields), as: UTF8.self)
    }

    private func run(_ label: String, _ operation: @escaping (WorkerClient) async throws -> Void) {
        guard !isBusy else { return }
        guard let url = URL(string: serverAddress), url.scheme != nil else {
            record("Enter a server address such as http://your-mac.local:8788")
            return
        }
        isBusy = true
        Task {
            defer { isBusy = false }
            do {
                try await operation(WorkerClient(baseURL: url))
            } catch {
                record("\(label) failed: \(describe(error))")
                if let code = (error as? DCError)?.code, code == .invalidKey {
                    store.clearAll()
                    record("Cleared the invalid key. Register again to create a new one.")
                }
            }
        }
    }

    private func describe(_ error: Error) -> String {
        if let error = error as? DCError {
            let name =
                switch error.code {
                case .featureUnsupported: "featureUnsupported"
                case .invalidInput: "invalidInput"
                case .invalidKey: "invalidKey"
                case .serverUnavailable: "serverUnavailable (retry later with the same key)"
                case .unknownSystemFailure: "unknownSystemFailure"
                @unknown default: "code \(error.code.rawValue)"
                }
            return "DCError.\(name)"
        }
        if let error = error as? WorkerClient.ServerError { return error.localizedDescription }
        let nsError = error as NSError
        return "\(nsError.domain) \(nsError.code)"
    }

    private func record(_ message: String) {
        let time = Date.now.formatted(date: .omitted, time: .standard)
        log.insert("\(time)  \(message)", at: 0)
    }
}

extension Data {
    init?(base64URL text: String) {
        var base64 = text.replacing("-", with: "+").replacing("_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        self.init(base64Encoded: base64)
    }
}
