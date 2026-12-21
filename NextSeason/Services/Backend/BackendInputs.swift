//
//  BackendInputs.swift
//  NextSeason
//

import CryptoKit
import Foundation

/// One saved show as the backend sees it.
nonisolated struct BackendWatchlistShow: Equatable, Sendable {
    let id: Int
    let isPaused: Bool
    let dateAdded: Date
}

/// Apple-signed proof of access. `nil` from a source means nothing could be read.
nonisolated struct BackendEvidence: Equatable, Sendable {
    struct SignedTransaction: Equatable, Sendable {
        let id: UInt64
        let jws: String
    }

    let appTransactionJWS: String
    /// Verified, current Plus transactions, newest first.
    let transactions: [SignedTransaction]
    /// True only when StoreKit's entitlement sequence finished and every Plus entry
    /// was usable; otherwise the server must not read an absence as a lapse.
    let isComplete: Bool
}

/// Notification permission and APNs token as the app currently knows them.
nonisolated struct BackendPushRegistration: Equatable, Sendable {
    let authorizationStatus: String
    /// Lowercase hex. `nil` when the app has no token.
    let token: String?

    init(authorizationStatus: String, token: Data?) {
        self.authorizationStatus = authorizationStatus
        self.token = token?.lowercaseHex
    }

    /// The token to offer, or `nil` when the user has withdrawn permission.
    var usableToken: String? {
        Self.allowsNotifications(authorizationStatus) ? token : nil
    }

    static func allowsNotifications(_ authorizationStatus: String) -> Bool {
        ["authorized", "provisional", "ephemeral"].contains(authorizationStatus)
    }

    /// First 8 hex characters of the SHA-256 of the lowercase hex token.
    static func fingerprint(of token: String) -> String {
        String(Data(SHA256.hash(data: Data(token.utf8))).lowercaseHex.prefix(8))
    }
}

/// Reads of app state. The client only reads: nothing the backend says is ever
/// written back to the Watchlist, local monitoring, or local Plus.
nonisolated struct BackendInputs: Sendable {
    /// Throws when the Watchlist cannot be read, which is not an empty Watchlist.
    var watchlist: @Sendable () async throws -> [BackendWatchlistShow]
    var evidence: @Sendable () async -> BackendEvidence?
    var hasComplimentaryGrant: @Sendable () async -> Bool
    /// Initial suggestion when no country has been chosen.
    var deviceCountry: @Sendable () -> String?

    /// The server accepts only two-letter ISO 3166-1 codes. A device region can also be
    /// a UN M.49 area such as "419" (Latin America), which names no country.
    static func countryCode(_ region: String?) -> String? {
        guard let region, region.utf8.count == 2,
            region.utf8.allSatisfy({ (UInt8(ascii: "A")...UInt8(ascii: "Z")).contains($0) })
        else { return nil }
        return region
    }
}

/// Reference code for a complimentary claim: 8 characters of Crockford base32.
nonisolated enum ComplimentaryClaimCode {
    static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    static func random() -> String {
        String((0..<8).map { _ in alphabet[Int.random(in: 0..<alphabet.count)] })
    }
}
