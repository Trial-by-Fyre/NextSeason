//
//  PushRegistrar.swift
//  NextSeason
//

import UIKit
import UserNotifications

/// Reads the existing notification permission and asks iOS for an APNs token.
/// Never asks the user for permission.
@MainActor
struct PushRegistrar {
    /// Uses the server's names; see `BackendPushRegistration`.
    var authorizationStatus: () async -> String
    /// The answer arrives at `PushTokenAppDelegate`.
    var registerForRemoteNotifications: () -> Void

    static let live = PushRegistrar(
        authorizationStatus: {
            name(
                for: await UNUserNotificationCenter.current().notificationSettings()
                    .authorizationStatus)
        },
        registerForRemoteNotifications: {
            UIApplication.shared.registerForRemoteNotifications()
        })

    static func name(for status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized: "authorized"
        case .provisional: "provisional"
        case .ephemeral: "ephemeral"
        case .denied: "denied"
        case .notDetermined: "notDetermined"
        @unknown default: "unknown"
        }
    }
}
