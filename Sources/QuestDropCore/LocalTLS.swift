import Foundation

/// Discovers the existing PKCS#12 identity or creates a self-signed one.
final class LocalTLS {
    struct FileVersion: Equatable {
        let inode: UInt64
        let modified: Date

        init?(directory: URL) {
            let path = directory.appendingPathComponent("identity.p12").path
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
                  let number = attributes[.systemFileNumber] as? NSNumber,
                  let modified = attributes[.modificationDate] as? Date else { return nil }
            inode = number.uint64Value
            self.modified = modified
        }
    }

    let directory: URL
    let hostname: String?

    init(hosts: [String], directory: URL? = nil, trustedDirectory: URL? = nil) throws {
        if let trustedDirectory {
            let name = try String(contentsOf: trustedDirectory.appendingPathComponent("hostname"), encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let labels = name.split(separator: ".", omittingEmptySubsequences: false)
            guard name.utf8.count <= 253, labels.count >= 2,
                  labels.allSatisfy({ $0.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) != nil }),
                  labels.last?.rangeOfCharacter(from: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz")) != nil else {
                throw Self.error("Укажите полное доменное имя для HTTPS.")
            }
            hostname = name
            self.directory = trustedDirectory
            return
        }
        hostname = nil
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
        self.directory = folder
    }

    private static func openssl(_ arguments: [String]) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        try process.run(); process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw error("Не удалось создать сертификат HTTPS.") }
    }
    private static func error(_ text: String) -> Error {
        NSError(domain: "QuestDrop.TLS", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }
}
