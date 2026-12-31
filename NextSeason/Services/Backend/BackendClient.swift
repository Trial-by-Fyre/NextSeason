//
//  BackendClient.swift
//  NextSeason
//

import CryptoKit
import Foundation

/// Owns all traffic to the V2 backend: registration, sync, rotation, and deletion.
///
/// Work is pulled, not queued. Each trigger (launch, foreground, network recovery,
/// a local change) starts one pass that compares persisted state with current app
/// state and sends whatever is missing, so a crash or lost response needs no
/// separate recovery path. Triggers during a pass cause one more pass.
///
/// Every request carries the `registrationEpoch` it was sent under. Deletion,
/// reset, and re-registration raise the epoch, and later responses from an older
/// epoch are discarded, so a late 201 cannot bring back a deleted installation.
///
/// The client only reads app state. Local monitoring, local Plus, and the Watchlist
/// never depend on anything here.
actor BackendClient {
    struct Dependencies: Sendable {
        var isEnabled: Bool
        var appVersion: String
        var resolver: any BackendResolving
        var transport: any BackendTransport
        var attestor: any AppAttesting
        var secrets: any BackendSecretStoring
        var stateStore: any BackendStateStoring
        var inputs: BackendInputs
        var now: @Sendable () -> Date = { .now }
    }

    static let watchlistLimit = 1000
    static let evidenceLimit = 5
    static let evidenceInterval: TimeInterval = 24 * 60 * 60
    static let provisionalKeyLifetime: TimeInterval = 24 * 60 * 60
    static let claimRetryInterval: TimeInterval = 7 * 24 * 60 * 60
    /// Waits after the first, second, and third Apple outage or registration 429. One
    /// more failure ends the schedule: registration falls back to provisional, and an
    /// upgrade keeps trying at the last interval.
    static let enrollmentRetryDelays: [TimeInterval] = [60, 5 * 60, 30 * 60]
    private static let maxEnrollmentRestarts = 2
    private static let provisionalPath = PendingEnrollment.Kind.provisional.path
    private static let maxRevisionConflicts = 3

    private let dependencies: Dependencies
    private var now: Date { dependencies.now() }
    private var secrets: any BackendSecretStoring { dependencies.secrets }

    private(set) var state = BackendState()
    /// Last server status, for display and diagnostics only.
    private(set) var lastStatus: InstallationStatusData?

    private var isLoaded = false
    private var backend: BackendName?
    private var drain: (id: UUID, task: Task<Void, Never>)?
    private var needsAnotherPass = false
    private var didReregisterInDrain = false
    private var didRotateInDrain = false
    private var inFlight: Set<BackendRequestKind> = []
    private var isWaitingForInFlight = false

    private var needsStatus = false
    private var needsEntitlementCheck = false
    /// Set by each status read, so one disagreement causes one resend.
    private var planNeedsComparison = false
    private var push: BackendPushRegistration?
    /// Token state from the last status read; `nil` once acted on.
    private var serverToken: APNSTokenStatusData?
    /// Digests of content the server refused. Not resent until it changes or the app
    /// relaunches.
    private var rejectedWatchlistDigests: Set<String> = []

    init(_ dependencies: Dependencies) {
        self.dependencies = dependencies
    }

    // MARK: - Triggers

    /// Launch and return to the foreground.
    func activate() async {
        needsStatus = true
        needsEntitlementCheck = true
        await synchronize()
    }

    func networkDidRecover() async {
        await synchronize()
    }

    func watchlistDidChange() async {
        await synchronize()
    }

    /// `Transaction.updates`, a purchase, or a restore.
    func entitlementsDidChange() async {
        guard loadIfNeeded() else { return }
        state.evidence.requestCount += 1
        persist()
        needsEntitlementCheck = true
        await synchronize()
    }

    func pushRegistrationDidChange(_ registration: BackendPushRegistration) async {
        push = registration
        await synchronize()
    }

    /// Usually temporary, so it is not a withdrawal: what the server has stays, and the
    /// app asks iOS again at the next activation.
    func pushRegistrationDidFail() {
        guard dependencies.isEnabled else { return }
        AppDiagnosticsLogger.breadcrumb("backend_push_registration_failed")
    }

    func setCountry(_ country: String) async {
        guard loadIfNeeded(), let country = BackendInputs.countryCode(country) else { return }
        state.watchlist.country = country
        state.watchlist.refusedCountry = nil
        persist()
        await synchronize()
    }

    /// Replaces the credential's secret while keeping the installation.
    func rotateCredential() async {
        guard loadIfNeeded() else { return }
        state.isRotationRequested = true
        persist()
        await synchronize()
    }

    /// Deletes the server installation. Recorded before anything is sent, so it
    /// survives relaunch and is retried until the server answers.
    func requestDeletion() async {
        guard loadIfNeeded(), state.phase != .serverDeleted else { return }
        supersedeDrain()
        state.registrationEpoch += 1
        state.phase = .deletionPending
        state.stop = nil
        state.retryNotBefore = [:]
        persist()
        await synchronize()
    }

    /// The only way back after deletion; it never happens automatically.
    func registerAgain() async {
        guard loadIfNeeded(), state.phase == .serverDeleted else { return }
        supersedeDrain()
        state.registrationEpoch += 1
        state.phase = .unregistered
        state.isDeletionUnconfirmed = false
        persist()
        needsEntitlementCheck = true
        await synchronize()
    }

    // MARK: - Passes

    private func synchronize() async {
        guard loadIfNeeded() else { return }
        if let drain {
            needsAnotherPass = true
            await drain.task.value
            return
        }
        let id = UUID()
        let task = Task { await runPasses(id) }
        drain = (id, task)
        await task.value
    }

    private func runPasses(_ id: UUID) async {
        didReregisterInDrain = false
        didRotateInDrain = false
        repeat {
            needsAnotherPass = false
            await runPass(id)
        } while isCurrent(id) && needsAnotherPass
        if isCurrent(id) { drain = nil }
    }

    private func isCurrent(_ id: UUID) -> Bool { drain?.id == id }

    /// Lets deletion start at once instead of waiting for a slow request. The
    /// superseded request's answer is discarded by epoch.
    private func supersedeDrain() {
        drain?.task.cancel()
        drain = nil
        needsAnotherPass = false
    }

    private func runPass(_ id: UUID) async {
        guard state.phase != .serverDeleted, !isStopped else { return }
        if state.phase == .deletionPending {
            await delete()
            return
        }
        guard await resolveBackend(), isCurrent(id), !isStopped else { return }

        if [.unregistered, .attesting, .submitting].contains(state.phase) {
            let isProvisional =
                !dependencies.attestor.isSupported || state.provisionalFallback != nil
            await enroll(isProvisional ? .provisional : .register)
        }

        let steps: [() async -> StepResult] = [
            { await self.rotate() },
            { await self.upgradeIfPossible() },
            { await self.refreshStatus() },
            { await self.syncEntitlements() },
            { await self.syncWatchlist() },
            { await self.syncPushToken() },
        ]
        for step in steps {
            guard isCurrent(id), canSync, await step() == .proceed else { return }
        }
    }

    private enum StepResult {
        case proceed
        /// Offline, or the registration changed: end this pass.
        case halt
    }

    private var canSync: Bool {
        !isStopped && [.registered, .provisional, .upgradePending].contains(state.phase)
    }

    private var isStopped: Bool {
        guard let stop = state.stop else { return false }
        return stop.reason != .appVersionUnsupported || stop.appVersion == dependencies.appVersion
    }

    // MARK: - Loading and routing

    /// Loads persisted state once. Returns false when the client is off or the
    /// Keychain is not readable yet; the next trigger tries again.
    private func loadIfNeeded() -> Bool {
        guard dependencies.isEnabled else { return false }
        guard !isLoaded else { return true }
        do {
            // Reading every item first proves the Keychain is available. Before first
            // unlock UserDefaults can also read as empty, which would otherwise look
            // like a reinstall and wipe a good credential.
            let stored = try BackendSecretItem.allCases.filter { try secrets.read($0) != nil }
            if !dependencies.stateStore.hasLaunchMarker {
                for item in stored { try secrets.remove(item) }
                dependencies.stateStore.setLaunchMarker()
                state = BackendState()
            } else {
                state = dependencies.stateStore.load() ?? BackendState()
                // An updated app may try again after `app_version_unsupported`.
                if !isStopped { state.stop = nil }
                try reconcileWithSecrets()
            }
            isLoaded = true
            persist()
            return true
        } catch {
            AppDiagnosticsLogger.breadcrumb("backend_keychain_unavailable")
            return false
        }
    }

    /// The Keychain and UserDefaults cannot be written together, so settle any
    /// difference left by a crash or by restoring a backup to another device.
    private func reconcileWithSecrets() throws {
        let hasCredential = try currentCredential() != nil
        switch state.phase {
        case .registered, .provisional, .upgradePending:
            if !hasCredential { try resetRegistration() }
        case .deletionPending:
            if !hasCredential { finishDeletion(isConfirmed: false) }
        case .serverDeleted:
            try wipeSecrets()
        case .unregistered, .attesting, .submitting:
            // A stored request is replayed and returns the same installation.
            if hasCredential, try secrets.read(.pendingEnrollment) == nil {
                state.phase = .registered
            }
        }
    }

    /// Chooses the backend from the verified app transaction. An existing
    /// registration keeps its own backend while that is unavailable.
    private func resolveBackend() async -> Bool {
        let stored = storedBackend
        let epoch = state.registrationEpoch
        let verified = await dependencies.resolver.verifiedBackend()
        guard epoch == state.registrationEpoch else { return false }
        do {
            guard let verified else {
                backend = stored
                return try stored != nil && currentCredential() != nil
            }
            // For example TestFlight replaced by the App Store build. A credential
            // must never be sent to a different backend.
            if stored != nil, verified != stored { try resetRegistration() }
            // Saved before the new name, so an interrupted switch is repeated.
            dropClaimAnswer(unlessFrom: verified, stored: stored)
            if verified != stored {
                try secrets.write(Data(verified.rawValue.utf8), for: .backendName)
            }
            backend = verified
            return true
        } catch {
            return false
        }
    }

    /// Another backend's claim answer means nothing to this one. Checked on every
    /// resolve, not only when the stored name changes: the name is in the Keychain
    /// and the claim in UserDefaults, so either can be saved without the other.
    private func dropClaimAnswer(unlessFrom verified: BackendName, stored: BackendName?) {
        let claim = state.claim
        guard claim.backend != verified else { return }
        // Earlier builds did not record the backend. While that registration lasts,
        // its own backend gave the answer; otherwise the origin is unknown.
        if claim.backend == nil, verified == stored,
            [.registered, .provisional, .upgradePending].contains(state.phase)
        {
            return
        }
        state.claim = .init(code: claim.code)
        if state.claim != claim { persist() }
    }

    private var storedBackend: BackendName? {
        (try? secrets.read(.backendName))
            .flatMap { BackendName(rawValue: String(decoding: $0, as: UTF8.self)) }
    }

    private func persist() {
        dependencies.stateStore.save(state)
    }

    // MARK: - Credential

    private func currentCredential() throws -> InstallationCredential? {
        guard let data = try secrets.read(.credential),
            let credential = InstallationCredential(token: String(decoding: data, as: UTF8.self))
        else { return nil }
        guard state.isRotationAccepted, let next = try pendingRotationSecret() else {
            return credential
        }
        return InstallationCredential(installationID: credential.installationID, secret: next)
    }

    private func pendingRotationSecret() throws -> InstallationSecret? {
        try secrets.read(.pendingRotationSecret).map(InstallationSecret.init(bytes:))
    }

    private func store(_ credential: InstallationCredential) throws {
        try secrets.write(Data(credential.token.utf8), for: .credential)
    }

    /// Forgets the registration but not the app's choices, ready to register anew.
    private func resetRegistration() throws {
        for item in BackendSecretItem.allCases where item != .backendName {
            try secrets.remove(item)
        }
        state.registrationEpoch += 1
        state.phase = .unregistered
        state.stop = nil
        state.forgetServerKnowledge()
        forgetSession()
        persist()
    }

    private func wipeSecrets() throws {
        for item in BackendSecretItem.allCases { try secrets.remove(item) }
    }

    private func forgetSession() {
        lastStatus = nil
        serverToken = nil
        rejectedWatchlistDigests = []
        planNeedsComparison = false
        needsStatus = true
        needsEntitlementCheck = true
    }

    private func finishDeletion(isConfirmed: Bool) {
        // If this fails, `reconcileWithSecrets` wipes again at the next launch.
        try? wipeSecrets()
        state.registrationEpoch += 1
        state.phase = .serverDeleted
        state.stop = nil
        state.isDeletionUnconfirmed = !isConfirmed
        state.forgetServerKnowledge()
        forgetSession()
        persist()
        AppDiagnosticsLogger.breadcrumb("backend_server_deleted confirmed=\(isConfirmed)")
    }

    private func stopTraffic(_ reason: BackendStop.Reason) {
        state.stop = BackendStop(reason: reason, appVersion: dependencies.appVersion)
        persist()
        AppDiagnosticsLogger.breadcrumb("backend_stopped reason=\(reason.rawValue)")
    }

    // MARK: - Sending

    private enum Outcome {
        case success(BackendResponse)
        /// The server answered and refused this request.
        case rejected(status: Int, error: BackendErrorData?)
        /// Not now: rate limited, or the same kind is still in flight.
        case deferred
        /// No usable answer: offline or a server failure.
        case unavailable
        /// The registration this request belonged to is over, or traffic stopped.
        case ended
    }

    /// The single exit to the network. Handles every answer that concerns the
    /// installation as a whole, so callers only see answers about their request.
    private func send(
        _ kind: BackendRequestKind, _ method: String, _ path: String,
        body: Data? = nil, isAuthenticated: Bool = true
    ) async -> Outcome {
        guard let backend else { return .unavailable }
        if let notBefore = state.retryNotBefore[kind], now < notBefore { return .deferred }
        guard !inFlight.contains(kind) else {
            // Only possible while a superseded request is still unwinding.
            isWaitingForInFlight = true
            return .deferred
        }

        let credential: InstallationCredential?
        do {
            credential = isAuthenticated ? try currentCredential() : nil
        } catch {
            return .unavailable
        }
        if isAuthenticated, credential == nil { return .unavailable }
        let usesRotatedSecret = isAuthenticated && state.isRotationAccepted
        let epoch = state.registrationEpoch
        let isProvisional = [.provisional, .upgradePending].contains(state.phase)

        inFlight.insert(kind)
        let response = try? await dependencies.transport.send(
            BackendRequest(
                backend: backend, kind: kind, method: method, path: path, body: body,
                credential: credential?.token,
                attestFailure: isAuthenticated && isProvisional ? state.attestFailure : nil))
        inFlight.remove(kind)

        guard epoch == state.registrationEpoch else {
            AppDiagnosticsLogger.breadcrumb("backend_stale_response_discarded")
            if isWaitingForInFlight {
                isWaitingForInFlight = false
                Task { await synchronize() }
            }
            return .ended
        }
        guard let response else { return .unavailable }

        if (200..<300).contains(response.status) {
            state.retryNotBefore[kind] = nil
            if usesRotatedSecret, let credential { completeRotation(credential) }
            persist()
            return .success(response)
        }

        let error = try? JSONDecoder().decode(BackendErrorData.self, from: response.body)
        if let delay = error?.retryAfter ?? response.retryAfter {
            let seconds = min(max(delay, 0), 24 * 60 * 60)
            state.retryNotBefore[kind] = now.addingTimeInterval(seconds)
            persist()
        }
        switch (response.status, error?.error) {
        case (401, _) where isAuthenticated:
            if usesRotatedSecret {
                // The new secret was not accepted after all; the old one still is.
                state.isRotationAccepted = false
                persist()
                try? secrets.remove(.pendingRotationSecret)
                return await send(kind, method, path, body: body)
            }
            handleLostCredential()
            return .ended
        case (403, "installation_suspended"):
            stopTraffic(.installationSuspended)
            return .ended
        case (403, "environment_mismatch"):
            stopTraffic(.environmentMismatch)
            return .ended
        case (410, _) where isAuthenticated:
            finishDeletion(isConfirmed: true)
            return .ended
        case (426, _):
            stopTraffic(.appVersionUnsupported)
            return .ended
        case (429, _):
            if !isAuthenticated, state.provisionalFallback == nil, path != Self.provisionalPath {
                recordEnrollmentRetry(.throttled)
            }
            return .deferred
        case (409, "subject_busy"):
            // Another request for the same customer is being processed; nothing is wrong
            // with this one.
            return .deferred
        case (500..., _):
            return .unavailable
        default:
            AppDiagnosticsLogger.breadcrumb(
                "backend_rejected kind=\(kind.rawValue) status=\(response.status)")
            return .rejected(status: response.status, error: error)
        }
    }

    /// 401 `unauthenticated` or `credential_reset`: register again, at most once per
    /// run so a server that keeps refusing cannot cause a loop.
    private func handleLostCredential() {
        if state.phase == .deletionPending {
            finishDeletion(isConfirmed: false)
            return
        }
        do {
            try resetRegistration()
        } catch {
            return
        }
        if !didReregisterInDrain {
            didReregisterInDrain = true
            needsAnotherPass = true
        }
    }

    private static func encode(_ value: some Encodable) -> Data? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try? encoder.encode(value)
    }

    private static func decode<T: Decodable>(_ type: T.Type, _ response: BackendResponse) -> T? {
        try? JSONDecoder().decode(type, from: response.body)
    }

    // MARK: - Enrollment

    private func enroll(_ requestedKind: PendingEnrollment.Kind) async {
        var kind = requestedKind
        // The server refuses provisional access there, which would stop all traffic.
        if kind == .provisional, backend == .dev { return }
        let epoch = state.registrationEpoch
        for _ in 0...Self.maxEnrollmentRestarts {
            // Checked here too, so a waiting period also prevents key generation.
            if let notBefore = state.retryNotBefore[.enrollment], now < notBefore { return }
            let step = await attemptEnrollment(kind)
            // Deletion or a reset while this attempt was outstanding: whatever happened
            // to it, nothing more may follow from it.
            guard epoch == state.registrationEpoch else { return }
            switch step {
            case .finished:
                return
            case .waiting:
                // The retry schedule may just have run out.
                if kind == .register, state.provisionalFallback != nil {
                    // Throttled, so not registered; provisional uses its own request.
                    try? secrets.remove(.pendingEnrollment)
                    await enroll(.provisional)
                }
                return
            case .attestationUnsupported:
                // An installation that is already provisional simply stays so.
                guard kind != .upgrade else {
                    state.phase = .provisional
                    delayEnrollment()
                    return
                }
                guard backend != .dev else { return }
                kind = .provisional
            case .restart:
                break
            }
        }
        delayEnrollment()
    }

    private enum EnrollmentStep {
        case finished
        /// Retry the stored attempt at the next trigger.
        case waiting
        case restart
        case attestationUnsupported
    }

    private func attemptEnrollment(_ kind: PendingEnrollment.Kind) async -> EnrollmentStep {
        let epoch = state.registrationEpoch
        do {
            var pending = try pendingEnrollment()
            // A request that may have reached the server is always settled first, even
            // if App Attest support now reads differently.
            let isSubmitted = pending?.body != nil
            if let current = pending,
                !isSubmitted && (current.kind != kind || current.expiresAt <= now)
                    || current.kind == .provisional && current.expiresAt <= now
            {
                try secrets.remove(.pendingEnrollment)
                pending = nil
            }
            if var current = pending {
                if current.body == nil {
                    try await attest(&current)
                    guard epoch == state.registrationEpoch else { return .finished }
                }
                return try await submit(current)
            }

            guard var started = try await beginEnrollment(kind) else { return .waiting }
            guard epoch == state.registrationEpoch else { return .finished }
            if started.body == nil { try await attest(&started) }
            guard epoch == state.registrationEpoch else { return .finished }
            return try await submit(started)
        } catch let error as AppAttestError {
            // Failures are checked like successes: a late one after deletion or reset
            // must not change state, touch the Keychain, or lead to another request.
            guard epoch == state.registrationEpoch else { return .finished }
            state.attestFailure = error.reason
            persist()
            switch error {
            case .serverUnavailable:
                recordEnrollmentRetry(.serverUnavailable)
                return .waiting
            case .unsupported:
                try? secrets.remove(.pendingEnrollment)
                return .attestationUnsupported
            case .invalidInput, .other:
                // An unusable key ends any run of outages, so repeated failures of this
                // kind can never add up to provisional access.
                state.enrollmentRetries = 0
                do { try discardAttempt(includingKey: true) } catch { return .waiting }
                return .restart
            }
        } catch {
            // Includes cancellation, which keeps the key and the attempt for later.
            guard epoch == state.registrationEpoch else { return .finished }
            return .waiting
        }
    }

    /// Fetches a challenge if one is needed, and stores the attempt before using it.
    private func beginEnrollment(_ kind: PendingEnrollment.Kind) async throws
        -> PendingEnrollment?
    {
        guard let backend else { return nil }
        guard let purpose = kind.challengePurpose else { return try beginProvisional() }
        let outcome = await send(
            .challenge, "POST", "v1/challenges",
            body: Self.encode(ChallengeRequestData(purpose: purpose)),
            isAuthenticated: kind == .upgrade)
        guard case .success(let response) = outcome,
            let challenge = Self.decode(ChallengeData.self, response)
        else { return nil }

        let credential = kind == .upgrade ? try currentCredential() : nil
        let secret = credential?.secret ?? .random()
        let clientData = BackendClientData(
            challenge: challenge.challenge, challengeId: challenge.challengeId,
            credentialVerifier: secret.verifier, env: backend.rawValue,
            installationId: credential?.installationID, purpose: purpose)
        guard let encoded = Self.encode(clientData) else { return nil }
        let pending = PendingEnrollment(
            kind: kind, secret: secret, clientData: String(decoding: encoded, as: UTF8.self),
            expiresAt: Self.date(challenge.expiresAt) ?? now.addingTimeInterval(300))
        try store(pending)
        if kind != .upgrade {
            state.phase = .attesting
            persist()
        }
        return pending
    }

    /// The idempotency key is generated once and kept inside the stored body.
    private func beginProvisional() throws -> PendingEnrollment? {
        let reason = state.provisionalFallback ?? .unsupported
        let secret = InstallationSecret.random()
        let request = ProvisionalRequestData(
            credentialVerifier: secret.verifier, idempotencyKey: UUID().uuidString.lowercased(),
            reason: reason.rawValue)
        guard let body = Self.encode(request) else { return nil }
        let pending = PendingEnrollment(
            kind: .provisional, secret: secret, clientData: nil,
            expiresAt: now.addingTimeInterval(Self.provisionalKeyLifetime), body: body)
        try store(pending)
        state.phase = .submitting
        state.attestFailure = reason
        persist()
        return pending
    }

    private static func date(_ text: String) -> Date? {
        (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(text, strategy: .iso8601))
    }

    private func pendingEnrollment() throws -> PendingEnrollment? {
        try secrets.read(.pendingEnrollment)
            .flatMap { try? JSONDecoder().decode(PendingEnrollment.self, from: $0) }
    }

    private func store(_ pending: PendingEnrollment) throws {
        try secrets.write(try JSONEncoder().encode(pending), for: .pendingEnrollment)
    }

    /// Attests the stored client data, then builds and stores the exact request body.
    private func attest(_ pending: inout PendingEnrollment) async throws {
        guard let clientData = pending.clientData else { return }
        let epoch = state.registrationEpoch
        let key: String
        if let stored = try secrets.read(.appAttestKeyID) {
            key = String(decoding: stored, as: UTF8.self)
        } else {
            key = try await dependencies.attestor.generateKey()
            guard epoch == state.registrationEpoch else { return }
            try secrets.write(Data(key.utf8), for: .appAttestKeyID)
        }
        let attestation = try await dependencies.attestor.attestKey(
            key, clientDataHash: Data(SHA256.hash(data: Data(clientData.utf8))))
        guard epoch == state.registrationEpoch else { return }
        state.attestFailure = nil
        if pending.kind == .upgrade { state.enrollmentRetries = 0 }
        pending.body = Self.encode(
            EnrollmentRequestData(
                keyId: key, attestation: attestation.base64EncodedString(),
                clientData: clientData))
        try store(pending)
        if pending.kind != .upgrade { state.phase = .submitting }
        persist()
    }

    private func submit(_ pending: PendingEnrollment) async throws -> EnrollmentStep {
        let outcome = await send(
            .enrollment, "POST", pending.kind.path, body: pending.body,
            isAuthenticated: pending.kind == .upgrade)
        switch outcome {
        case .success(let response):
            // An unreadable answer is replayed; the server repeats the same result.
            guard let installation = Self.decode(InstallationData.self, response) else {
                return .waiting
            }
            if pending.kind != .upgrade {
                guard
                    let credential = InstallationCredential(
                        installationID: installation.installationId, secret: pending.secret)
                else { return .waiting }
                try store(credential)
            }
            // Credential first, then the attempt, then the phase: a crash in between
            // replays the request instead of losing the installation.
            try secrets.remove(.pendingEnrollment)
            let isProvisional =
                pending.kind == .provisional || installation.status == "provisional"
            state.phase = isProvisional ? .provisional : .registered
            state.enrollmentFailures = 0
            state.enrollmentRetries = 0
            // After a fallback, give Apple or the server time before trying to upgrade.
            let isFallback = pending.kind == .provisional && state.provisionalFallback != nil
            state.retryNotBefore[.enrollment] =
                isFallback ? Self.enrollmentRetryDelays.last.map(now.addingTimeInterval) : nil
            state.provisionalFallback = nil
            persist()
            return .finished
        case .rejected(409, let error) where error?.error == "challenge_restart":
            try discardAttempt(includingKey: false)
            return .restart
        case .rejected(409, let error) where error?.error == "key_already_registered":
            try discardAttempt(includingKey: true)
            return .restart
        case .rejected:
            // Includes `attestation_invalid`. Trying again at once would only repeat it,
            // and it ends any run of outages, so it never counts toward the fallback.
            state.enrollmentRetries = 0
            try discardAttempt(includingKey: true)
            delayEnrollment()
            return .waiting
        case .deferred, .unavailable, .ended:
            return .waiting
        }
    }

    private func discardAttempt(includingKey: Bool) throws {
        try secrets.remove(.pendingEnrollment)
        if includingKey { try secrets.remove(.appAttestKeyID) }
        if state.phase != .upgradePending { state.phase = .unregistered }
        persist()
    }

    /// Counts a failure that deserves a retry, and sets when the next one may happen. An
    /// unusable key or a refused attestation never comes here, so neither can lead to
    /// provisional access.
    private func recordEnrollmentRetry(_ reason: AttestFailureReason) {
        state.enrollmentRetries += 1
        let delays = Self.enrollmentRetryDelays
        let isUpgrade = state.phase == .upgradePending
        // The dev backend has no provisional access, so there the retries go on.
        if state.enrollmentRetries > delays.count, !isUpgrade, backend != .dev {
            state.provisionalFallback = reason
        } else {
            let delay = delays[min(state.enrollmentRetries, delays.count) - 1]
            let retryAt = now.addingTimeInterval(delay)
            state.retryNotBefore[.enrollment] = max(
                state.retryNotBefore[.enrollment] ?? retryAt, retryAt)
        }
        persist()
    }

    /// Repeated refusals back off from one hour to one day.
    private func delayEnrollment() {
        state.enrollmentFailures += 1
        let hours = min(pow(2, Double(min(state.enrollmentFailures, 6) - 1)), 24)
        state.retryNotBefore[.enrollment] = now.addingTimeInterval(hours * 60 * 60)
        persist()
    }

    private func upgradeIfPossible() async -> StepResult {
        if state.phase == .provisional, dependencies.attestor.isSupported {
            state.phase = .upgradePending
            persist()
        }
        // A failed upgrade leaves the provisional credential usable, so sync goes on.
        if state.phase == .upgradePending { await enroll(.upgrade) }
        return .proceed
    }

    // MARK: - Rotation and deletion

    private func rotate() async -> StepResult {
        guard state.isRotationRequested, !state.isRotationAccepted else { return .proceed }
        do {
            // Stored before sending: the server may accept it and the answer be lost.
            let earlier = try pendingRotationSecret()
            let secret = earlier ?? .random()
            try secrets.write(secret.bytes, for: .pendingRotationSecret)
            let outcome = await send(
                .rotation, "POST", "v1/credentials/rotate",
                body: Self.encode(CredentialRotationRequestData(newVerifier: secret.verifier)))
            switch outcome {
            case .success:
                state.isRotationAccepted = true
                state.isRotationRequested = false
                didRotateInDrain = true
                // First use makes the new secret valid, so use it right away.
                needsStatus = true
                persist()
            case .rejected(409, let error)
            where error?.error == "rotation_pending" && earlier != nil:
                // Most likely our own rotation, whose 202 was lost. Try its secret; if it
                // is refused, `send` returns to the old one.
                state.isRotationAccepted = true
                state.isRotationRequested = false
                didRotateInDrain = true
                needsStatus = true
                persist()
            case .rejected:
                try secrets.remove(.pendingRotationSecret)
                state.isRotationRequested = false
                persist()
            case .deferred:
                break
            case .unavailable, .ended:
                return .halt
            }
        } catch {
            return .halt
        }
        return .proceed
    }

    private func completeRotation(_ credential: InstallationCredential) {
        do {
            try store(credential)
            state.isRotationAccepted = false
            persist()
            try secrets.remove(.pendingRotationSecret)
        } catch {
            // The pending secret stays in use, and the next success tries again.
        }
    }

    private func delete() async {
        // Always the backend that holds the installation, whatever this build routes to.
        backend = storedBackend
        do {
            if try currentCredential() == nil {
                // Without a credential nothing can be deleted remotely. Only a submitted
                // request could have created an installation; it holds no Watchlist or
                // token, and the server removes it as an orphan.
                let pending = try pendingEnrollment()
                finishDeletion(isConfirmed: pending?.body == nil)
                return
            }
        } catch {
            return
        }
        if case .success = await send(.deletion, "DELETE", "v1/installations/current") {
            finishDeletion(isConfirmed: true)
        }
    }

    // MARK: - Status

    private func refreshStatus() async -> StepResult {
        guard needsStatus else { return .proceed }
        switch await send(.status, "GET", "v1/installations/current") {
        case .success(let response):
            guard let status = Self.decode(InstallationStatusData.self, response) else {
                return .proceed
            }
            needsStatus = false
            lastStatus = status
            let hadCompletedUpgrade = state.phase == .registered
            apply(status)
            return hadCompletedUpgrade ? await upgradeIfPossible() : .proceed
        case .rejected, .deferred: return .proceed
        case .unavailable, .ended: return .halt
        }
    }

    private func apply(_ status: InstallationStatusData) {
        if status.status == "provisional", state.phase == .registered {
            // The server lost a completed upgrade (for example after a restore). The
            // old key is already bound there, so start over with a new one.
            do {
                try discardAttempt(includingKey: true)
                state.phase = .upgradePending
            } catch {
                needsStatus = true
            }
        } else if status.status == "active", state.phase != .registered {
            try? secrets.remove(.pendingEnrollment)
            state.phase = .registered
        }
        // S3: the server fell behind what it once acknowledged.
        if let acknowledged = state.watchlist.acknowledgedRevision,
            (status.watchlistRevision ?? 0) < acknowledged
        {
            state.watchlist.acknowledgedRevision = nil
        }
        if let acknowledged = state.evidence.acknowledgedRevision,
            (status.evidenceRevision ?? 0) < acknowledged
        {
            state.evidence.acknowledgedRevision = nil
            state.evidence.lastSentAt = nil
        }
        if status.attention?.contains("rotation_required") == true, !didRotateInDrain,
            !state.isRotationAccepted
        {
            state.isRotationRequested = true
            needsAnotherPass = true
            didRotateInDrain = true
        }
        serverToken = status.apnsToken
        planNeedsComparison = true
        persist()
    }

    // MARK: - Entitlements

    /// S5 and S7. Reads StoreKit only after a trigger that could matter.
    private func syncEntitlements() async -> StepResult {
        guard needsEntitlementCheck else { return .proceed }
        let epoch = state.registrationEpoch
        let requestCount = state.evidence.requestCount
        guard let evidence = await dependencies.inputs.evidence() else { return .proceed }
        guard epoch == state.registrationEpoch else { return .halt }

        if isEvidenceDue(evidence) {
            let transactions = evidence.transactions.prefix(Self.evidenceLimit)
            let isComplete =
                evidence.isComplete && evidence.transactions.count <= Self.evidenceLimit
            let result = await sendWithEvidenceRevision(
                .evidence, "v1/entitlements/evidence"
            ) { revision in
                Self.encode(
                    EntitlementEvidenceRequestData(
                        evidenceRevision: revision, complete: isComplete,
                        appTransactionJWS: evidence.appTransactionJWS,
                        transactionJWS: transactions.map(\.jws)))
            }
            switch result {
            case .success, .rejected:
                // A refusal also waits for the next change or day; resending the same
                // evidence at once would be refused again.
                state.evidence.transactionIDs = evidence.transactions.map(\.id).sorted()
                state.evidence.lastSentAt = now
                state.evidence.coveredRequestCount = requestCount
                planNeedsComparison = false
                persist()
            case .deferred: return .proceed
            case .unavailable, .ended: return .halt
            }
        }
        // A trigger that arrived meanwhile keeps the check pending.
        if state.evidence.requestCount == requestCount { needsEntitlementCheck = false }
        return await claimComplimentaryPlus(evidence)
    }

    private func isEvidenceDue(_ evidence: BackendEvidence) -> Bool {
        let sync = state.evidence
        guard let lastSentAt = sync.lastSentAt, sync.requestCount == sync.coveredRequestCount
        else { return true }
        // An incomplete read cannot show that a transaction is gone.
        if evidence.isComplete, evidence.transactions.map(\.id).sorted() != sync.transactionIDs {
            return true
        }
        // While the server is verifying, it already has the evidence.
        if planNeedsComparison, let plan = lastStatus?.effectivePlan, !isComplimentaryOnServer,
            lastStatus?.planReason != "verifying"
        {
            let hasPlus = !evidence.transactions.isEmpty
            if hasPlus != (plan == "plus"), hasPlus || evidence.isComplete { return true }
        }
        let age = now.timeIntervalSince(lastSentAt)
        return age >= Self.evidenceInterval || age < 0
    }

    private var isComplimentaryOnServer: Bool {
        lastStatus?.planReason == "complimentary"
    }

    /// Each attempt uses a new revision, because the signed contents may differ from
    /// an attempt whose answer was lost.
    private func sendWithEvidenceRevision(
        _ kind: BackendRequestKind, _ path: String, body: (Int) -> Data?
    ) async -> Outcome {
        state.evidence.revision += 1
        persist()
        for _ in 0..<Self.maxRevisionConflicts {
            let revision = state.evidence.revision
            let outcome = await send(kind, "POST", path, body: body(revision))
            switch outcome {
            case .success:
                state.evidence.acknowledgedRevision = revision
                persist()
                return outcome
            case .rejected(409, let error) where error?.error == "stale_revision":
                state.evidence.revision =
                    (error?.currentEvidenceRevision ?? error?.currentRevision ?? revision) + 1
                persist()
            default:
                return outcome
            }
        }
        return .deferred
    }

    /// S7. Asks the server to recognize an existing local grant. Local Plus does not
    /// depend on the answer.
    ///
    /// Only this endpoint reports a claim's state, so an unanswered claim is asked
    /// about again, with the same code, after the same 7 days as a rejection.
    private func claimComplimentaryPlus(_ evidence: BackendEvidence) async -> StepResult {
        guard lastStatus != nil, !isComplimentaryOnServer, isClaimDue else { return .proceed }
        let epoch = state.registrationEpoch
        guard await dependencies.inputs.hasComplimentaryGrant() else { return .proceed }
        guard epoch == state.registrationEpoch else { return .halt }

        let code = state.claim.code ?? ComplimentaryClaimCode.random()
        state.claim.code = code
        state.claim.backend = backend
        let outcome = await sendWithEvidenceRevision(
            .claim, "v1/entitlements/complimentary-claim"
        ) { revision in
            Self.encode(
                ComplimentaryClaimRequestData(
                    evidenceRevision: revision, claimCode: code,
                    appTransactionJWS: evidence.appTransactionJWS))
        }
        let nextWeek = now.addingTimeInterval(Self.claimRetryInterval)
        switch outcome {
        case .success(let response):
            let answer = Self.decode(ComplimentaryClaimData.self, response)?.claimStatus
            let status = answer.flatMap(BackendState.ClaimSync.Status.init) ?? .pending
            state.claim.status = status
            state.claim.retryAt = status == .approved ? nil : nextWeek
        case .rejected(403, let error) where error?.error == "claim_revoked":
            state.claim.status = .revoked
            state.claim.retryAt = nil
        case .rejected(_, let error):
            if error?.error == "claim_rejected" { state.claim.status = .rejected }
            state.claim.retryAt = error?.retryAfter.map(now.addingTimeInterval) ?? nextWeek
        case .deferred:
            needsEntitlementCheck = true
        case .unavailable:
            needsEntitlementCheck = true
            return .halt
        case .ended:
            return .halt
        }
        persist()
        return .proceed
    }

    private var isClaimDue: Bool {
        switch state.claim.status {
        case .approved, .revoked: false
        case .pending, .rejected, .expired, nil: state.claim.retryAt.map { now >= $0 } ?? true
        }
    }

    // MARK: - Watchlist

    private func syncWatchlist() async -> StepResult {
        // Set after a 400, to find out whether the country was what the server refused.
        var digestRefusedWithCountry: String?
        for _ in 0..<Self.maxRevisionConflicts {
            let epoch = state.registrationEpoch
            // Unreadable is not empty: send nothing and keep the server's last snapshot.
            guard let shows = try? await dependencies.inputs.watchlist() else { return .proceed }
            guard epoch == state.registrationEpoch else { return .halt }
            let chosenCountry = chooseCountry()
            let country = digestRefusedWithCountry == nil ? chosenCountry : nil

            let rows = Self.rows(for: shows)
            guard let digest = Self.digest(country: country, rows: rows) else { return .proceed }
            guard !rejectedWatchlistDigests.contains(digest) else { return .proceed }
            if digest != state.watchlist.digest {
                state.watchlist.digest = digest
                state.watchlist.revision += 1
                persist()
            }
            let revision = state.watchlist.revision
            guard state.watchlist.acknowledgedRevision != revision else { return .proceed }
            guard rows.count <= Self.watchlistLimit else {
                // Never truncate: the user's list stays whole locally and unsent.
                rejectedWatchlistDigests.insert(digest)
                AppDiagnosticsLogger.breadcrumb("backend_watchlist_too_large")
                return .proceed
            }

            let outcome = await send(
                .watchlist, "PUT", "v1/watchlist",
                body: Self.encode(
                    WatchlistSnapshotData(revision: revision, country: country, shows: rows)))
            switch outcome {
            case .success:
                state.watchlist.acknowledgedRevision = revision
                if digestRefusedWithCountry != nil {
                    state.watchlist.refusedCountry = chosenCountry
                    state.watchlist.country = nil
                }
                persist()
                return .proceed
            case .rejected(409, let error) where error?.error == "stale_revision":
                state.watchlist.revision = (error?.currentRevision ?? revision) + 1
                state.watchlist.acknowledgedRevision = nil
                persist()
            case .rejected(400, _) where country != nil:
                digestRefusedWithCountry = digest
            case .rejected:
                // Refused even without a country, so the content itself is the problem.
                rejectedWatchlistDigests.insert(digest)
                if let digestRefusedWithCountry {
                    rejectedWatchlistDigests.insert(digestRefusedWithCountry)
                }
                return .proceed
            case .deferred: return .proceed
            case .unavailable, .ended: return .halt
            }
        }
        return .proceed
    }

    /// `nil` when the country is unknown; the Watchlist is synchronized without it.
    private func chooseCountry() -> String? {
        if let country = BackendInputs.countryCode(state.watchlist.country) { return country }
        guard let country = BackendInputs.countryCode(dependencies.inputs.deviceCountry()),
            country != state.watchlist.refusedCountry
        else { return nil }
        state.watchlist.country = country
        persist()
        return country
    }

    /// `order` is the app's own lapse order: oldest first, ties by ID
    /// (`WatchlistLimitPolicy`).
    private static func rows(for shows: [BackendWatchlistShow]) -> [WatchlistSnapshotShowData] {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        return
            shows
            .sorted { ($0.dateAdded, $0.id) < ($1.dateAdded, $1.id) }
            .enumerated()
            .map { index, show in
                WatchlistSnapshotShowData(
                    tvmazeId: show.id, state: show.isPaused ? "paused" : "active",
                    addedAt: show.dateAdded.formatted(style), order: index)
            }
    }

    private static func digest(country: String?, rows: [WatchlistSnapshotShowData]) -> String? {
        encode(WatchlistSnapshotData(revision: 0, country: country, shows: rows))
            .map { Data(SHA256.hash(data: $0)).lowercaseHex }
    }

    // MARK: - APNs token

    /// S4 and S6. Until the app reports a push registration, nothing is sent.
    private func syncPushToken() async -> StepResult {
        guard let push else { return .proceed }
        let outcome: Outcome
        let summary: String?
        if let token = push.usableToken {
            let fingerprint = BackendPushRegistration.fingerprint(of: token)
            summary = "\(push.authorizationStatus):\(fingerprint)"
            let isMissingOnServer =
                serverToken.map {
                    $0.state == "none" || $0.state == "not_authorized"
                        || $0.fingerprint != fingerprint
                } ?? false
            guard state.sentPushSummary != summary || isMissingOnServer else { return .proceed }
            outcome = await send(
                .apnsToken, "PUT", "v1/apns-token",
                body: Self.encode(
                    APNSTokenRequestData(
                        authorizationStatus: push.authorizationStatus, token: token)))
        } else {
            summary = nil
            guard state.sentPushSummary != nil || serverToken?.state == "usable" else {
                return .proceed
            }
            outcome = await send(.apnsToken, "DELETE", "v1/apns-token")
        }
        switch outcome {
        case .success:
            state.sentPushSummary = summary
            serverToken = nil
            persist()
            return .proceed
        case .rejected:
            // Compare again after the next status read rather than repeating it now.
            serverToken = nil
            return .proceed
        case .deferred: return .proceed
        case .unavailable, .ended: return .halt
        }
    }
}
