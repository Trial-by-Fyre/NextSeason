import Combine
import Foundation
import UIKit
import UserNotifications

@MainActor
final class RegistrationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate,
    ObservableObject
{
    @Published private(set) var status = "Ready to register this iPhone."
    @Published private(set) var isRegistering = false
    @Published private(set) var lastAlert: String?

    private let tokenFile = URL.cachesDirectory.appending(path: "apns-device-token")

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func register() {
        guard !isRegistering else { return }
        isRegistering = true
        status = "Waiting for notification permission and APNs registration."
        Task {
            do {
                if FileManager.default.fileExists(atPath: tokenFile.path) {
                    try FileManager.default.removeItem(at: tokenFile)
                }
                let allowed = try await UNUserNotificationCenter.current()
                    .requestAuthorization(options: [.alert, .sound])
                guard allowed else {
                    reportFailure("Allow notifications in Settings, then try again.")
                    return
                }
                UIApplication.shared.registerForRemoteNotifications()
            } catch {
                reportFailure("Couldn’t prepare registration (\((error as NSError).code)).")
            }
        }
    }

    func application(
        _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data
    ) {
        // Only this development app can write the file. Export via a connected
        // Xcode device session while it is unlocked. Never display or log it.
        let hex = token.map { String(format: "%02x", $0) }.joined()
        do {
            try Data(hex.utf8).write(to: tokenFile, options: [.atomic, .completeFileProtection])
            status = "Registered with APNs. Keep this iPhone unlocked for the test."
            isRegistering = false
        } catch {
            reportFailure("APNs registered the device, but the protected token could not be saved.")
        }
    }

    func application(
        _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        let failure = error as NSError
        reportFailure("APNs registration failed (\(failure.domain) \(failure.code)).")
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let content = notification.request.content
        if content.title == "NextSeason APNs Sandbox" {
            await recordAlert(content.body)
        }
        return [.banner, .list, .sound]
    }

    private func recordAlert(_ message: String) {
        lastAlert = message
    }

    private func reportFailure(_ message: String) {
        status = message
        isRegistering = false
    }
}
