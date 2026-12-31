//
//  BackendTransport.swift
//  NextSeason
//

import Foundation

/// One kind of backend work. At most one request of each kind is in flight.
nonisolated enum BackendRequestKind: String, Codable, Sendable {
    case challenge
    case enrollment
    case rotation
    case status
    case evidence
    case claim
    case watchlist
    case apnsToken
    case deletion
}

nonisolated struct BackendRequest: Equatable, Sendable {
    var backend: BackendName
    var kind: BackendRequestKind
    var method: String
    var path: String
    var body: Data?
    /// Bearer token. Never log a request.
    var credential: String?
    /// `x-attest-attempt`: keeps a provisional installation alive while App Attest
    /// keeps failing.
    var attestFailure: AttestFailureReason?
}

nonisolated struct BackendResponse: Sendable {
    var status: Int
    var body = Data()
    /// `Retry-After` header in seconds, if any.
    var retryAfter: TimeInterval?
}

/// Throws only when no HTTP response arrived; every status code is a response.
nonisolated protocol BackendTransport: Sendable {
    func send(_ request: BackendRequest) async throws -> BackendResponse
}

/// Where each backend lives. Info.plist keys: `V2BackendURLdev`, `V2BackendURLbeta`,
/// `V2BackendURLprod`. A missing URL leaves that backend unreachable.
nonisolated struct BackendEndpoints: Sendable {
    private let urls: [BackendName: URL]

    init(urls: [BackendName: URL]) {
        self.urls = urls.filter { Self.isAllowed($0.value) }
    }

    init(infoDictionary: [String: Any]) {
        var urls: [BackendName: URL] = [:]
        for name in [BackendName.dev, .beta, .prod] {
            if let text = infoDictionary["V2BackendURL\(name.rawValue)"] as? String {
                urls[name] = URL(string: text)
            }
        }
        self.init(urls: urls)
    }

    subscript(name: BackendName) -> URL? { urls[name] }

    /// The credential is a bearer secret, so TLS is required.
    private static func isAllowed(_ url: URL) -> Bool {
        if url.scheme == "https", url.host() != nil { return true }
        #if DEBUG
            return url.scheme == "http" && ["localhost", "127.0.0.1"].contains(url.host())
        #else
            return false
        #endif
    }
}

nonisolated struct URLSessionBackendTransport: BackendTransport {
    private let endpoints: BackendEndpoints
    private let session: URLSession
    private let userAgent: String

    init(endpoints: BackendEndpoints, appVersion: String) {
        self.endpoints = endpoints
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.timeoutIntervalForRequest = 30
        session = URLSession(configuration: configuration)
        userAgent = "NextSeason/\(appVersion)"
    }

    func send(_ request: BackendRequest) async throws -> BackendResponse {
        guard let base = endpoints[request.backend] else { throw URLError(.badURL) }
        var urlRequest = URLRequest(url: base.appending(path: request.path))
        urlRequest.httpMethod = request.method
        urlRequest.httpBody = request.body
        urlRequest.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if request.body != nil {
            urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let credential = request.credential {
            urlRequest.setValue("Bearer \(credential)", forHTTPHeaderField: "Authorization")
        }
        if let failure = request.attestFailure {
            urlRequest.setValue(failure.rawValue, forHTTPHeaderField: "x-attest-attempt")
        }
        let (data, response) = try await session.data(
            for: urlRequest, delegate: RedirectRefuser())
        guard let response = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        return BackendResponse(
            status: response.statusCode, body: data,
            retryAfter: response.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init))
    }
}

/// The API never redirects. Refusing keeps the credential on the configured host.
///
/// Uses the completion-handler form because Swift 6.4.2 crashes compiling the async
/// one under approachable concurrency.
private nonisolated final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
