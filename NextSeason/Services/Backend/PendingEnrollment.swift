//
//  PendingEnrollment.swift
//  NextSeason
//

import Foundation

/// An enrollment attempt, stored in the Keychain before anything depends on it.
///
/// `clientData` is fixed while Apple is unavailable, because Apple requires the same
/// key and hash on retry. `body` is fixed once built, so a lost response can be
/// replayed byte for byte and the server can recognize it. Provisional registration
/// has no challenge, so it starts with its `body`, including the idempotency key.
nonisolated struct PendingEnrollment: Codable, Equatable, Sendable {
    enum Kind: String, Codable, Sendable {
        case register
        case provisional
        case upgrade

        var path: String {
            switch self {
            case .register: "v1/installations"
            case .provisional: "v1/installations/provisional"
            case .upgrade: "v1/installations/current/upgrade"
            }
        }

        /// `nil` when no challenge is used.
        var challengePurpose: String? {
            switch self {
            case .register: "register"
            case .provisional: nil
            case .upgrade: "upgrade"
            }
        }
    }

    let kind: Kind
    /// Becomes the credential's secret. An upgrade keeps the current one.
    let secret: InstallationSecret
    /// `nil` for provisional registration.
    let clientData: String?
    /// When the challenge, or the provisional idempotency key, stops being valid.
    let expiresAt: Date
    var body: Data?
}
