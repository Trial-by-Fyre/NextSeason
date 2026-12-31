//
//  BackendName.swift
//  NextSeason
//

import StoreKit

/// The isolated backend an installation belongs to. Raw values are the `env`
/// strings the server checks.
nonisolated enum BackendName: String, Codable, Sendable {
    case dev
    case beta
    case prod

    /// Only a verified app transaction may choose a backend. Anything else returns
    /// `nil`, and the client does not register.
    init?(environment: AppStore.Environment, isVerified: Bool) {
        guard isVerified else { return nil }
        switch environment {
        case .xcode: self = .dev
        case .sandbox: self = .beta
        case .production: self = .prod
        default: return nil
        }
    }
}

nonisolated protocol BackendResolving: Sendable {
    func verifiedBackend() async -> BackendName?
}

nonisolated struct AppTransactionBackendResolver: BackendResolving {
    func verifiedBackend() async -> BackendName? {
        guard case .verified(let transaction) = try? await AppTransaction.shared else {
            return nil
        }
        return BackendName(environment: transaction.environment, isVerified: true)
    }
}
