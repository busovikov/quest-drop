import Foundation
import Security

enum PCQuestSetup {
    static let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("QuestDrop", isDirectory: true)
    static let config = support.appendingPathComponent("PCQuest", isDirectory: true)
    static let trusted = support.appendingPathComponent("TrustedTLS", isDirectory: true)
    static let portal = URL(string: "https://pc-quest.stream")!
    static let hostnamePattern = #"^mac-[a-hj-np-z2-9]{6}\.pc-quest\.stream$"#
    private static let renewalLabel = "local.questdrop.cert-renewal"
    private static let renewalPlist = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/LaunchAgents/\(renewalLabel).plist")

    struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    struct Invite: Decodable { let token: String }
    private struct Enrollment: Decodable { let code: String }
    private struct EnrollmentPayload: Encodable { let token: String; let certificateKey: String }

    static func isPCQuestHost(_ value: String) -> Bool {
        value.range(of: hostnamePattern, options: .regularExpression) != nil
    }

    static var pendingHostname: String? {
        guard let value = try? String(contentsOf: trusted.appendingPathComponent("hostname"), encoding: .utf8),
              isPCQuestHost(value) else { return nil }
        return value
    }

    static func installationKey() -> Data? { try? Data(contentsOf: config.appendingPathComponent("installation")) }
    static var canInvite: Bool { FileManager.default.fileExists(atPath: config.appendingPathComponent("enrollment-admin").path) }
    static var needsRenewal: Bool {
        pendingHostname != nil && !FileManager.default.fileExists(atPath: renewalPlist.path)
    }

    static func hex(_ bytes: Data) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

    static func invite() async throws -> String {
        guard let key = installationKey(), key.count == 32 else { throw Failure("Сначала подключите этот Mac.") }
        let result = try await post("invites", key: key)
        return try JSONDecoder().decode(Invite.self, from: result).token
    }

