//
//  ChangeReportingWatchlistRepository.swift
//  NextSeason
//

import Foundation

/// Reports committed changes to what the backend stores: which shows are saved,
/// and whether each is paused. Installed only when the V2 backend is enabled.
///
/// Every call goes to `base` unchanged, and a failed write reports nothing.
@MainActor
final class ChangeReportingWatchlistRepository: WatchlistRepository {
    private let base: any WatchlistRepository
    private let didChange: @MainActor () -> Void

    init(base: any WatchlistRepository, didChange: @escaping @MainActor () -> Void) {
        self.base = base
        self.didChange = didChange
    }

    func all() async throws -> [TrackedShow] {
        try await base.all()
    }

    func trackedShow(showID: Int) async throws -> TrackedShow? {
        try await base.trackedShow(showID: showID)
    }

    func trackedShowIDs() async throws -> Set<Int> {
        try await base.trackedShowIDs()
    }

    func contains(showID: Int) async throws -> Bool {
        try await base.contains(showID: showID)
    }

    func activeShowIDs() async throws -> Set<Int> {
        try await base.activeShowIDs()
    }

    func add(_ show: Show) async throws {
        try await base.add(show)
        didChange()
    }

    func remove(showID: Int) async throws {
        try await base.remove(showID: showID)
        didChange()
    }

    func updateAfterRefresh(_ tracked: TrackedShow) async throws {
        try await base.updateAfterRefresh(tracked)
    }

    func setPaused(_ isPaused: Bool, showIDs: Set<Int>) async throws {
        try await base.setPaused(isPaused, showIDs: showIDs)
        didChange()
    }

    func restoreRemoved(_ tracked: TrackedShow, isPaused: Bool) async throws {
        try await base.restoreRemoved(tracked, isPaused: isPaused)
        didChange()
    }

    @discardableResult
    func restoreUndeliveredNotification(
        _ attempt: TrackedShow, previousLastNotifiedSignature: String?
    ) async throws -> Bool {
        try await base.restoreUndeliveredNotification(
            attempt, previousLastNotifiedSignature: previousLastNotifiedSignature)
    }
}
