//
//  AppAttestor.swift
//  NextSeason
//

import DeviceCheck
import Foundation

nonisolated enum AppAttestError: Error, Equatable {
    /// Apple asks for a later retry with the same key and the same client data hash.
    case serverUnavailable
    case unsupported
    /// Any other failure: Apple's guidance is to discard the key.
    case invalidInput
    case other

    var reason: AttestFailureReason {
        switch self {
        case .serverUnavailable: .serverUnavailable
        case .unsupported: .unsupported
        case .invalidInput: .invalidInput
        case .other: .other
        }
    }
}

/// Why App Attest did not work, in the server's vocabulary.
nonisolated enum AttestFailureReason: String, Codable, Sendable {
    case unsupported
    case serverUnavailable = "server_unavailable"
    /// Our own server kept answering 429 to registration. DeviceCheck has no such error.
    case throttled
    case invalidInput = "invalid_input"
    case other
}

nonisolated protocol AppAttesting: Sendable {
    var isSupported: Bool { get }
    func generateKey() async throws -> String
    func attestKey(_ keyID: String, clientDataHash: Data) async throws -> Data
}

nonisolated struct DeviceAppAttestor: AppAttesting {
    var isSupported: Bool { DCAppAttestService.shared.isSupported }

    func generateKey() async throws -> String {
        do {
            return try await DCAppAttestService.shared.generateKey()
        } catch {
            throw Self.map(error)
        }
    }

    func attestKey(_ keyID: String, clientDataHash: Data) async throws -> Data {
        do {
            return try await DCAppAttestService.shared.attestKey(
                keyID, clientDataHash: clientDataHash)
        } catch {
            throw Self.map(error)
        }
    }

    /// Cancellation passes through unchanged: it is not a key problem, so the key and
    /// client data stay usable. `invalidKey` and unknown failures become `other`, which
    /// discards the key and never leads to provisional access.
    static func map(_ error: any Error) -> any Error {
        if error is CancellationError { return error }
        let mapped: AppAttestError =
            switch (error as? DCError)?.code {
            case .serverUnavailable: .serverUnavailable
            case .featureUnsupported: .unsupported
            case .invalidInput: .invalidInput
            default: .other
            }
        return mapped
    }
}
