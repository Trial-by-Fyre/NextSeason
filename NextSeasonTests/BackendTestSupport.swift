//
//  BackendTestSupport.swift
//  NextSeasonTests
//

import Foundation
import Synchronization

@testable import NextSeason

struct SimulatedOffline: Error {}

/// In-memory Keychain that counts writes and can be locked.
final class FakeSecretStore: BackendSecretStoring {
    struct Locked: Error {}

    private struct State {
        var items: [BackendSecretItem: Data] = [:]
        var writes = 0
        var isLocked = false
    }

    private let state = Mutex(State())

    var writeCount: Int { state.withLock { $0.writes } }
    var items: [BackendSecretItem: Data] { state.withLock { $0.items } }
    var isLocked: Bool {
        get { state.withLock { $0.isLocked } }
        set { state.withLock { $0.isLocked = newValue } }
    }

    func read(_ item: BackendSecretItem) throws -> Data? {
        try state.withLock {
            if $0.isLocked { throw Locked() }
            return $0.items[item]
        }
    }

    func write(_ data: Data, for item: BackendSecretItem) throws {
        try state.withLock {
            if $0.isLocked { throw Locked() }
            $0.writes += 1
            $0.items[item] = data
        }
    }

    func remove(_ item: BackendSecretItem) throws {
        try state.withLock {
            if $0.isLocked { throw Locked() }
            $0.items[item] = nil
        }
    }

    func seed(_ text: String, for item: BackendSecretItem) {
        state.withLock { $0.items[item] = Data(text.utf8) }
    }
}

final class FakeStateStore: BackendStateStoring {
    private let stored: Mutex<BackendState?>
    private let marker: Mutex<Bool>

    init(state: BackendState? = nil, hasLaunchMarker: Bool = false) {
        stored = Mutex(state)
        marker = Mutex(hasLaunchMarker)
    }

    func load() -> BackendState? { stored.withLock { $0 } }
    func save(_ state: BackendState) { stored.withLock { $0 = state } }
    var hasLaunchMarker: Bool { marker.withLock { $0 } }
    func setLaunchMarker() { marker.withLock { $0 = true } }
}

final class FakeAttestor: AppAttesting {
    private struct State {
        var keys = 0
        var attestations: [(keyID: String, hash: Data)] = []
        var errors: [AppAttestError] = []
    }

    private let state = Mutex(State())
    private let supported: Mutex<Bool>

    init(isSupported: Bool = true) {
        supported = Mutex(isSupported)
    }

    var isSupported: Bool {
        get { supported.withLock { $0 } }
        set { supported.withLock { $0 = newValue } }
    }
    var keyCount: Int { state.withLock { $0.keys } }
    var attestations: [(keyID: String, hash: Data)] { state.withLock { $0.attestations } }

    func failNextAttestation(_ error: AppAttestError) {
        state.withLock { $0.errors.append(error) }
    }

    func generateKey() async throws -> String {
        state.withLock {
            $0.keys += 1
            return "key-\($0.keys)"
        }
    }

    func attestKey(_ keyID: String, clientDataHash: Data) async throws -> Data {
        try state.withLock {
            $0.attestations.append((keyID, clientDataHash))
            if !$0.errors.isEmpty { throw $0.errors.removeFirst() }
            return Data("attestation/\(keyID)+?".utf8)
        }
    }
}

struct FakeResolver: BackendResolving {
    var backend: BackendName?
    func verifiedBackend() async -> BackendName? { backend }
}

