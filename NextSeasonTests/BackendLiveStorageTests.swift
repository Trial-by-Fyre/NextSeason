//
//  BackendLiveStorageTests.swift
//  NextSeasonTests
//

import Foundation
import Security
import Testing

@testable import NextSeason

/// The real Keychain and UserDefaults, under names used only by one test run.
struct BackendLiveStorageTests {
    @Test("Keychain items are device-only, do not synchronize, and can be replaced and removed")
    func keychain() throws {
        let service = "NextSeasonTests.\(UUID().uuidString)"
        let store = KeychainBackendSecretStore(service: service)
        defer { for item in BackendSecretItem.allCases { try? store.remove(item) } }

        #expect(try store.read(.credential) == nil)
        try store.write(Data("one".utf8), for: .credential)
        try store.write(Data("two".utf8), for: .credential)
        #expect(try store.read(.credential) == Data("two".utf8))
        #expect(try store.read(.appAttestKeyID) == nil)

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        try #require(SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess)
        let attributes = try #require(result as? [String: Any])
        #expect(
            attributes[kSecAttrAccessible as String] as? String
                == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        #expect((attributes[kSecAttrSynchronizable as String] as? Bool ?? false) == false)

        try store.remove(.credential)
        try store.remove(.credential)
        #expect(try store.read(.credential) == nil)
    }

    @Test("State and the launch marker round-trip through UserDefaults")
    func stateStore() {
        let suite = "NextSeasonTests.\(UUID().uuidString)"
        defer { UserDefaults.standard.removePersistentDomain(forName: suite) }
        let store = UserDefaultsBackendStateStore(suiteName: suite)
        #expect(store.load() == nil)
        #expect(store.hasLaunchMarker == false)

        var state = BackendState()
        state.phase = .upgradePending
        state.stop = BackendStop(reason: .appVersionUnsupported, appVersion: "2.0.1")
        state.registrationEpoch = 3
        state.evidence.transactionIDs = [.max]
        state.retryNotBefore = [.watchlist: BackendHarness.start]
        store.save(state)
        store.setLaunchMarker()
        #expect(UserDefaultsBackendStateStore(suiteName: suite).load() == state)
        #expect(store.hasLaunchMarker)
    }

    @Test("A backend without an HTTPS address is unreachable")
    func endpoints() {
        let endpoints = BackendEndpoints(infoDictionary: [
            "V2BackendURLbeta": "https://beta.example.com",
            "V2BackendURLprod": "http://example.com",
        ])
        #expect(endpoints[.beta]?.host() == "beta.example.com")
        #expect(endpoints[.prod] == nil)
        #expect(endpoints[.dev] == nil)
    }
}
