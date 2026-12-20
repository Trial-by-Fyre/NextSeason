//
//  BackendPushTokenTests.swift
//  NextSeasonTests
//

import Foundation
import Testing
import UIKit
import UserNotifications

@testable import NextSeason

/// Serialized because `PushTokenAppDelegate.receiver` is shared.
@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct BackendPushTokenTests {
    /// Permission and registration requests without touching iOS.
    @MainActor
    private final class FakePush {
        var status: String
        var registrations = 0

        init(_ status: String) { self.status = status }

        var registrar: PushRegistrar {
            PushRegistrar(
                authorizationStatus: { self.status },
                registerForRemoteNotifications: { self.registrations += 1 })
        }
    }

    private let harness = BackendHarness()
    private let token = Data([0xAB, 0x01])

    /// Waits for work the delegate callbacks started on the client.
    private func settle(_ client: BackendClient, until count: Int) async throws {
        while await harness.server.requests(.apnsToken).count < count {
            try Task.checkCancellation()
            await Task.yield()
        }
    }

    @Test("With the flag off there is no runtime, so nothing registers or is forwarded")
    func offSwitch() async {
        PushTokenAppDelegate.receiver = nil
        #expect(BackendRuntime.makeIfEnabled(repository: InMemoryWatchlistRepository()) == nil)
        #expect(UIApplication.shared.isRegisteredForRemoteNotifications == false)
        // Even a stray callback has nowhere to go.
        PushTokenAppDelegate().application(
            .shared, didRegisterForRemoteNotificationsWithDeviceToken: token)
        #expect(PushTokenAppDelegate.receiver == nil)

        // And a client that is off ignores a token handed to it directly.
        let push = FakePush("authorized")
        let runtime = BackendRuntime(
            client: harness.client(isEnabled: false), pushRegistrar: push.registrar)
        await runtime.refreshPushRegistration()
        await runtime.didReceivePushToken(token)?.value
        #expect(await harness.server.requests.isEmpty)
        #expect(harness.secrets.writeCount == 0)
        #expect(harness.stateStore.load() == nil)
    }

    @Test("The delegate forwards the token with the app's current permission")
    func tokenForwarding() async throws {
        let client = await harness.registeredClient()
        let push = FakePush("provisional")
        let runtime = BackendRuntime(client: client, pushRegistrar: push.registrar)
        await runtime.refreshPushRegistration()
        #expect(push.registrations == 1)
        #expect(await harness.server.requests.isEmpty)

        PushTokenAppDelegate().application(
            .shared, didRegisterForRemoteNotificationsWithDeviceToken: token)
        try await settle(client, until: 1)
        let request = try #require(await harness.server.requests(.apnsToken).first)
        #expect(request.method == "PUT")
        #expect(request.json["token"] as? String == "ab01")
        #expect(request.json["authorizationStatus"] as? String == "provisional")
    }

    @Test("Withdrawing permission deletes the token and asks iOS for no new one")
    func withdrawal() async throws {
        let client = await harness.registeredClient()
        let push = FakePush("authorized")
        let runtime = BackendRuntime(client: client, pushRegistrar: push.registrar)
        await runtime.refreshPushRegistration()
        await runtime.didReceivePushToken(token)?.value

        push.status = "denied"
        await runtime.refreshPushRegistration()
        #expect(await harness.server.requests(.apnsToken).map(\.method) == ["PUT", "DELETE"])
        #expect(push.registrations == 1)

        // A token that was already on its way is not offered again.
        #expect(runtime.didReceivePushToken(token) == nil)
        #expect(await harness.server.requests(.apnsToken).count == 2)
    }

    @Test("A withdrawal noticed only after relaunch still deletes the token")
    func withdrawalAfterRelaunch() async throws {
        let first = BackendRuntime(
            client: await harness.registeredClient(),
            pushRegistrar: FakePush("authorized").registrar)
        await first.refreshPushRegistration()
        await first.didReceivePushToken(token)?.value

        let second = BackendRuntime(
            client: harness.client(), pushRegistrar: FakePush("denied").registrar)
        await second.refreshPushRegistration()
        #expect(await harness.server.requests(.apnsToken).map(\.method) == ["PUT", "DELETE"])
    }

    @Test("A failed registration is not a withdrawal")
    func failure() async {
        let client = await harness.registeredClient()
        let runtime = BackendRuntime(
            client: client, pushRegistrar: FakePush("authorized").registrar)
        await runtime.refreshPushRegistration()
        await runtime.didReceivePushToken(token)?.value
        await client.pushRegistrationDidFail()
        await client.networkDidRecover()
        #expect(await harness.server.requests(.apnsToken).map(\.method) == ["PUT"])
    }

    @Test("Without permission, nothing is requested, sent, or asked of the user")
    func notDetermined() async {
        let client = await harness.registeredClient()
        let push = FakePush(PushRegistrar.name(for: .notDetermined))
        let runtime = BackendRuntime(client: client, pushRegistrar: push.registrar)
        await runtime.refreshPushRegistration()
        #expect(push.registrations == 0)
        #expect(await harness.server.requests.isEmpty)
    }
}
