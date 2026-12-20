//
//  ChangeReportingPurchaseStoreClient.swift
//  NextSeason
//

import Foundation

/// Reports verified Plus transactions and completed restores after the app has
/// processed them. Installed only when the V2 backend is enabled. Every call goes
/// to `base` unchanged, so local Plus behaves exactly as without it.
@MainActor
final class ChangeReportingPurchaseStoreClient: PurchaseStoreClient {
    private let base: any PurchaseStoreClient
    private let didChange: @MainActor () -> Void

    init(base: any PurchaseStoreClient, didChange: @escaping @MainActor () -> Void) {
        self.base = base
        self.didChange = didChange
    }

    func loadProducts(ids: [String]) async throws -> [StoreProduct] {
        try await base.loadProducts(ids: ids)
    }

    func purchase(
        productID: String, confirmation: PurchaseConfirmation?,
        onVerified: @escaping @MainActor (StoreTransaction) async -> Void
    ) async throws -> PurchaseOutcome {
        try await base.purchase(
            productID: productID, confirmation: confirmation, onVerified: reporting(onVerified))
    }

    func plusEntitlementStatus() async -> PlusEntitlementStatus {
        await base.plusEntitlementStatus()
    }

    func restorePurchases() async throws {
        try await base.restorePurchases()
        didChange()
    }

    func retryDeferredTransactions() async {
        await base.retryDeferredTransactions()
    }

    func observeTransactionUpdates(
        _ onVerified: @escaping @MainActor (StoreTransaction) async -> Void
    ) {
        base.observeTransactionUpdates(reporting(onVerified))
    }

    func stopObservingTransactionUpdates() {
        base.stopObservingTransactionUpdates()
    }

    private func reporting(
        _ onVerified: @escaping @MainActor (StoreTransaction) async -> Void
    ) -> @MainActor (StoreTransaction) async -> Void {
        { [didChange] transaction in
            await onVerified(transaction)
            switch transaction.kind {
            case .plusAnnual, .plusMonthly: didChange()
            case .tip, .none: break
            }
        }
    }
}
