import Foundation

/// Minimal client for the isolated App Attest POC Worker.
struct WorkerClient: Sendable {
    struct Challenge: Decodable, Sendable {
        let challengeId: String
        let challenge: String
    }

    struct Registration: Decodable, Sendable {
        let installationId: String
        let credential: String
        let environment: String
    }

    struct Installation: Decodable, Sendable {
        let installationId: String
        let environment: String
        let assertionCount: Int
    }

    struct AssertionResult: Decodable, Sendable {
        let accepted: Bool
        let assertionCount: Int
    }

    struct ServerError: LocalizedError {
        let status: Int
        let code: String
        var errorDescription: String? { "Server returned \(status) \(code)" }
    }

    let baseURL: URL

    func challenge(purpose: String, credential: String? = nil) async throws -> Challenge {
        try await send("POST", "v1/challenges", body: ["purpose": purpose], credential: credential)
    }

    func register(challengeID: String, keyID: String, attestation: Data) async throws
        -> Registration
    {
        try await send(
            "POST", "v1/installations",
            body: [
                "challengeId": challengeID,
                "keyId": keyID,
                "attestation": attestation.base64EncodedString(),
            ])
    }

    func currentInstallation(credential: String) async throws -> Installation {
        try await send("GET", "v1/installations/current", credential: credential)
    }

    func assertionCheck(clientData: String, assertion: Data, credential: String) async throws
        -> AssertionResult
    {
        try await send(
            "POST", "v1/installations/current/assertion-check",
            body: ["clientData": clientData, "assertion": assertion.base64EncodedString()],
            credential: credential)
    }

    private func send<Response: Decodable>(
        _ method: String, _ path: String, body: [String: String]? = nil, credential: String? = nil
    ) async throws -> Response {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = method
        request.timeoutInterval = 15
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        if let credential {
            request.setValue("Bearer \(credential)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let code = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw ServerError(status: status, code: code ?? "unknown")
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
