//
//  BackendStartupTests.swift
//  NextSeasonTests
//

import Testing
import UIKit

@testable import NextSeason

/// The two app types `NextSeasonMain` can start.
@MainActor
struct BackendStartupTests {
    @Test("With the switch off, the original app starts")
    func switchOff() {
        let type = NextSeasonMain.appType(isBackendEnabled: false)
        #expect(ObjectIdentifier(type) == ObjectIdentifier(NextSeasonApp.self))
    }

    @Test("With the switch on, the app with the push token delegate starts")
    func switchOn() {
        let type = NextSeasonMain.appType(isBackendEnabled: true)
        #expect(ObjectIdentifier(type) == ObjectIdentifier(NextSeasonBackendApp.self))
    }

    @Test("This test host started with the switch off, and has no push callbacks")
    func runningAppIsUnchanged() throws {
        #expect(BackendFeatureFlag.isEnabled == false)
        let delegate = try #require(UIApplication.shared.delegate)
        #expect(delegate.responds(to: Self.didRegister) == false)
        #expect(delegate.responds(to: Self.didFail) == false)
        // `PushTokenAppDelegate.receiver` is not checked here: it is shared, and
        // `BackendPushTokenTests` may be setting it in parallel. That suite covers it.
    }

    @Test("The switched-on delegate handles only the two token callbacks")
    func delegateIsMinimal() {
        let delegate = PushTokenAppDelegate()
        #expect(delegate.responds(to: Self.didRegister))
        #expect(delegate.responds(to: Self.didFail))
        let others = [
            #selector(UIApplicationDelegate.application(_:didFinishLaunchingWithOptions:)),
            #selector(UIApplicationDelegate.application(_:willFinishLaunchingWithOptions:)),
            #selector(
                UIApplicationDelegate.application(
                    _:didReceiveRemoteNotification:fetchCompletionHandler:)),
            #selector(
                UIApplicationDelegate.application(_:configurationForConnecting:options:)),
        ]
        for selector in others {
            #expect(delegate.responds(to: selector) == false, "\(selector)")
        }
    }

    private static let didRegister = #selector(
        UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:))
    private static let didFail = #selector(
        UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:))
}
