import Foundation
import Security

/// Device-only storage for the App Attest key ID and installation credential.
///
/// Items use `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, so they are
/// neither synchronized through iCloud Keychain nor restored onto a different
/// device. Keychain items can outlive app deletion, while the App Attest key
/// does not, so a first-launch marker in UserDefaults (which is removed with
/// the app) clears stale items after a reinstall.
struct DeviceStore {
    enum Item: String, CaseIterable {
        case keyID = "app-attest-key-id"
        case credential = "installation-credential"
        case installationID = "installation-id"
    }

    private let service = "com.TrialByFyre.NextSeason.AppAttestPOC"
    private let launchMarker = "AppAttestPOC.hasLaunched"

    /// Returns true when stale Keychain items from an earlier install were removed.
    func clearIfReinstalled() -> Bool {
        guard !UserDefaults.standard.bool(forKey: launchMarker) else { return false }
        let hadItems = Item.allCases.contains { read($0) != nil }
        clearAll()
        UserDefaults.standard.set(true, forKey: launchMarker)
        return hadItems
    }

    func read(_ item: Item) -> String? {
        var query = baseQuery(item)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
            let data = result as? Data
        else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func write(_ value: String, for item: Item) throws {
        SecItemDelete(baseQuery(item) as CFDictionary)
        var attributes = baseQuery(item)
        attributes[kSecValueData as String] = Data(value.utf8)
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }

    func remove(_ item: Item) {
        SecItemDelete(baseQuery(item) as CFDictionary)
    }

    func clearAll() {
        Item.allCases.forEach(remove)
    }

    private func baseQuery(_ item: Item) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: item.rawValue,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
