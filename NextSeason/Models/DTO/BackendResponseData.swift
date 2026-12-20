//
//  BackendResponseData.swift
//  NextSeason
//

import Foundation

/// `POST /v1/challenges`
nonisolated struct ChallengeData: Decodable, Sendable {
    let challengeId: String
    let challenge: String
    let expiresAt: String
}

/// Response to registration, provisional registration, and upgrade.
nonisolated struct InstallationData: Decodable, Sendable {
    let installationId: String
    let status: String
}

/// `GET /v1/installations/current`. Only `status` is required, so a field the
/// server adds or drops cannot stop the client from reading the rest.
nonisolated struct InstallationStatusData: Decodable, Sendable {
    let status: String
    /// `free` or `plus`.
    let effectivePlan: String?
    /// `complimentary`, `verified`, `verifying`, `displaced`, `uncertain`, `lapsed`,
    /// or `none`.
    let planReason: String?
    let watchlistRevision: Int?
    let evidenceRevision: Int?
    let country: String?
    /// `rotation_required`, `upgrade_available`, or `token_missing`.
    let attention: [String]?
    let apnsToken: APNSTokenStatusData?
    let countryHint: String?
}

nonisolated struct APNSTokenStatusData: Decodable, Equatable, Sendable {
    let state: String
    let fingerprint: String?
}

/// `POST /v1/entitlements/complimentary-claim`
nonisolated struct ComplimentaryClaimData: Decodable, Sendable {
    /// `pending`, `approved`, `rejected`, or `expired`.
    let claimStatus: String
}

/// Body of every non-2xx response. `error` is a stable code, never display text.
nonisolated struct BackendErrorData: Decodable, Sendable {
    let error: String?
    let currentRevision: Int?
    let currentEvidenceRevision: Int?
    /// Seconds.
    let retryAfter: Double?
}
