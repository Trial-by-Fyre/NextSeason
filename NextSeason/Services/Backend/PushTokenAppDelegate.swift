//
//  PushTokenAppDelegate.swift
//  NextSeason
//

import UIKit

/// Only forwards the result of `registerForRemoteNotifications`, which SwiftUI
/// cannot receive itself. Installed only while the V2 backend is enabled
/// (`NextSeasonMain`). Keep all other behavior out of this type.
final class PushTokenAppDelegate: NSObject, UIApplicationDelegate {
    /// Set by `BackendRuntime` before it registers, so no result can arrive earlier.
    static weak var receiver: BackendRuntime?

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Self.receiver?.didReceivePushToken(deviceToken)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: any Error
    ) {
        Self.receiver?.didFailToReceivePushToken()
    }
}
