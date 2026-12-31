//
//  LiveBackendInputs.swift
//  NextSeason
//

import Foundation
import StoreKit

nonisolated extension BackendInputs {
    /// Reads the app's own repository, StoreKit, and the local complimentary grant.
    @MainActor
    static func live(repository: any WatchlistRepository) -> BackendInputs {
        BackendInputs(
            watchlist: { @MainActor in
                try await repository.all().map {
                    BackendWatchlistShow(
                        id: $0.id, isPaused: $0.isPaused, dateAdded: $0.dateAdded)
                }
            },
            evidence: { await storeKitEvidence() },
            hasComplimentaryGrant: { @MainActor in
                KeychainComplimentaryPlusPersistence().hasEntitlement()
            },
            deviceCountry: { countryCode(Locale.current.region?.identifier) }
        )
    }

    /// Signed transactions are forwarded as Apple issued them; the server verifies them.
    private static func storeKitEvidence() async -> BackendEvidence? {
        guard let appTransaction = try? await AppTransaction.shared,
            case .verified = appTransaction
        else { return nil }

        var transactions: [(purchaseDate: Date, value: BackendEvidence.SignedTransaction)] = []
        var isComplete = true
        for await result in Transaction.currentEntitlements {
            let kind = StoreProductID(rawValue: result.unsafePayloadValue.productID)?.kind
            guard kind == .plusAnnual || kind == .plusMonthly else { continue }
            guard case .verified(let transaction) = result else {
                // Plus exists but cannot be proven now, which is not a lapse.
                isComplete = false
                continue
            }
            transactions.append(
                (
                    transaction.purchaseDate,
                    .init(id: transaction.id, jws: result.jwsRepresentation)
                ))
        }
        return BackendEvidence(
            appTransactionJWS: appTransaction.jwsRepresentation,
            transactions: transactions.sorted { $0.purchaseDate > $1.purchaseDate }.map(\.value),
            isComplete: isComplete && !Task.isCancelled)
    }
}
