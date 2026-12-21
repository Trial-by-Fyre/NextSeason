//
//  BackendReviewFixTests.swift
//  NextSeasonTests
//

import Foundation
import Synchronization
import Testing

@testable import NextSeason

/// The country sent with the Watchlist, and evidence retried after `subject_busy`.
@Suite(.timeLimit(.minutes(1)))
struct BackendReviewFixTests {
    private let harness = BackendHarness()

    /// Each snapshot's country; `nil` stands for an explicit JSON null.
    private func sentCountries() async -> [String?] {
        await harness.server.requests(.watchlist).map {
            #expect($0.json.keys.contains("country"), "country must never be left out")
            return $0.json["country"] as? String
        }
    }

    private func addShow(_ id: Int) {
        harness.shows.withLock {
            $0?.append(
                BackendWatchlistShow(id: id, isPaused: false, dateAdded: BackendHarness.start))
        }
    }

    // MARK: Country

    @Test(
        "Only two uppercase letters are a country code",
        arguments: [
            ("US", "US"), ("GB", "GB"), ("419", nil), ("001", nil), ("150", nil), ("us", nil),
            ("USA", nil), ("U", nil), ("", nil), ("ÉU", nil), (nil, nil),
        ] as [(String?, String?)])
    func countryCode(region: String?, expected: String?) {
        #expect(BackendInputs.countryCode(region) == expected)
    }

    @Test("A region that is not a country sends an explicit null, and the Watchlist syncs")
    func numericRegion() async throws {
        harness.deviceCountry.withLock { $0 = "419" }
        let client = await harness.registeredClient()
        addShow(2)
        await client.watchlistDidChange()
        let body = try #require(await harness.server.requests(.watchlist).last?.body)
        #expect(String(decoding: body, as: UTF8.self).contains(#""country":null"#))
        #expect(harness.stateStore.load()?.watchlist.country == nil)
        #expect(
            harness.stateStore.load()?.watchlist.acknowledgedRevision
                == harness.stateStore.load()?.watchlist.revision)
    }

    @Test("A stored country that is not a code is never sent")
    func storedInvalidCountry() async {
        let client = await harness.registeredClient()
        await client.setCountry("419")  // Ignored.
        #expect(await harness.server.requests.isEmpty)
        var state = harness.stateStore.load() ?? BackendState()
        state.watchlist.country = "001"
        harness.stateStore.save(state)
        let relaunched = harness.client()
        addShow(2)
        await relaunched.watchlistDidChange()
        #expect(await sentCountries() == ["US"])
    }

    @Test("A 400 with a country is resent without it, and the Watchlist keeps syncing")
    func refusedCountry() async {
        let client = await harness.registeredClient()
        await harness.server.script(.watchlist, .response(400, #"{"error":"invalid_request"}"#))
        addShow(2)
        await client.watchlistDidChange()
        #expect(await sentCountries() == ["US", nil])
        let state = harness.stateStore.load()
        #expect(state?.watchlist.acknowledgedRevision == state?.watchlist.revision)
        #expect(state?.watchlist.refusedCountry == "US")

        // Later changes, also after relaunch, go without the refused country.
        addShow(3)
        await client.watchlistDidChange()
        addShow(4)
        await harness.client().watchlistDidChange()
        #expect(await sentCountries() == ["US", nil, nil, nil])

        // A different region, or a country the user picks, is tried again.
        harness.deviceCountry.withLock { $0 = "CA" }
        await harness.client().watchlistDidChange()
        await client.setCountry("US")
        #expect(await sentCountries() == ["US", nil, nil, nil, "CA", "US"])
    }

    @Test("Content refused with and without a country is not resent until it changes")
    func refusedContent() async {
        let client = await harness.registeredClient()
        await harness.server.script(
            .watchlist, .response(400, "{}"), .response(400, "{}"))
        addShow(2)
        await client.watchlistDidChange()
        await client.watchlistDidChange()
        await client.networkDidRecover()
        #expect(await sentCountries() == ["US", nil])
        #expect(harness.stateStore.load()?.watchlist.refusedCountry == nil)

        addShow(3)
        await client.watchlistDidChange()
        #expect(await sentCountries() == ["US", nil, "US"])
    }

    // MARK: subject_busy

    @Test("Evidence refused with subject_busy is sent again after retryAfter")
    func subjectBusy() async {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await harness.server.script(
            .evidence, .response(409, #"{"error":"subject_busy","retryAfter":30}"#))
        await client.entitlementsDidChange()
        await client.networkDidRecover()  // Too soon.
        #expect(await harness.server.requests(.evidence).count == 1)

        harness.advance(minutes: 1)
        await client.networkDidRecover()
        #expect(await harness.server.requests(.evidence).count == 2)
        let state = harness.stateStore.load()?.evidence
        #expect(state?.acknowledgedRevision == state?.revision)

        await client.networkDidRecover()  // Delivered: nothing more.
        #expect(await harness.server.requests(.evidence).count == 2)
    }

    @Test("subject_busy without retryAfter is retried on the next trigger, also after relaunch")
    func subjectBusyNoDelay() async {
        let client = await harness.registeredClient()
        await harness.setStatus()
        await harness.server.script(.evidence, .response(409, #"{"error":"subject_busy"}"#))
        await client.entitlementsDidChange()
        await harness.client().activate()
        #expect(await harness.server.requests(.evidence).count == 2)
    }
}
