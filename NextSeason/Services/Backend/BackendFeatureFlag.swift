//
//  BackendFeatureFlag.swift
//  NextSeason
//

import Foundation

/// Gates every V2 backend behavior (Issue #25). Off unless the Info.plist sets
/// `V2BackendEnabled` to true, and always off under UI tests and the recovery
/// fixture. The fixture swaps in a disposable Watchlist but would still find the
/// real registration in the Keychain, so syncing would overwrite the real list.
///
/// DEBUG builds may also opt in per launch with `-V2BackendEnabled YES`.
nonisolated enum BackendFeatureFlag {
    static let key = "V2BackendEnabled"

    static func isEnabled(
        infoDictionary: [String: Any], launchOverride: Bool, isUITesting: Bool,
        isRecoveryFixture: Bool
    ) -> Bool {
        guard !isUITesting, !isRecoveryFixture else { return false }
        return launchOverride || (infoDictionary[key] as? Bool ?? false)
    }

    @MainActor
    static var isEnabled: Bool {
        #if DEBUG
            let arguments = UserDefaults.standard.volatileDomain(
                forName: UserDefaults.argumentDomain)
            let launchOverride = (arguments[key] as? NSString)?.boolValue ?? false
        #else
            let launchOverride = false
        #endif
        return isEnabled(
            infoDictionary: Bundle.main.infoDictionary ?? [:],
            launchOverride: launchOverride,
            isUITesting: UITestingConfiguration.isEnabled,
            isRecoveryFixture: RecoveryFixture.isActive)
    }
}
