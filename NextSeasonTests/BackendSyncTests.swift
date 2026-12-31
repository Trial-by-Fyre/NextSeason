//
//  BackendSyncTests.swift
//  NextSeasonTests
//

import Foundation
import Synchronization
import Testing

@testable import NextSeason

@Suite(.timeLimit(.minutes(1)))
struct BackendSyncTests {
    private let harness = BackendHarness()
    private let token = BackendPushRegistration(
        authorizationStatus: "authorized", token: Data([0xAB, 0x01]))
    private let withdrawn = BackendPushRegistration(
        authorizationStatus: "denied", token: Data([0xAB, 0x01]))

    private func show(_ id: Int, paused: Bool = false, after seconds: Double = 0)
        -> BackendWatchlistShow
    {
        BackendWatchlistShow(
            id: id, isPaused: paused, dateAdded: BackendHarness.start + seconds)
    }

    private func revisions(_ kind: BackendRequestKind, _ key: String) async -> [Int] {
        await harness.server.requests(kind).compactMap { $0.json[key] as? Int }
    }

    // MARK: S1–S3

    @Test("S1: each change raises the revision and sends one complete snapshot")
    func s1Change() async throws {
        let client = await harness.registeredClient()
        harness.shows.withLock { $0 = [show(7, after: 60), show(3, paused: true)] }
        await client.watchlistDidChange()
        await client.watchlistDidChange()  // Nothing new: nothing sent.

        let request = try #require(await harness.server.requests(.watchlist).first)
        #expect(await revisions(.watchlist, "revision") == [2])
        #expect(request.method == "PUT")
        #expect(
            request.body.map { String(decoding: $0, as: UTF8.self) }
                == #"{"complete":true,"country":"US","revision":2,"shows":[{"addedAt":"2026-12-20T12:00:00.000Z","order":0,"state":"paused","tvmazeId":3},{"addedAt":"2026-12-20T12:01:00.000Z","order":1,"state":"active","tvmazeId":7}]}"#
        )
    }

    @Test("S1: an unsent change is retried on recovery, foreground, and relaunch")
    func s1Retry() async {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await harness.server.script(.watchlist, .offline, .offline, .response(503, "{}"))
        harness.shows.withLock { $0 = [] }
        await client.watchlistDidChange()
        await client.networkDidRecover()
        await client.activate()
        await harness.client().activate()
        // The same revision each time: an identical retry.
        #expect(await revisions(.watchlist, "revision") == [2, 2, 2, 2])
        #expect(harness.stateStore.load()?.watchlist.acknowledgedRevision == 2)
    }

    @Test("S1: a change made while a send is in flight is sent afterward")
    func s1ChangeDuringSend() async {
        let client = await harness.registeredClient()
        await harness.server.script(.watchlist, .hold(200, "{}"))
        harness.shows.withLock { $0 = [show(2)] }
        async let first: Void = client.watchlistDidChange()
        await harness.server.waitUntilHeld(.watchlist)
        harness.shows.withLock { $0 = [show(2), show(3)] }
        async let second: Void = client.watchlistDidChange()
        // Both triggers share one drain, so release after the second has joined.
        await Task.yield()
        await harness.server.release(.watchlist)
        _ = await (first, second)
        #expect(await revisions(.watchlist, "revision") == [2, 3])
        #expect(await harness.server.maxConcurrentPerKind == 1)
    }

    @Test("An unreadable Watchlist is never sent as an empty one")
    func unreadableWatchlist() async {
        let client = await harness.registeredClient()
        harness.shows.withLock { $0 = nil }
        await client.watchlistDidChange()
        #expect(await harness.server.requests.isEmpty)
        #expect(await client.state.watchlist.revision == 1)
    }

    @Test("More than 1,000 shows are neither truncated nor sent")
    func watchlistLimit() async {
        let client = await harness.registeredClient()
        harness.shows.withLock { $0 = (1...1001).map { self.show($0) } }
        await client.watchlistDidChange()
        #expect(await harness.server.requests.isEmpty)
        harness.shows.withLock { $0 = (1...1000).map { self.show($0) } }
        await client.watchlistDidChange()
        #expect(
            (await harness.server.requests(.watchlist).first?.json["shows"] as? [Any])?.count
                == 1000)
    }

    @Test("The country is chosen once, and changing it sends a new revision")
    func country() async {
        let client = await harness.registeredClient()
        await client.setCountry("CA")
        let request = await harness.server.requests(.watchlist).first
        #expect(request?.json["country"] as? String == "CA")
        #expect(request?.json["revision"] as? Int == 2)
    }

    @Test("S2: a stale revision continues from the server's current one")
    func s2Stale() async {
        let client = await harness.registeredClient()
        await harness.server.script(
            .watchlist, .response(409, #"{"error":"stale_revision","currentRevision":41}"#))
        harness.shows.withLock { $0 = [] }
        await client.watchlistDidChange()
        #expect(await revisions(.watchlist, "revision") == [2, 42])
        #expect(await client.state.watchlist.acknowledgedRevision == 42)
    }

    @Test("S3: a server that fell behind gets the snapshot again")
    func s3ServerBehind() async {
        let client = await harness.registeredClient()
        await harness.setStatus(watchlistRevision: 1)
        await client.activate()
        #expect(await harness.server.requests(.watchlist).isEmpty)
        await harness.setStatus(watchlistRevision: 0)
        await client.activate()
        #expect(await revisions(.watchlist, "revision") == [1])
    }

    // MARK: S4 and S6

    @Test("The token fingerprint hashes the lowercase hex text")
    func fingerprint() {
        #expect(token.token == "ab01")
        // printf 'ab01' | shasum -a 256
        #expect(BackendPushRegistration.fingerprint(of: "ab01") == "cac7a9a6")
    }

    @Test(
        "S4: the token is resent when the server lacks it or has another one",
        arguments: [
            (#"{"state":"none"}"#, 1),
            (#"{"state":"usable","fingerprint":"00000000"}"#, 1),
            (#"{"state":"usable","fingerprint":"cac7a9a6"}"#, 0),
        ])
    func s4Resend(serverToken: String, expectedSends: Int) async throws {
        let client = await harness.registeredClient()
        await client.pushRegistrationDidChange(token)
        let first = try #require(await harness.server.requests(.apnsToken).first)
        #expect(first.method == "PUT")
        #expect(first.json["token"] as? String == "ab01")
        #expect(first.json["authorizationStatus"] as? String == "authorized")
        await harness.server.clearRequests()

        await harness.setStatus(token: serverToken)
        await client.activate()
        #expect(await harness.server.requests(.apnsToken).count == expectedSends)
        // A token update never resends the Watchlist.
        #expect(await harness.server.requests(.watchlist).isEmpty)
    }

    @Test("S6: a withdrawn token that the server still uses is deleted")
    func s6Withdrawn() async {
        let client = await harness.registeredClient()
        await harness.setStatus(token: #"{"state":"usable","fingerprint":"cac7a9a6"}"#)
        await client.activate()
        #expect(await harness.server.requests(.apnsToken).isEmpty)  // Not known yet locally.
        await client.pushRegistrationDidChange(withdrawn)
        #expect(await harness.server.requests(.apnsToken).map(\.method) == ["DELETE"])
        await client.pushRegistrationDidChange(withdrawn)
        #expect(await harness.server.requests(.apnsToken).count == 1)
    }

    // MARK: S5

    @Test("S5: unchanged evidence is sent at most once a day")
    func s5Daily() async {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await client.activate()
        harness.advance(days: 0.9)
        await client.activate()
        #expect(await harness.server.requests(.evidence).isEmpty)
        harness.advance(days: 0.1)
        await client.activate()
        #expect(await harness.server.requests(.evidence).count == 1)
    }

    @Test("S5: an update, purchase, or restore sends evidence, surviving a relaunch offline")
    func s5Update() async throws {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await harness.server.script(.evidence, .offline)
        await client.entitlementsDidChange()
        await harness.client().activate()
        await harness.client().activate()
        let sent = await harness.server.requests(.evidence)
        #expect(sent.count == 2)
        #expect(sent.last?.json["appTransactionJWS"] as? String == "app")
    }

    @Test("S5: a changed set of Plus transactions sends evidence")
    func s5TransactionsChanged() async {
        let client = await harness.registeredClient()
        await harness.setStatus(plan: "plus")
        harness.setPlus([5])
        await client.activate()
        let request = await harness.server.requests(.evidence).first
        #expect(request?.json["transactionJWS"] as? [String] == ["jws-5"])
        #expect(request?.json["complete"] as? Bool == true)

        // An unfinished read does not prove that a transaction is gone.
        await harness.server.clearRequests()
        harness.setPlus([], isComplete: false)
        await client.activate()
        #expect(await harness.server.requests(.evidence).isEmpty)
    }

    @Test("S5: a disagreeing plan sends evidence once per status read")
    func s5PlanDisagrees() async {
        let client = await harness.registeredClient()
        await harness.setStatus(plan: "plus", reason: "verified")
        await client.activate()
        await client.watchlistDidChange()
        #expect(await harness.server.requests(.evidence).count == 1)

        await harness.server.clearRequests()
        await harness.setStatus(plan: "plus", reason: "complimentary")
        await client.activate()
        #expect(await harness.server.requests(.evidence).isEmpty)

        // The server already has the evidence and is checking it.
        harness.setPlus([1])
        await client.entitlementsDidChange()
        await harness.server.clearRequests()
        await harness.setStatus(plan: "free", reason: "verifying")
        await client.activate()
        #expect(await harness.server.requests(.evidence).isEmpty)
    }

    @Test("S5: at most five transactions are sent, and a cut set is not called complete")
    func s5Limit() async {
        let client = await harness.registeredClient()
        harness.setPlus([1, 2, 3, 4, 5, 6])
        await client.entitlementsDidChange()
        let request = await harness.server.requests(.evidence).first
        #expect((request?.json["transactionJWS"] as? [String])?.count == 5)
        #expect(request?.json["complete"] as? Bool == false)
    }

    @Test("S5: a stale evidence revision continues from the server's current one")
    func s5Stale() async {
        let client = await harness.registeredClient()
        await harness.server.script(
            .evidence, .response(409, #"{"error":"stale_revision","currentEvidenceRevision":8}"#),
            .response(202, #"{"planReason":"pending_verification"}"#))
        await client.entitlementsDidChange()
        #expect(await revisions(.evidence, "evidenceRevision") == [2, 9])
    }

    // MARK: S7

    /// One activation that may claim, and how many claims have been sent so far.
    private func claimCount(after days: Double = 0) async -> Int {
        harness.advance(days: days)
        await harness.client().activate()
        return await harness.server.requests(.claim).count
    }

    @Test(
        "S7: a claim is sent once, then again with the same code only after 7 days",
        arguments: ["pending", "rejected", "expired"])
    func s7Claim(status: String) async throws {
        harness.hasGrant.withLock { $0 = true }
        await harness.setStatus()
        await harness.server.script(.claim, .response(200, #"{"claimStatus":"\#(status)"}"#))
        #expect(await claimCount() == 1)
        #expect(await claimCount(after: 6.9) == 1)
        #expect(await claimCount(after: 0.2) == 2)

        let codes = await harness.server.requests(.claim).compactMap {
            $0.json["claimCode"] as? String
        }
        let code = try #require(codes.first)
        #expect(codes == [code, code])
        #expect(code.count == 8)
        #expect(code.allSatisfy { ComplimentaryClaimCode.alphabet.contains($0) })
    }

    @Test("S7: claim_rejected waits exactly as long as the server says")
    func s7RejectedWait() async {
        harness.hasGrant.withLock { $0 = true }
        await harness.setStatus()
        await harness.server.script(
            .claim, .response(409, #"{"error":"claim_rejected","retryAfter":259200}"#))
        #expect(await claimCount() == 1)
        #expect(await claimCount(after: 2.9) == 1)
        #expect(await claimCount(after: 0.2) == 2)
    }

    @Test(
        "S7: an approved or revoked claim is never sent again",
        arguments: [
            (200, #"{"claimStatus":"approved"}"#), (403, #"{"error":"claim_revoked"}"#),
        ])
    func s7Final(status: Int, body: String) async {
        harness.hasGrant.withLock { $0 = true }
        await harness.setStatus()
        await harness.server.script(.claim, .response(status, body))
        #expect(await claimCount() == 1)
        #expect(await claimCount(after: 30) == 1)

        // Not even by a new registration.
        let client = harness.client()
        await client.requestDeletion()
        await client.registerAgain()
        #expect(await claimCount(after: 30) == 1)
    }

    /// Registers, gets the scripted claim answer, and deletes the server data.
    private func claimThenDelete(status: Int, body: String) async {
        harness.hasGrant.withLock { $0 = true }
        await harness.server.script(.claim, .response(status, body))
        let client = harness.client()
        await client.activate()
        #expect(await harness.server.requests(.claim).count == 1)
        await client.requestDeletion()
        #expect(await client.state.phase == .serverDeleted)
    }

    @Test(
        "S7: after deletion, another backend is asked again with the same code",
        arguments: [
            (200, #"{"claimStatus":"approved"}"#), (403, #"{"error":"claim_revoked"}"#),
            (409, #"{"error":"claim_rejected","retryAfter":259200}"#),
        ])
    func claimAnswerStaysWithItsBackend(status: Int, body: String) async {
        await claimThenDelete(status: status, body: body)

        // For example TestFlight replaced by the App Store build.
        let switched = harness.client(backend: .prod)
        await switched.activate()
        await switched.registerAgain()
        let claims = await harness.server.requests(.claim)
        #expect(claims.map(\.backend) == [.beta, .prod])
        #expect(Set(claims.compactMap { $0.json["claimCode"] as? String }).count == 1)
    }

    @Test(
        "S7: after deletion, the same backend is not asked again about an answered claim",
        arguments: [
            (200, #"{"claimStatus":"approved"}"#), (403, #"{"error":"claim_revoked"}"#),
            (409, #"{"error":"claim_rejected","retryAfter":259200}"#),
        ])
    func claimAnswerSurvivesDeletionOnSameBackend(status: Int, body: String) async {
        await claimThenDelete(status: status, body: body)

        let relaunched = harness.client()
        await relaunched.activate()
        await relaunched.registerAgain()
        #expect(await relaunched.state.phase == .registered)
        #expect(await harness.server.requests(.claim).count == 1)
    }

    @Test("S7: the same backend recovers an approved claim from the evidence sent again")
    func approvedClaimIsRecoveredFromEvidence() async throws {
        // Complimentary Plus only: there are no StoreKit transactions to send.
        await claimThenDelete(status: 200, body: #"{"claimStatus":"approved"}"#)
        await harness.server.clearRequests()

        let relaunched = harness.client()
        await relaunched.activate()
        #expect(await harness.server.requests.isEmpty)
        await relaunched.registerAgain()

        // The server links an approved claim when evidence arrives, so this is enough.
        let evidence = await harness.server.requests(.evidence)
        #expect(evidence.count == 1)
        let request = try #require(evidence.first)
        #expect(request.backend == .beta)
        #expect(request.json["appTransactionJWS"] as? String == "app")
        #expect(request.json["complete"] as? Bool == true)
        #expect((request.json["transactionJWS"] as? [String])?.isEmpty == true)
        #expect(await relaunched.state.evidence.acknowledgedRevision != nil)
        #expect(await harness.server.requests(.claim).isEmpty)
    }

    /// State as an earlier build saved it, without the claim's backend.
    private func withoutClaimBackend(_ state: BackendState) throws -> BackendState {
        var json = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        var claim = try #require(json["claim"] as? [String: Any])
        #expect(claim.removeValue(forKey: "backend") != nil)
        json["claim"] = claim
        return try JSONDecoder().decode(
            BackendState.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test(
        "S7: a claim answer saved without its backend is kept while still registered",
        arguments: [
            (200, #"{"claimStatus":"approved"}"#), (403, #"{"error":"claim_revoked"}"#),
        ])
    func olderClaimStateStillRegistered(status: Int, body: String) async throws {
        harness.hasGrant.withLock { $0 = true }
        await harness.server.script(.claim, .response(status, body))
        let client = harness.client()
        await client.activate()
        let answered = await client.state
        harness.stateStore.save(try withoutClaimBackend(answered))

        let updated = harness.client()
        await updated.activate()
        #expect(await updated.state.phase == .registered)
        #expect(await updated.state.claim.status == answered.claim.status)
        #expect(await harness.server.requests(.claim).count == 1)
    }

    @Test(
        "S7: after deletion, a claim answer saved without its backend is asked for once more",
        arguments: [BackendName.beta, .prod],
        [
            #"{"claimStatus":"approved"}"#, #"{"claimStatus":"rejected"}"#,
            #"{"claimStatus":"revoked"}"#,
        ])
    func olderClaimStateAfterDeletion(backend: BackendName, body: String) async throws {
        await claimThenDelete(status: 200, body: body)
        let saved = try #require(harness.stateStore.load())
        harness.stateStore.save(try withoutClaimBackend(saved))
        await harness.server.script(.claim, .response(200, body))

        let updated = harness.client(backend: backend)
        await updated.activate()
        await updated.registerAgain()
        await updated.activate()
        #expect(await updated.state.phase == .registered)
        // Asked once with the same code; the answer then belongs to this backend.
        let claims = await harness.server.requests(.claim)
        #expect(claims.map(\.backend) == [.beta, backend])
        #expect(Set(claims.compactMap { $0.json["claimCode"] as? String }).count == 1)
        #expect(await updated.state.claim.backend == backend)
    }

    /// The Keychain and UserDefaults are not written together, so an app that ends
    /// during a switch can leave the new backend's name beside the old claim answer.
    /// `registered` stands for the reset of the registration being lost as well.
    @Test(
        "S7: a switch interrupted after saving the backend name still asks the new backend",
        arguments: [
            (200, #"{"claimStatus":"approved"}"#), (403, #"{"error":"claim_revoked"}"#),
            (409, #"{"error":"claim_rejected","retryAfter":259200}"#),
        ],
        [
            (BackendPhase.unregistered, true), (.unregistered, false), (.registered, true),
            (.registered, false),
        ])
    func interruptedSwitch(
        answer: (status: Int, body: String), saved: (phase: BackendPhase, hasClaimBackend: Bool)
    ) async throws {
        await claimThenDelete(status: answer.status, body: answer.body)
        var state = try #require(harness.stateStore.load())
        state.phase = saved.phase
        if !saved.hasClaimBackend { state = try withoutClaimBackend(state) }
        harness.stateStore.save(state)
        harness.secrets.seed(BackendName.prod.rawValue, for: .backendName)

        let relaunched = harness.client(backend: .prod)
        await relaunched.activate()
        #expect(await relaunched.state.phase == .registered)
        let claims = await harness.server.requests(.claim)
        #expect(claims.map(\.backend) == [.beta, .prod])
        #expect(Set(claims.compactMap { $0.json["claimCode"] as? String }).count == 1)
        #expect(await relaunched.state.claim.backend == .prod)
    }

    @Test("S7: the old claim answer is dropped before the new backend name is saved")
    func claimIsClearedBeforeBackendName() async throws {
        harness.hasGrant.withLock { $0 = true }
        await harness.server.script(.claim, .response(200, #"{"claimStatus":"approved"}"#))
        await harness.client().activate()
        let code = try #require(harness.stateStore.load()?.claim.code)

        harness.secrets.failNextWrite(of: .backendName)
        await harness.client(backend: .prod).activate()
        #expect(harness.secrets.items[.backendName] == Data(BackendName.beta.rawValue.utf8))
        #expect(harness.stateStore.load()?.claim == .init(code: code))
        #expect(await harness.server.requests(.claim).count == 1)

        await harness.client(backend: .prod).activate()
        #expect(await harness.server.requests(.claim).map(\.backend) == [.beta, .prod])
    }

    @Test("S7: nothing is claimed without a local grant")
    func s7NoGrant() async {
        _ = await harness.registeredClient()
        await harness.client().activate()
        #expect(await harness.server.requests(.claim).isEmpty)
    }

    // MARK: Rate limits

    @Test("retryAfter delays only the kind it was given for")
    func retryAfter() async {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await harness.server.script(
            .watchlist, .response(429, #"{"error":"rate_limited","retryAfter":3600}"#))
        harness.shows.withLock { $0 = [] }
        await client.watchlistDidChange()
        await client.activate()
        #expect(await harness.server.requests(.watchlist).count == 1)
        #expect(await harness.server.requests(.status).count == 1)
        harness.advance(days: 0.05)
        await client.networkDidRecover()
        #expect(await harness.server.requests(.watchlist).count == 2)
    }
}

/// The hooks into the app are pass-through and only report.
@MainActor
struct BackendChangeReportingTests {
    @Test("Watchlist changes are applied as usual and reported only when they succeed")
    func repositoryReports() async throws {
        let base = InMemoryWatchlistRepository()
        var reports = 0
        let repository = ChangeReportingWatchlistRepository(base: base) { reports += 1 }
        try await repository.add(.preview)
        let saved = try #require(try await repository.all().first)
        try await repository.updateAfterRefresh(saved)
        #expect(reports == 1)  // A refresh changes nothing the backend stores.
        try await repository.setPaused(true, showIDs: [saved.id])
        try await repository.remove(showID: saved.id)
        try await repository.restoreRemoved(saved, isPaused: false)
        #expect(reports == 4)
        #expect(try await base.all().map(\.id) == [saved.id])
    }

    @Test("Purchases and restores behave as usual and report after processing")
    func purchasesReport() async throws {
        let base = StubPurchaseStoreClient()
        var events: [String] = []
        let store = ChangeReportingPurchaseStoreClient(base: base) { events.append("report") }
        _ = try await store.purchase(
            productID: StoreProductID.plusAnnual.rawValue, confirmation: nil
        ) { _ in events.append("processed") }
        #expect(events == ["processed", "report"])
        _ = try await store.purchase(
            productID: StoreProductID.tipPilot.rawValue, confirmation: nil
        ) { _ in }
        #expect(events.count == 2)
        try await store.restorePurchases()
        #expect(events.count == 3)
    }
}
