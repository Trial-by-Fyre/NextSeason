//
//  BackendSecretStore.swift
//  NextSeason
//

import Foundation
import Security

/// Everything the backend client keeps in the Keychain.
nonisolated enum BackendSecretItem: String, CaseIterable, Sendable {
    case credential
    case appAttestKeyID
    /// `PendingEnrollment`: the exact request, and the secret it commits to.
    case pendingEnrollment
    case pendingRotationSecret
    case backendName
}

/// Reads throw when the Keychain cannot answer (for example before first unlock),
/// so "unavailable" is never mistaken for "missing".
nonisolated protocol BackendSecretStoring: Sendable {
    func read(_ item: BackendSecretItem) throws -> Data?
    func write(_ data: Data, for item: BackendSecretItem) throws
    func remove(_ item: BackendSecretItem) throws
}

/// Device-only, non-synchronizing Keychain items. They never reach iCloud Keychain
/// or another device. Never store this material in SwiftData or UserDefaults.
nonisolated struct KeychainBackendSecretStore: BackendSecretStoring {
    struct KeychainError: Error {
        let status: OSStatus
    }

    private let service: String

    init(service: String = "com.TrialByFyre.NextSeason.backend") {
        self.service = service
    }

    func read(_ item: BackendSecretItem) throws -> Data? {
        var query = query(for: item)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess: return result as? Data
        case errSecItemNotFound: return nil
        default: throw KeychainError(status: status)
        }
    }

    /// Updates in place, so an interrupted write cannot lose the previous value.
    func write(_ data: Data, for item: BackendSecretItem) throws {
        let values: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query(for: item) as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            let item = query(for: item).merging(values) { _, new in new }
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    func remove(_ item: BackendSecretItem) throws {
        let status = SecItemDelete(query(for: item) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError(status: status)
        }
    }

    private func query(for item: BackendSecretItem) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: item.rawValue,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