    static func connect(token: String, email: String, address: String) async throws {
        guard #available(macOS 15, *) else { throw Failure("Для доверенного HTTPS требуется macOS 15 или новее.") }
        guard email.contains("@"), !email.contains(where: \.isWhitespace) else {
            throw Failure("Укажите почту для Let’s Encrypt.")
        }
        let manager = FileManager.default
        guard let resources = Bundle.main.resourceURL,
              let executable = [resources.appendingPathComponent("lego").path, "/opt/homebrew/bin/lego", "/usr/local/bin/lego"]
                .first(where: manager.isExecutableFile(atPath:)) else {
            throw Failure("В этой сборке отсутствует клиент Let’s Encrypt.")
        }
        let bundledScript = resources.appendingPathComponent("pc-quest-certificate.sh")
        guard manager.fileExists(atPath: bundledScript.path) else { throw Failure("В этой сборке отсутствует настройка HTTPS.") }
        try manager.createDirectory(at: config, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try manager.createDirectory(at: trusted, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let key = try loadOrCreate("installation", in: config, size: 32)
        let certificateKey = try loadOrCreate("certificate-renewal.key", in: config, size: 32)
        if pendingHostname == nil {
            let payload = try JSONEncoder().encode(EnrollmentPayload(token: token, certificateKey: hex(certificateKey)))
            let result = try await post("enroll", key: key, body: payload)
            let code = try JSONDecoder().decode(Enrollment.self, from: result).code
            let hostname = "mac-\(code.lowercased()).pc-quest.stream"
            guard isPCQuestHost(hostname) else { throw Failure("Сервис вернул некорректный адрес Mac.") }
            try write(Data(hostname.utf8), to: trusted.appendingPathComponent("hostname"))
        }
        if !manager.fileExists(atPath: trusted.appendingPathComponent("password").path) {
            try write(Data(hex(try randomBytes(count: 32)).utf8), to: trusted.appendingPathComponent("password"))
        }
        try write(Data(email.utf8), to: config.appendingPathComponent("email"))
        _ = try await post("address", key: key, body: Data(address.utf8), contentType: "text/plain")
        try await Task.detached(priority: .utility) {
            try installCertificate(script: bundledScript, lego: URL(fileURLWithPath: executable))
        }.value
    }

    private static func installCertificate(script: URL, lego: URL) throws {
        let manager = FileManager.default
        let managedScript = config.appendingPathComponent("pc-quest-certificate.sh")
        let managedLego = config.appendingPathComponent("lego")
        try write(Data(contentsOf: script), to: managedScript)
        if !manager.isExecutableFile(atPath: managedLego.path) {
            let staging = config.appendingPathComponent(UUID().uuidString)
            defer { try? manager.removeItem(at: staging) }
            try manager.copyItem(at: lego.resolvingSymlinksInPath(), to: staging)
            try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: staging.path)
            try manager.moveItem(at: staging, to: managedLego)
        }
        if let license = Bundle.main.resourceURL?.appendingPathComponent("lego-LICENSE"), manager.fileExists(atPath: license.path) {
            try write(Data(contentsOf: license), to: config.appendingPathComponent("lego-LICENSE"))
        }
        let args = ["/bin/bash", managedScript.path, managedLego.path, support.path]
        try run(args + ["initial"], message: "Не удалось выпустить сертификат. Проверьте сеть и повторите настройку.")
        try installRenewal(arguments: args)
    }

    private static func installRenewal(arguments: [String]) throws {
        try FileManager.default.createDirectory(at: renewalPlist.deletingLastPathComponent(), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        if FileManager.default.fileExists(atPath: renewalPlist.path) { return }
        let log = config.appendingPathComponent("certificate-renewal.log")
        let job: [String: Any] = ["Label": renewalLabel, "ProgramArguments": arguments, "RunAtLoad": true,
                                  "StartInterval": 43_200, "StandardOutPath": log.path, "StandardErrorPath": log.path]
        let contents = try PropertyListSerialization.data(fromPropertyList: job, format: .xml, options: 0)
        try write(contents, to: renewalPlist)
        do {
            try run(["/bin/launchctl", "bootstrap", "gui/\(getuid())", renewalPlist.path],
                    message: "Сертификат выпущен. Не удалось включить его автопродление.")
        } catch {
            try? FileManager.default.removeItem(at: renewalPlist)
            throw error
        }
    }

    private static func post(_ path: String, key: Data, body: Data? = nil, contentType: String = "application/json") async throws -> Data {
        var request = URLRequest(url: portal.appendingPathComponent("api/v1/\(path)"), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("Bearer \(hex(key))", forHTTPHeaderField: "Authorization")
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (data, response) = try await URLSession.shared.data(for: request, delegate: PCQuestRejectRedirects())
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw Failure("Сервис PC Quest недоступен.") }
        switch status {
        case 200..<300: return data
        case 401, 403: throw Failure("Приглашение недействительно или срок его действия истёк.")
        default: throw Failure("Не удалось настроить подключение через PC Quest.")
        }
    }

    private static func loadOrCreate(_ name: String, in folder: URL, size: Int) throws -> Data {
        let url = folder.appendingPathComponent(name)
        if let current = try? Data(contentsOf: url) {
            guard current.count == size else { throw Failure("Не удалось прочитать ключ этого Mac.") }
            return current
        }
        let value = try randomBytes(count: size)
        do { try value.write(to: url, options: .withoutOverwriting) }
        catch {
            let saved = try Data(contentsOf: url)
            guard saved.count == size else { throw error }
            return saved
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        return value
    }

    private static func randomBytes(count: Int) throws -> Data {
        var bytes = Data(count: count)
        let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
        guard status == errSecSuccess else { throw Failure("Не удалось создать ключ этого Mac.") }
        return bytes
    }

    private static func write(_ value: Data, to url: URL) throws {
        try value.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    private static func run(_ args: [String], message: String) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: args[0])
        process.arguments = Array(args.dropFirst())
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw Failure(message) }
    }
}
