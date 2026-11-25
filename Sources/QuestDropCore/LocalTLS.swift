import Foundation
import Network
import Security
import Darwin

/// A private, app-owned identity. It is never added to the login keychain or
/// trusted globally. The headset decides whether to trust this LAN certificate.
final class LocalTLS {
    let identity: sec_identity_t
    let certificateURL: URL

    init(hosts: [String], directory: URL? = nil) throws {
        // Resolve this public macOS 15 constant dynamically so the project still
        // builds with Xcode 15. Never fall back to importing into the keychain.
        guard #available(macOS 15, *),
              let library = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY),
              let symbol = dlsym(library, "kSecImportToMemoryOnly") else {
            throw Self.error("Для локального HTTPS требуется macOS 15 или новее.")
        }
        defer { dlclose(library) }
        let memoryOnly = symbol.assumingMemoryBound(to: CFString.self).pointee
        let manager = FileManager.default
        let folder = directory ?? manager.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("QuestDrop/LocalTLS", isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        let cert = folder.appendingPathComponent("certificate.pem")
        let key = folder.appendingPathComponent("private-key.pem")
        let p12 = folder.appendingPathComponent("identity.p12")
        let pass = folder.appendingPathComponent("password")
        let manifest = folder.appendingPathComponent("hosts.json")
        let names = Array(Set(hosts + ["127.0.0.1", "localhost"])).sorted()
        let previous = (try? Data(contentsOf: manifest)).flatMap { try? JSONDecoder().decode([String].self, from: $0) }
        let modified = (try? cert.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
        if previous != names || Date().timeIntervalSince(modified) > 330 * 86400 || !manager.fileExists(atPath: p12.path) || !manager.fileExists(atPath: pass.path) {
            let password = UUID().uuidString + UUID().uuidString
            try Data(password.utf8).write(to: pass, options: .atomic)
            try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: pass.path)
            let san = names.map { name in
                name == "localhost" ? "DNS:localhost" : "IP:\(name)"
            }.joined(separator: ",")
            let config = folder.appendingPathComponent("certificate.conf")
            let configText = """
            [req]
            distinguished_name = subject
            x509_extensions = server
            prompt = no
            [subject]
            CN = QuestDrop Local
            [server]
            subjectAltName = \(san)
            basicConstraints = critical,CA:FALSE
            keyUsage = critical,digitalSignature,keyEncipherment
            extendedKeyUsage = serverAuth
            """
            try Data(configText.utf8).write(to: config, options: .atomic)
            try Self.openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365",
                              "-config", config.path, "-keyout", key.path, "-out", cert.path])
            try Self.openssl(["pkcs12", "-export", "-inkey", key.path, "-in", cert.path,
                              "-out", p12.path, "-passout", "file:" + pass.path])
            for url in [key, cert, p12] { try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path) }
            try JSONEncoder().encode(names).write(to: manifest, options: .atomic)
        }
        let password = try String(contentsOf: pass, encoding: .utf8)
        let options = [kSecImportExportPassphrase as String: password, memoryOnly as String: true] as CFDictionary
        var items: CFArray?
        let result = SecPKCS12Import(try Data(contentsOf: p12) as CFData, options, &items)
        guard result == errSecSuccess,
              let first = (items as? [[String: Any]])?.first,
              let value = first[kSecImportItemIdentity as String],
              CFGetTypeID(value as CFTypeRef) == SecIdentityGetTypeID(),
              let identity = sec_identity_create(value as! SecIdentity) else {
            throw Self.error("Не удалось подготовить локальный HTTPS (\(result)).")
        }
        self.identity = identity
        certificateURL = cert
    }

    func parameters() -> NWParameters {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, identity)
        sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
        let parameters = NWParameters(tls: tls, tcp: NWProtocolTCP.Options())
        parameters.allowLocalEndpointReuse = true
        return parameters
    }

    private static func openssl(_ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run(); process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw error("Не удалось создать сертификат HTTPS.") }
    }
    private static func error(_ text: String) -> Error {
        NSError(domain: "QuestDrop.TLS", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }
}
