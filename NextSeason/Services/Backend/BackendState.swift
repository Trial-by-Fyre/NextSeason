//
//  BackendState.swift
//  NextSeason
//

import Foundation

/// Where this installation stands with the backend.
nonisolated enum BackendPhase: String, Codable, Sendable {
    case unregistered
    /// A challenge is held; the attestation is not finished.
    case attesting
    /// The exact request is stored and may already have reached the server.
    case submitting
    case registered
    case provisional
    /// Usable provisional credential; attestation upgrade still to do.
    case upgradePending
    /// Deletion was requested. Nothing else may be sent.
    case deletionPending
    case serverDeleted
}

/// A server answer that ends all traffic. `phase` keeps the state underneath.
nonisolated struct BackendStop: Codable, Equatable, Sendable {
    enum Reason: String, Codable, Sendable {
        case environmentMismatch
        case appVersionUnsupported
        case installationSuspended
    }

    let reason: Reason
    /// An unsupported version may try again once the app has been updated.
    let appVersion: String
}

/// Persisted, non-secret progress. Secrets and the exact pending request live in
/// the Keychain (`BackendSecretItem`), never here.
nonisolated struct BackendState: Codable, Equatable, Sendable {
    struct WatchlistSync: Codable, Equatable, Sendable {
        var revision = 0
        /// Content that `revision` stands for; different content needs a new revision.
        var digest: String?
        var acknowledgedRevision: Int?
        /// Chosen once and then kept, so travel never changes it silently.
        var country: String?
        /// A country the server refused; snapshots go without one until it changes.
        var refusedCountry: String?
    }

    struct EvidenceSync: Codable, Equatable, Sendable {
        var revision = 0
        var acknowledgedRevision: Int?
        var transactionIDs: [UInt64] = []
        var lastSentAt: Date?
        /// Purchases, restores, and updates seen, and how many a send has covered.
        var requestCount = 0
        var coveredRequestCount = 0
    }

    struct ClaimSync: Codable, Equatable, Sendable {
        /// Reference the owner uses to recognize the claimant. Stable across retries.
        var code: String?
        /// The backend the claim was last sent to. Its answer means nothing to
        /// another one, and this survives deletion, unlike the stored backend name.
        var backend: BackendName?
        /// The claim endpoint's last answer; nothing else reports it.
        var status: Status?
        /// Earliest time to send again. `nil` with a status means never.
        var retryAt: Date?

        enum Status: String, Codable, Sendable {
            case pending
            case approved
            case rejected
            case expired
            /// Withdrawn by the owner. Never submitted again.
            case revoked
        }
    }

    var phase = BackendPhase.unregistered
    var stop: BackendStop?
    /// Responses to requests sent under an earlier epoch are discarded.
    var registrationEpoch = 0
    var isRotationRequested = false
    /// The server accepted the pending secret; use it from the next request on.
    var isRotationAccepted = false
    /// Deletion ended because the credential stopped working, not because the
    /// server confirmed it.
    var isDeletionUnconfirmed = false
    var watchlist = WatchlistSync()
    var evidence = EvidenceSync()
    var claim = ClaimSync()
    /// What the server last accepted, as fingerprint and authorization.
    var sentPushSummary: String?
    var retryNotBefore: [BackendRequestKind: Date] = [:]
    var enrollmentFailures = 0
    /// Set while App Attest keeps failing, and reported for a provisional installation.
    var attestFailure: AttestFailureReason?
    /// Consecutive Apple outages or registration 429s; see `enrollmentRetryDelays`.
    var enrollmentRetries = 0
    /// Set when those retries ran out, so registration continues provisionally.
    var provisionalFallback: AttestFailureReason?

    /// A new or lost registration knows nothing that an earlier one was told.
    /// Revisions stay monotonic, and an answered claim keeps its answer.
    mutating func forgetServerKnowledge() {
        isRotationRequested = false
        isRotationAccepted = false
        watchlist.acknowledgedRevision = nil
        watchlist.refusedCountry = nil
        evidence.acknowledgedRevision = nil
        evidence.lastSentAt = nil
        if claim.status == .pending {
            claim.status = nil
            claim.retryAt = nil
        }
        sentPushSummary = nil
        retryNotBefore = [:]
        attestFailure = nil
        enrollmentRetries = 0
        provisionalFallback = nil
    }
}

/// UserDefaults-backed state plus the first-launch marker. UserDefaults is removed
/// with the app while Keychain items survive, which is how a reinstall is noticed.
nonisolated protocol BackendStateStoring: Sendable {
    func load() -> BackendState?
    func save(_ state: BackendState)
    var hasLaunchMarker: Bool { get }
    func setLaunchMarker()
}

nonisolated struct UserDefaultsBackendStateStore: BackendStateStoring {
    static let stateKey = "backend.state"
    static let markerKey = "backend.hasLaunched"

    /// `nil` uses the standard defaults.
    private let suiteName: String?
    private var defaults: UserDefaults {
        suiteName.flatMap(UserDefaults.init(suiteName:)) ?? .standard
    }

    init(suiteName: String? = nil) {
        self.suiteName = suiteName
    }

    func load() -> BackendState? {
        guard let data = defaults.data(forKey: Self.stateKey) else { return nil }
        return try? JSONDecoder().decode(BackendState.self, from: data)
    }

    func save(_ state: BackendState) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        defaults.set(data, forKey: Self.stateKey)
    }

    var hasLaunchMarker: Bool { defaults.bool(forKey: Self.markerKey) }

    func setLaunchMarker() {
        defaults.set(true, forKey: Self.markerKey)
    }
}
