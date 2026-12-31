//
//  InstallationCredential.swift
//  NextSeason
//

import CryptoKit
import Foundation

/// 32 random bytes known only to this device. The server stores just `verifier`.
nonisolated struct InstallationSecret: Codable, Equatable, Sendable {
    let bytes: Data

    static func random() -> InstallationSecret {
        InstallationSecret(bytes: SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
    }

    /// Lowercase hex SHA-256 of "nsc-v1:" followed by the raw secret bytes.
    var verifier: String {
        Data(SHA256.hash(data: Data("nsc-v1:".utf8) + bytes)).lowercaseHex
    }
}

/// Bearer credential: `nsc_<installationId>.<base64url secret>`.
nonisolated struct InstallationCredential: Equatable, Sendable {
    let installationID: String
    let secret: InstallationSecret

    /// Fails for an ID that could not be embedded safely in a header.
    init?(installationID: String, secret: InstallationSecret) {
        guard !installationID.isEmpty,
            installationID.utf8.allSatisfy({ byte in
                (0x30...0x39).contains(byte) || (0x41...0x5A).contains(byte)
                    || (0x61...0x7A).contains(byte) || byte == 0x2D || byte == 0x5F
            })
        else { return nil }
        self.installationID = installationID
        self.secret = secret
    }

    init?(token: String) {
        guard token.hasPrefix("nsc_") else { return nil }
        let parts = token.dropFirst(4).split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, let bytes = Data(base64URL: String(parts[1])), bytes.count == 32
        else { return nil }
        self.init(installationID: String(parts[0]), secret: InstallationSecret(bytes: bytes))
    }

    var token: String { "nsc_\(installationID).\(secret.bytes.base64URL)" }
}

nonisolated extension Data {
    /// Unpadded base64url.
    var base64URL: String {
        base64EncodedString()
            .replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }

    init?(base64URL text: String) {
        let base64 = text.replacing("-", with: "+").replacing("_", with: "/")
        self.init(
            base64Encoded: base64 + String(repeating: "=", count: (4 - base64.count % 4) % 4))
    }

    var lowercaseHex: String {
        let digits = Array("0123456789abcdef")
        return String(flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] })
    }
}
