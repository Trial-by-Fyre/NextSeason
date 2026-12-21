//
//  BackendRequestData.swift
//  NextSeason
//

import Foundation

/// `POST /v1/challenges`
nonisolated struct ChallengeRequestData: Encodable, Sendable {
    let purpose: String
}

/// The statement App Attest signs. The server compares the exact string, so it is
/// encoded once as canonical JSON (sorted keys, compact) and then kept verbatim.
/// `installationId` is present only for upgrades; a `nil` value is omitted.
nonisolated struct BackendClientData: Encodable, Sendable {
    let challenge: String
    let challengeId: String
    let credentialVerifier: String
    let env: String
    let installationId: String?
    let purpose: String
    let v = 1
}

/// Body for registering and for upgrading an installation.
nonisolated struct EnrollmentRequestData: Encodable, Sendable {
    let keyId: String
    let attestation: String
    let clientData: String
}

/// `POST /v1/installations/provisional`. Takes no challenge. Repeating the same key
/// and verifier within 24 hours returns the same installation.
nonisolated struct ProvisionalRequestData: Encodable, Sendable {
    let credentialVerifier: String
    let idempotencyKey: String
    let reason: String
}

/// `POST /v1/credentials/rotate`
nonisolated struct CredentialRotationRequestData: Encodable, Sendable {
    let newVerifier: String
}

/// `PUT /v1/watchlist`
nonisolated struct WatchlistSnapshotData: Encodable, Sendable {
    let revision: Int
    /// The client only sends snapshots it read completely, so an empty list means
    /// an empty Watchlist rather than an unknown one.
    let complete = true
    let country: String?
    let shows: [WatchlistSnapshotShowData]

    private enum CodingKeys: CodingKey {
        case revision, complete, country, shows
    }

    /// Written out because an unknown country must be sent as `null`, while the
    /// synthesized version would leave the key out.
    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(revision, forKey: .revision)
        try container.encode(complete, forKey: .complete)
        try container.encode(country, forKey: .country)
        try container.encode(shows, forKey: .shows)
    }
}

nonisolated struct WatchlistSnapshotShowData: Encodable, Equatable, Sendable {
    let tvmazeId: Int
    let state: String
    let addedAt: String
    let order: Int
}

/// `PUT /v1/apns-token`
nonisolated struct APNSTokenRequestData: Encodable, Sendable {
    let authorizationStatus: String
    let token: String
}

/// `POST /v1/entitlements/evidence`
nonisolated struct EntitlementEvidenceRequestData: Encodable, Sendable {
    let evidenceRevision: Int
    let complete: Bool
    let appTransactionJWS: String
    let transactionJWS: [String]
}

/// `POST /v1/entitlements/complimentary-claim`
nonisolated struct ComplimentaryClaimRequestData: Encodable, Sendable {
    let evidenceRevision: Int
    let claimCode: String
    let appTransactionJWS: String
}