/// Scripted server. Unscripted requests succeed the way the contract describes.
/// `hold` suspends a request until `release`, ignoring cancellation, to model an
/// answer that arrives after the client has moved on.
actor FakeBackend {
    enum Reply: Sendable {
        case response(Int, String)
        case offline
        case hold(Int, String)
    }

    private(set) var requests: [BackendRequest] = []
    private(set) var maxConcurrentPerKind = 0
    var statusJSON = #"{"status":"active","effectivePlan":"free"}"#

    private var scripts: [BackendRequestKind: [Reply]] = [:]
    private var active: [BackendRequestKind: Int] = [:]
    private var held: [BackendRequestKind: CheckedContinuation<Void, Never>] = [:]
    private var heldWaiters: [BackendRequestKind: CheckedContinuation<Void, Never>] = [:]
    private var challenges = 0

    func script(_ kind: BackendRequestKind, _ replies: Reply...) {
        scripts[kind, default: []] += replies
    }

    func setStatus(_ json: String) { statusJSON = json }

    func requests(_ kind: BackendRequestKind) -> [BackendRequest] {
        requests.filter { $0.kind == kind }
    }

    func clearRequests() { requests = [] }

    func waitUntilHeld(_ kind: BackendRequestKind) async {
        if held[kind] != nil { return }
        await withCheckedContinuation { heldWaiters[kind] = $0 }
    }

    func release(_ kind: BackendRequestKind) {
        held.removeValue(forKey: kind)?.resume()
    }

    func send(_ request: BackendRequest) async throws -> BackendResponse {
        requests.append(request)
        active[request.kind, default: 0] += 1
        maxConcurrentPerKind = max(maxConcurrentPerKind, active[request.kind] ?? 0)
        defer { active[request.kind, default: 1] -= 1 }

        var reply = defaultReply(to: request)
        if var script = scripts[request.kind], !script.isEmpty {
            reply = script.removeFirst()
            scripts[request.kind] = script
        }
        switch reply {
        case .offline:
            throw SimulatedOffline()
        case .response(let status, let body):
            return BackendResponse(status: status, body: Data(body.utf8))
        case .hold(let status, let body):
            await withCheckedContinuation { continuation in
                held[request.kind] = continuation
                heldWaiters.removeValue(forKey: request.kind)?.resume()
            }
            return BackendResponse(status: status, body: Data(body.utf8))
        }
    }

    private func defaultReply(to request: BackendRequest) -> Reply {
        switch request.kind {
        case .challenge:
            challenges += 1
            return .response(
                200,
                """
                {"challengeId":"c\(challenges)","challenge":"AAAA\(challenges)",
                "expiresAt":"2026-12-20T12:05:00.000Z"}
                """)
        case .enrollment:
            let isProvisional = request.path.hasSuffix("provisional")
            return .response(
                201,
                """
                {"installationId":"inst-1","class":"x",
                "status":"\(isProvisional ? "provisional" : "active")"}
                """)
        case .status: return .response(200, statusJSON)
        case .rotation: return .response(202, "{}")
        case .deletion: return .response(204, "")
        case .claim: return .response(200, #"{"claimStatus":"pending"}"#)
        case .watchlist, .apnsToken, .evidence: return .response(200, "{}")
        }
    }
}

// In an extension: declared on the actor itself, the protocol's `nonisolated` is
// applied to the actor, which does not compile.
extension FakeBackend: BackendTransport {}

/// A client with fakes. `relaunch()` models a new process on the same device.
final class BackendHarness: Sendable {
    static let start = Date(timeIntervalSince1970: 1_797_768_000)  // 2026-12-20T12:00:00Z

    let server = FakeBackend()
    let secrets = FakeSecretStore()
    let stateStore: FakeStateStore
    let attestor: FakeAttestor
    let shows = Mutex<[BackendWatchlistShow]?>([
        BackendWatchlistShow(id: 1, isPaused: false, dateAdded: start)
    ])
    let evidence = Mutex<BackendEvidence?>(
        BackendEvidence(appTransactionJWS: "app", transactions: [], isComplete: true))
    let hasGrant = Mutex(false)
    let deviceCountry = Mutex<String?>("US")
    let clock = Mutex(start)

    init(
        stateStore: FakeStateStore = FakeStateStore(), attestor: FakeAttestor = FakeAttestor()
    ) {
        self.stateStore = stateStore
        self.attestor = attestor
    }

    func client(
        isEnabled: Bool = true, backend: BackendName? = .beta, appVersion: String = "2.0.1"
    ) -> BackendClient {
        BackendClient(
            .init(
                isEnabled: isEnabled, appVersion: appVersion,
                resolver: FakeResolver(backend: backend), transport: server, attestor: attestor,
                secrets: secrets, stateStore: stateStore,
                inputs: BackendInputs(
                    watchlist: { [self] in
                        guard let shows = shows.withLock({ $0 }) else { throw SimulatedOffline() }
                        return shows
                    },
                    evidence: { [self] in evidence.withLock { $0 } },
                    hasComplimentaryGrant: { [self] in hasGrant.withLock { $0 } },
                    deviceCountry: { [self] in deviceCountry.withLock { $0 } }),
                now: { [self] in clock.withLock { $0 } }))
    }

    /// A registered, fully synchronized client with the request log cleared.
    func registeredClient() async -> BackendClient {
        let client = client()
        await client.activate()
        await server.clearRequests()
        return client
    }

    func advance(days: Double) {
        clock.withLock { $0 += days * 24 * 60 * 60 }
    }

    func advance(minutes: Double) {
        clock.withLock { $0 += minutes * 60 }
    }

    func setPlus(_ ids: [UInt64], isComplete: Bool = true) {
        evidence.withLock {
            $0 = BackendEvidence(
                appTransactionJWS: "app",
                transactions: ids.map { .init(id: $0, jws: "jws-\($0)") },
                isComplete: isComplete)
        }
    }

    /// Server status that agrees with what a synchronized client has sent.
    func setStatus(
        status: String = "active", plan: String = "free", reason: String = "none",
        watchlistRevision: Int = 1, evidenceRevision: Int = 100, token: String? = nil,
        attention: String = "[]"
    ) async {
        let token = token.map { #","apnsToken":\#($0)"# } ?? ""
        await server.setStatus(
            """
            {"status":"\(status)","effectivePlan":"\(plan)","planReason":"\(reason)",
            "watchlistRevision":\(watchlistRevision),"evidenceRevision":\(evidenceRevision),
            "attention":\(attention)\(token)}
            """)
    }
}

extension BackendRequest {
    var json: [String: Any] {
        body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
    }

    var clientData: [String: Any] {
        guard let text = json["clientData"] as? String else { return [:] }
        return (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]) ?? [:]
    }
}
