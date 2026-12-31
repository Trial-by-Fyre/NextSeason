//
//  BackendRuntime.swift
//  NextSeason
//

import Foundation
import Network

/// Connects app events to `BackendClient`. Created only when `V2BackendEnabled` is
/// on; otherwise the app composes exactly as it did before V2.
///
/// The app never waits for or reads anything from here. Notifications return at
/// once, and the client does its work on its own actor.
@MainActor
final class BackendRuntime {
    let client: BackendClient
    private let pushRegistrar: PushRegistrar
    /// Permission as read before the last token request.
    private var authorizationStatus: String?

    init(client: BackendClient, pushRegistrar: PushRegistrar = .live) {
        self.client = client
        self.pushRegistrar = pushRegistrar
    }

    static func makeIfEnabled(
        isEnabled: Bool = BackendFeatureFlag.isEnabled, repository: any WatchlistRepository
    ) -> BackendRuntime? {
        guard isEnabled else { return nil }
        let info = Bundle.main.infoDictionary ?? [:]
        let version =
            [info["CFBundleShortVersionString"], info["CFBundleVersion"]]
            .compactMap { $0 as? String }.joined(separator: ".")
        return BackendRuntime(
            client: BackendClient(
                .init(
                    isEnabled: true,
                    appVersion: version,
                    resolver: AppTransactionBackendResolver(),
                    transport: URLSessionBackendTransport(
                        endpoints: BackendEndpoints(infoDictionary: info), appVersion: version),
                    attestor: DeviceAppAttestor(),
                    secrets: KeychainBackendSecretStore(),
                    stateStore: UserDefaultsBackendStateStore(),
                    inputs: .live(repository: repository))))
    }

    /// Launch or return to the foreground.
    func didBecomeActive() {
        Task { await client.activate() }
        Task { await refreshPushRegistration() }
    }

    /// Reads the current permission. With permission, asks iOS for the token, which can
    /// change at any launch; without it, tells the client that any token is withdrawn.
    func refreshPushRegistration() async {
        let status = await pushRegistrar.authorizationStatus()
        authorizationStatus = status
        guard BackendPushRegistration.allowsNotifications(status) else {
            await client.pushRegistrationDidChange(
                BackendPushRegistration(authorizationStatus: status, token: nil))
            return
        }
        PushTokenAppDelegate.receiver = self
        pushRegistrar.registerForRemoteNotifications()
    }

    /// Returns its task so tests can wait for the forwarding.
    @discardableResult
    func didReceivePushToken(_ token: Data) -> Task<Void, Never>? {
        // Permission may have been withdrawn since the request; never offer it then.
        guard let authorizationStatus,
            BackendPushRegistration.allowsNotifications(authorizationStatus)
        else { return nil }
        let registration = BackendPushRegistration(
            authorizationStatus: authorizationStatus, token: token)
        return Task { await client.pushRegistrationDidChange(registration) }
    }

    func didFailToReceivePushToken() {
        Task { await client.pushRegistrationDidFail() }
    }

    func watchlistDidChange() {
        Task { await client.watchlistDidChange() }
    }

    func entitlementsDidChange() {
        Task { await client.entitlementsDidChange() }
    }

    /// Retries when connectivity returns. Runs until the calling task is cancelled.
    func observeNetworkRecovery() async {
        var wasSatisfied = true
        for await path in NWPathMonitor() {
            let isSatisfied = path.status == .satisfied
            if isSatisfied, !wasSatisfied { await client.networkDidRecover() }
            wasSatisfied = isSatisfied
        }
    }
}
