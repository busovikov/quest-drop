import Foundation
import Darwin

public enum Projection: String, CaseIterable, Codable {
    case flat, vr180, vr360
    public var title: String {
        switch self { case .flat: return "Плоское"; case .vr180: return "VR 180°"; case .vr360: return "VR 360°" }
    }
}
public enum Stereo: String, CaseIterable, Codable {
    case mono, sbs, tb
    public var title: String {
        switch self { case .mono: return "Моно"; case .sbs: return "3D · слева/справа"; case .tb: return "3D · сверху/снизу" }
    }
}
public struct Receiver: Identifiable {
    public let id: String
    public let name: String
    public let online: Bool
    public let status: String
    public let position: Double
    public let duration: Double
    public let hasMedia: Bool
}
public struct ServerSnapshot {
    public var ready = false
    public var error: String?
    public var addresses: [String] = []
    public var pairingCode = ""
    public var secureReady = false
    public var secureError: String?
    public var receivers: [Receiver] = []
    public init() {}
}

private struct SavedDevice: Codable {
    let id: String
    let token: String
    var name: String
    var trustedHostname: String? = nil
}
private struct Device {
    var saved: SavedDevice
    var lastSeen = Date.distantPast
    var status = "Ожидание"
    var position: Double = 0
    var duration: Double = 0
    var mediaID: String?
    var externalSubtitle: SubtitleTrack?
    var projection = Projection.flat
    var stereo = Stereo.mono
    var revision = 0
    var commandID = 0
    var command = "none"
    var seekTo: Double = 0
    var baseCommandID = 0
    var transportID = 0
    var desiredPaused = false
    var pendingSeekID: Int?
    var seekAppliedID = -1
    var diagnostics: [String: Any]?
    var diagnosticsAt: Date?
    var receivedCommandID = -1
    var userAgent = ""
    var lastMockDiagnostics: [String: Any]?
    var lastMockAt: Date?
}

private final class MediaJob {
    let mediaID: String
    let process = MediaProcess()
    weak var client: HTTPConnection?

    init(mediaID: String, client: HTTPConnection) {
        self.mediaID = mediaID; self.client = client
    }
}

public final class StreamServer {
    public var onSnapshot: ((ServerSnapshot) -> Void)?
    private let queue = DispatchQueue(label: "QuestDrop.server", qos: .userInitiated)
    private var listener: SocketListener?
    private var tlsRelay: TLSRelay?
    private var pendingTLSIdentity: LocalTLS?
    private var observedTLSVersion: LocalTLS.FileVersion?
    private var connectionQR: (address: String, png: Data)?
    private var tls: LocalTLS?
    private var secureReady = false
    private var secureError: String?
    private var ticker: DispatchSourceTimer?
    private var connections: [UUID: HTTPConnection] = [:]
    private var devices: [String: Device] = [:]
    private var media: [String: MediaFile] = [:]
    private var selected: MediaFile?
    private enum MediaWork { case video, subtitle }
    private struct WorkKey: Hashable {
        let device: String
        let kind: MediaWork
    }
    private var mediaJobs: [WorkKey: MediaJob] = [:]
    private let videoWorkers = OperationQueue()
    private let subtitleWorkers = OperationQueue()
    private var ready = false
    private var stopping = false
    private var error: String?
    private var addresses: [String] = []
    private static let loopbackPeers: Set<String> = ["127.0.0.1", "::1", "::ffff:127.0.0.1"]
    private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1"]
    private var allowedHosts = StreamServer.loopbackHosts
    private var lanSubnets: [LANSubnet] = []
    private var attempts: [String: [Date]] = [:]
    private let defaults: UserDefaults?
    private let port: UInt16
    private let tlsPort: UInt16?
    private let tlsDirectory: URL?
    private let trustedTLSDirectory: URL?
    private let autoSendOnPair: Bool
    private let web: WebAssets
    public let pairingCode: String
    private let sessionID = UUID().uuidString

    public init(port: UInt16 = 43210, persistDevices: Bool = true, autoSendOnPair: Bool = false,
                tlsPort: UInt16? = 43212, tlsDirectory: URL? = nil, webRoot: URL? = nil, trustedTLSDirectory: URL? = nil,
                liveWebAssets: Bool = true) {
        self.port = port
        self.tlsPort = tlsPort
        self.tlsDirectory = tlsDirectory
        self.trustedTLSDirectory = trustedTLSDirectory
        self.autoSendOnPair = autoSendOnPair
        videoWorkers.maxConcurrentOperationCount = 2
        videoWorkers.qualityOfService = .userInitiated
        subtitleWorkers.maxConcurrentOperationCount = 1
        subtitleWorkers.qualityOfService = .utility
        web = WebAssets(root: webRoot, live: liveWebAssets)
        defaults = persistDevices ? .standard : nil
        pairingCode = String(format: "%06d", Int.random(in: 0...999999))
        if let data = defaults?.data(forKey: "pairedDevices"),
           let saved = try? JSONDecoder().decode([SavedDevice].self, from: data) {
            for entry in saved { devices[entry.id] = Device(saved: entry) }
        }
    }

    public func start() {
        queue.async { [self] in stopping = false; startListener(attempt: 0) }
    }

    private func startListener(attempt: Int) {
        guard !stopping, listener == nil else { return }
        do {
            listener = try SocketListener(port: port, queue: queue) { [weak self] connection in
                guard let self else { connection.cancel(); return }
                self.acceptClient(connection)
            }
            ready = true; error = nil
            refreshAddresses()
            publish()
            startTLS()
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now(), repeating: 2)
            timer.setEventHandler { [weak self] in
                self?.refreshAddresses()
                self?.reloadTrustedTLSIfChanged()
                self?.publish()
            }
            ticker = timer; timer.resume()
        } catch {
            self.error = error.localizedDescription; publish()
            let failure = error as NSError
            if failure.domain == NSPOSIXErrorDomain, failure.code == Int(EADDRINUSE), attempt < 5 {
                queue.asyncAfter(deadline: .now() + 1) { [weak self] in self?.startListener(attempt: attempt + 1) }
            }
        }
    }

    private func acceptClient(_ connection: SocketTransport) {
        guard !stopping, connections.count < 96 else { connection.cancel(); return }
        let id = UUID()
        let http = HTTPConnection(connection, queue: queue) { [weak self] request, client in
            self?.route(request, client: client)
        }
        http.onClose = { [weak self] in self?.connections.removeValue(forKey: id) }
        connections[id] = http
        http.start()
    }

    public func stop() {
        queue.async { [self] in
            stopping = true
            listener?.cancel(); listener = nil
            tlsRelay?.stop(); tlsRelay = nil; secureReady = false
            pendingTLSIdentity = nil
            ticker?.cancel(); ticker = nil
            for client in Array(connections.values) { client.close() }
            ready = false; publish()
        }
    }

    private func startTLS() {
        guard tlsPort != nil else { return }
        observedTLSVersion = trustedTLSDirectory.flatMap(LocalTLS.FileVersion.init(directory:))
        do {
            let identity = try LocalTLS(hosts: Array(allowedHosts), directory: tlsDirectory,
                                        trustedDirectory: observedTLSVersion == nil ? nil : trustedTLSDirectory)
            try loadTLS(identity)
        } catch { secureError = error.localizedDescription; publish() }
    }

    private func reloadTrustedTLSIfChanged() {
        guard let directory = trustedTLSDirectory, tlsPort != nil, pendingTLSIdentity == nil,
              let version = LocalTLS.FileVersion(directory: directory), version != observedTLSVersion else { return }
        observedTLSVersion = version
        do {
            let replacement = try LocalTLS(hosts: Array(allowedHosts), trustedDirectory: directory)
            guard tls?.hostname == nil || tls?.hostname == replacement.hostname else {
                secureError = "Перезапустите приложение, чтобы изменить имя HTTPS."
                return
            }
            try loadTLS(replacement)
        } catch {
            secureError = "Не удалось загрузить обновлённый сертификат HTTPS."
        }
    }

    private func loadTLS(_ identity: LocalTLS) throws {
        guard let tlsPort else { return }
        if tlsRelay == nil {
            tlsRelay = try TLSRelay(port: tlsPort, queue: queue, accept: { [weak self] connection in
                guard let self else { connection.cancel(); return }
                self.acceptClient(connection)
            }, onEvent: { [weak self] event in
                self?.handleTLSEvent(event)
            })
        }
        try tlsRelay?.load(identity)
        pendingTLSIdentity = identity
    }

    private func handleTLSEvent(_ event: TLSRelay.Event) {
        guard !stopping, tlsRelay != nil else { return }
        switch event {
        case .ready:
            guard let identity = pendingTLSIdentity else { return }
            tls = identity
            secureReady = true; secureError = nil
        case .invalidIdentity:
            secureError = "Не удалось загрузить сертификат HTTPS."
        case .cannotListen:
            secureError = "Не удалось открыть порт HTTPS."
        case .stopped:
            tlsRelay?.stop(); tlsRelay = nil
            secureReady = false
            secureError = "Компонент HTTPS остановился."
        }
        pendingTLSIdentity = nil
        publish()
    }

    public func select(_ file: MediaFile) {
        queue.async { [self] in
            // Selecting an unchanged file again must retain its playback identity.
            var file = file
            if let previous = media.values.first(where: { $0.hasSameSource(as: file) }) { file.id = previous.id }
            selected = file
            media[file.id] = file
            pruneMedia(); publish()
        }
    }

    public func send(to deviceID: String, projection: Projection, stereo: Stereo) {
        queue.async { [self] in
            guard let selected, var device = devices[deviceID] else { return }
            device.externalSubtitle = selected.externalSubtitle
            if device.mediaID == selected.id {
                device.projection = projection; device.stereo = stereo
                devices[deviceID] = device; publish(); return
            }
            device.mediaID = selected.id; device.projection = projection; device.stereo = stereo
            device.revision += 1; device.command = "none"
            device.baseCommandID = device.commandID; device.transportID = device.commandID
            device.receivedCommandID = -1; device.pendingSeekID = nil; device.seekAppliedID = -1
            device.desiredPaused = false; device.seekTo = 0
            device.diagnostics = nil; device.diagnosticsAt = nil
            device.lastMockDiagnostics = nil; device.lastMockAt = nil
            device.position = 0; device.duration = 0; device.status = "Отправлено · ждём плеер"
            devices[deviceID] = device; pruneMedia(); publish()
        }
    }

    public func control(_ command: String, deviceID: String, seekTo: Double = 0, relative: Bool = false) {
        queue.async { [self] in
            guard ["play", "pause", "seek", "stop"].contains(command),
                  var device = devices[deviceID], device.mediaID != nil else { return }
            guard seekTo.isFinite else { return }
            device.commandID += 1; device.command = command
            if command == "seek" {
                let base = device.pendingSeekID == nil ? device.position : device.seekTo
                device.seekTo = max(0, relative ? base + seekTo : seekTo)
                if device.duration > 0 { device.seekTo = min(device.seekTo, device.duration) }
                device.pendingSeekID = device.commandID
            }
            if command == "play" || command == "pause" {
                device.desiredPaused = command == "pause"; device.transportID = device.commandID
            }
            if command == "stop" {
                device.mediaID = nil; device.revision += 1
                device.externalSubtitle = nil
                device.pendingSeekID = nil; device.baseCommandID = device.commandID
                device.position = 0; device.duration = 0; device.status = "Готов"
                device.diagnostics = nil; device.diagnosticsAt = nil
            }
            devices[deviceID] = device; pruneMedia(); publish()
        }
    }

    // Restore an interrupted local app upgrade without resending the movie at 0.
    public func resume(to deviceID: String, projection: Projection, stereo: Stereo, position: Double, paused: Bool) {
        queue.async { [self] in
            guard let selected, var device = devices[deviceID] else { return }
            device.mediaID = selected.id; device.projection = projection; device.stereo = stereo
            device.externalSubtitle = selected.externalSubtitle
            device.revision += 1; device.commandID += 1; device.command = paused ? "pause" : "play"
            device.baseCommandID = device.commandID; device.transportID = device.commandID
            device.desiredPaused = paused; device.pendingSeekID = device.commandID
            device.position = max(0, position.isFinite ? position : 0); device.seekTo = device.position
            device.status = "Восстанавливаем просмотр"; devices[deviceID] = device; pruneMedia(); publish()
        }
    }

    public func forget(_ deviceID: String) {
        queue.async { [self] in devices.removeValue(forKey: deviceID); saveDevices(); pruneMedia(); publish() }
    }

    private func saveDevices() {
        if let encoded = try? JSONEncoder().encode(devices.values.map(\.saved)) {
            defaults?.set(encoded, forKey: "pairedDevices")
        }
    }

    private func pruneMedia() {
        let used = Set(devices.values.compactMap(\.mediaID) + [selected?.id].compactMap { $0 })
        media = media.filter { used.contains($0.key) }
        let abandoned = mediaJobs.filter { devices[$0.key.device]?.mediaID != $0.value.mediaID }
        for job in abandoned.values { job.client?.close() }
    }

    private var availableDevices: [Device] {
        devices.values.filter { $0.saved.trustedHostname == tls?.hostname }
    }

    private func publish() {
        var snapshot = ServerSnapshot()
        snapshot.ready = ready; snapshot.error = error; snapshot.addresses = addresses
        if let url = trustedURL { snapshot.addresses.append(url) }
        snapshot.secureReady = secureReady; snapshot.secureError = secureError
        snapshot.pairingCode = pairingCode
        snapshot.receivers = availableDevices.map {
            Receiver(id: $0.saved.id, name: $0.saved.name, online: Date().timeIntervalSince($0.lastSeen) < 8,
                     status: $0.status, position: $0.position, duration: $0.duration, hasMedia: $0.mediaID != nil)
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        DispatchQueue.main.async { [weak self] in self?.onSnapshot?(snapshot) }
    }

    private func refreshAddresses() {
        addresses = []
        lanSubnets = []
        allowedHosts = Self.loopbackHosts
        var pointer: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&pointer) == 0 else { return }
        defer { freeifaddrs(pointer) }
        var ips: [(name: String, address: String)] = []
        var cursor = pointer
        while let item = cursor {
            let entry = item.pointee; cursor = entry.ifa_next
            guard let addr = entry.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET),
                  let mask = entry.ifa_netmask, mask.pointee.sa_family == UInt8(AF_INET),
                  (entry.ifa_flags & UInt32(IFF_UP)) != 0, (entry.ifa_flags & UInt32(IFF_LOOPBACK)) == 0 else { continue }
            let name = String(cString: entry.ifa_name)
            guard name.hasPrefix("en") || name.hasPrefix("bridge") else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let ip = String(cString: host)
            let netmask = mask.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            guard let subnet = LANSubnet(address: ip, netmask: netmask) else { continue }
            lanSubnets.append(subnet)
            ips.append((name, ip))
        }
        for (_, ip) in ips.sorted(by: { $0.name < $1.name }) where allowedHosts.insert(ip).inserted {
            addresses.append("http://\(ip):\(port)")
        }
    }

    private var trustedURL: String? {
        guard secureReady, let name = tls?.hostname, let tlsPort else { return nil }
        return "https://\(name):\(tlsPort)/"
    }

    private func route(_ request: Request, client: HTTPConnection) {
        let isLoopback = Self.loopbackPeers.contains(client.peerHost)
        guard isLoopback || lanSubnets.contains(where: { $0.contains(client.peerHost) }) else {
            client.respond(403); return
        }
        let scheme = client.secure ? "https" : "http"
        let expectedPort = client.secure ? tlsPort : port
        guard let hostHeader = request.headers["host"],
              let authority = URLComponents(string: scheme + "://" + hostHeader),
              let host = authority.host?.lowercased(), (allowedHosts.contains(host) || (client.secure && host == tls?.hostname)),
              authority.port == expectedPort.map(Int.init), authority.user == nil, authority.password == nil,
              authority.path.isEmpty else { client.respond(403); return }
        if let origin = request.headers["origin"], origin != "\(scheme)://\(hostHeader)" {
            client.respond(403); return
        }
        if request.headers["sec-fetch-site"] == "cross-site" {
            // Allow top-level navigation to the named receiver or the plain HTTP
            // address that displays its link. Other requests stay same-site.
            guard let hostname = tls?.hostname, !client.secure || host == hostname,
                  request.path == "/", request.method == "GET",
                  request.headers["sec-fetch-mode"] == "navigate",
                  request.headers["sec-fetch-dest"] == "document" else { client.respond(403); return }
        }
        guard ["GET", "HEAD", "POST"].contains(request.method) else { client.respond(405); return }

        // Read-only on the Mac itself. A LAN client cannot gain access by
        // sending a forged localhost Host header: check the TCP peer too.
        if request.path == "/api/diagnostics" {
            guard request.method == "GET" else { client.respond(405); return }
            guard isLoopback else {
                client.respond(403); return
            }
            let reports: [[String: Any]] = availableDevices.map { d in
                ["id": d.saved.id, "device": d.saved.name, "online": Date().timeIntervalSince(d.lastSeen) < 8,
                 "ageSeconds": d.diagnosticsAt.map { Date().timeIntervalSince($0) } as Any? ?? NSNull(),
                 "status": d.status, "position": d.position, "duration": d.duration, "revision": d.revision,
                 "mediaID": d.mediaID as Any? ?? NSNull(),
                 "userAgent": d.userAgent,
                 "command": ["sentID": d.commandID, "receivedID": d.receivedCommandID, "action": d.command,
                             "seekAppliedID": d.seekAppliedID, "pendingSeekID": d.pendingSeekID as Any? ?? NSNull()],
                 "measurements": d.diagnostics as Any? ?? NSNull(),
                 "lastMock": d.lastMockDiagnostics.map { ["ageSeconds": d.lastMockAt.map { Date().timeIntervalSince($0) } ?? 0,
                                                         "measurements": $0] } as Any? ?? NSNull()]
            }
            client.json(["receivers": reports]); return
        }

        if request.path == "/api/web-version" {
            guard request.method == "GET" else { client.respond(405); return }
            client.json(["version": web.refresh().version]); return
        }
        if let hostname = tls?.hostname, let tlsPort, !client.secure || host != hostname {
            let address = "https://\(hostname):\(tlsPort)/"
            if request.path == "/", request.method == "GET" || request.method == "HEAD" {
                let page = """
                <!doctype html><html lang="ru"><meta charset="utf-8">
                <meta name="viewport" content="width=device-width,initial-scale=1">
                <title>QuestDrop · Подключение</title>
                <h1>Подключение QuestDrop</h1>
                <p><a href="\(address)">Открыть плеер по HTTPS</a></p></html>
                """
                client.respond(200, data: Data(page.utf8), type: "text/html; charset=utf-8", head: request.method == "HEAD")
            } else {
                client.json(["error": "Откройте QuestDrop по HTTPS."], status: 410)
            }
            return
        }
        if request.path == "/api/connection-qr.png" {
            guard request.method == "GET" || request.method == "HEAD" else { client.respond(405); return }
            guard client.secure, host == tls?.hostname, let trustedURL,
                  let address = ConnectionQRCode.publicAddress(for: trustedURL) else { client.respond(404); return }
            if connectionQR?.address != address, let png = ConnectionQRCode.png(for: address) {
                connectionQR = (address, png)
            }
            guard let qr = connectionQR, qr.address == address else { client.respond(404); return }
            client.respond(200, data: qr.png, type: "image/png", head: request.method == "HEAD"); return
        }
        let assets = ["/": ("index.html", "text/html; charset=utf-8"),
                      "/app.js": ("app.js", "text/javascript; charset=utf-8"),
                      "/hot.js": ("hot.js", "text/javascript; charset=utf-8"),
                      "/vr.js": ("vr.js", "text/javascript; charset=utf-8"),
                      "/style.css": ("style.css", "text/css; charset=utf-8")]
        if let asset = assets[request.path] {
            guard request.method == "GET" || request.method == "HEAD" else { client.respond(405); return }
            guard let (data, version) = web.data(named: asset.0, version: request.webVersion) else {
                client.respond(409); return
            }
            client.respond(200, data: data, type: asset.1, extra: ["X-QuestDrop-Web-Version": version],
                           head: request.method == "HEAD"); return
        }
        if request.path == "/api/pair" {
            guard request.method == "POST" else { client.respond(405); return }
            guard request.headers["origin"] != nil, request.headers["content-type"]?.hasPrefix("application/json") == true else {
                client.respond(403); return
            }
            pair(request, client: client); return
        }
        guard let token = request.cookieToken,
              let deviceID = devices.first(where: { $0.value.saved.token == token })?.key,
              var device = devices[deviceID],
              device.saved.trustedHostname == nil || (client.secure && device.saved.trustedHostname == host) else {
            client.json(["error": "Подключите этот браузер по коду с Mac."], status: 401); return
        }
        if request.path == "/api/sync" {
            guard request.method == "POST" else { client.respond(405); return }
            guard request.headers["origin"] != nil,
                  let body = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any] else {
                client.respond(400); return
            }
            device.lastSeen = Date()
            device.userAgent = String((request.headers["user-agent"] ?? "").prefix(512))
            let scoped = body["protocol"] as? Int == 2
            let identityMatches = !scoped || (body["sessionID"] as? String == sessionID
                && body["mediaID"] as? String == device.mediaID)
            if body["revision"] as? Int == device.revision && identityMatches {
                if let ack = body["lastCommand"] as? Int, ack >= -1, ack <= device.commandID {
                    device.receivedCommandID = max(device.receivedCommandID, ack)
                }
                if let ack = body["seekAppliedID"] as? Int, let pending = device.pendingSeekID, ack == pending {
                    device.seekAppliedID = ack; device.pendingSeekID = nil
                }
                if let report = body["diagnostics"] as? [String: Any] {
                    // Keep only bounded measurements. Never accept arbitrary
                    // objects, file paths, URLs, cookies or an unbounded history.
                    let numeric = ["bufferSec", "minBufferSec", "bitrateMbps", "downloadMbps", "minDownloadMbps",
                                   "speedAgeSec", "ttfbMs", "syncMs", "stalls", "stalledSeconds", "lastStallBufferSec",
                                   "lastStallIntervalSec", "droppedFrames", "totalFrames", "droppedRecentPct", "lagMs",
                                   "readyState", "networkState", "width", "height"]
                    var clean: [String: Any] = [:]
                    for key in numeric {
                        if let value = report[key] as? Double, value.isFinite, value >= 0, value <= 1e12 { clean[key] = value }
                    }
                    for key in ["speedTesting", "stallDuringTest", "paused", "seeking", "ended", "fullscreen", "visible", "mock"] { if let value = report[key] as? Bool { clean[key] = value } }
                    for key in ["speedError", "verdict", "playerError"] { if let value = report[key] as? String { clean[key] = String(value.prefix(600)) } }
                    device.diagnostics = clean; device.diagnosticsAt = Date()
                    if clean["mock"] as? Bool == true {
                        device.status = "Мок-приёмник · тест передачи"
                        if clean["downloadMbps"] != nil { device.lastMockDiagnostics = clean; device.lastMockAt = Date() }
                    }
                }
                let statuses = ["ready": "Готов", "loading": "Загрузка", "playing": "Воспроизводится", "paused": "Пауза",
                                "blocked": "Нажмите Play в шлеме", "error": "Ошибка формата или сети", "ended": "Завершено", "waiting": "Буферизация", "seeking": "Перемотка"]
                if let code = body["status"] as? String, let status = statuses[code] {
                    device.status = status + (body["vrActive"] as? Bool == true ? " · VR" : "")
                    if let ack = body["lastCommand"] as? Int, ack >= device.transportID,
                       ["playing", "paused", "ended"].contains(code) { device.desiredPaused = code != "playing" }
                }
                if let position = body["position"] as? Double, position.isFinite { device.position = max(0, position) }
                if let duration = body["duration"] as? Double, duration.isFinite { device.duration = max(0, duration) }
            }
            let adoptTrustedPairing = client.secure && host == tls?.hostname && device.saved.trustedHostname == nil
            if adoptTrustedPairing { device.saved.trustedHostname = host }
            devices[deviceID] = device
            if adoptTrustedPairing { saveDevices() }
            var video: Any = NSNull()
            if let id = device.mediaID, let file = media[id] {
                var info: [String: Any] = ["id": id, "name": file.name, "url": "/video/\(id)", "size": file.size,
                    "duration": device.duration, "projection": device.projection.rawValue, "stereo": device.stereo.rawValue]
                var subtitles = file.mkv?.subtitles.map { $0.descriptor(mediaID: id) } ?? []
                if let external = device.externalSubtitle { subtitles.insert(external.descriptor(mediaID: id), at: 0) }
                if !subtitles.isEmpty { info["subtitles"] = subtitles }
                if let mkv = file.mkv {
                    var stream: [String: Any] = ["url": "/mkv/\(id)/", "duration": mkv.duration, "type": mkv.contentType,
                         "segmentSeconds": MKVStream.segmentSeconds, "segmentCount": mkv.segmentCount,
                         "fullStereoPacking": mkv.fullStereoPacking]
                    stream["eyeAspectRatio"] = mkv.eyeAspectRatio(for: device.stereo)
                    info["mkv"] = stream
                }
                video = info
            }
            let secureURL: Any
            if let trustedURL { secureURL = trustedURL }
            else if secureReady, let tlsPort { secureURL = "https://\(host):\(tlsPort)/" }
            else { secureURL = NSNull() }
            client.json(["device": ["id": deviceID, "name": device.saved.name], "revision": device.revision,
                         "diagnosticsSupported": true, "sessionID": sessionID,
                         "playback": ["paused": device.desiredPaused, "transportID": device.transportID,
                                      "baseCommandID": device.baseCommandID,
                                      "seek": device.pendingSeekID.map { ["id": $0, "position": device.seekTo] as [String: Any] } as Any? ?? NSNull()],
                         "secureURL": secureURL,
                         "resumeAt": device.position,
                         "media": video, "command": ["id": device.commandID, "action": device.command, "position": device.seekTo]],
                        extra: adoptTrustedPairing ? ["Set-Cookie": pairingCookie(token, secure: true)] : [:])
            publish(); return
        }
        if request.path.hasPrefix("/video/") {
            guard request.method == "GET" || request.method == "HEAD" else { client.respond(405); return }
            let id = String(request.path.dropFirst(7))
            guard id == device.mediaID, let file = media[id] else { client.respond(404); return }
            guard file.mkv == nil else { client.respond(404); return }
            client.stream(url: file.url, expectedSize: file.size, request: request); return
        }
        if request.path.hasPrefix("/subtitles/") {
            guard request.method == "GET" || request.method == "HEAD" else { client.respond(405); return }
            let parts = request.path.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 4, let id = device.mediaID, parts[2] == id, let file = media[id] else {
                client.respond(404); return
            }
            let type = "text/vtt; charset=utf-8"
            if let external = device.externalSubtitle, parts[3] == external.id + ".vtt" {
                client.respond(200, data: external.data, type: type, head: request.method == "HEAD"); return
            }
            guard let mkv = file.mkv, let subtitle = mkv.subtitles.first(where: { parts[3] == $0.id + ".vtt" }) else {
                client.respond(404); return
            }
            prepareMedia(file, key: WorkKey(device: deviceID, kind: .subtitle), client: client,
                         type: type, head: request.method == "HEAD") {
                try mkv.subtitle(subtitle, from: file.url, process: $0)
            }
            return
        }
        if request.path.hasPrefix("/mkv/") {
            guard request.method == "GET" else { client.respond(405); return }
            let parts = request.path.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.count == 4, let id = device.mediaID, parts[2] == id,
                  let file = media[id], let mkv = file.mkv, let index = Int(parts[3]), (0..<mkv.segmentCount).contains(index) else {
                client.respond(404); return
            }
            prepareMedia(file, key: WorkKey(device: deviceID, kind: .video), client: client, type: "video/mp4") {
                try mkv.segment(index, from: file.url, process: $0)
            }
            return
        }
        client.respond(404)
    }

    private func prepareMedia(_ file: MediaFile, key: WorkKey, client: HTTPConnection, type: String,
                              head: Bool = false, work: @escaping (MediaProcess) throws -> Data) {
        mediaJobs[key]?.client?.close()
        let video = key.kind == .video
        let limit = video ? 3 : 2
        guard mediaJobs.keys.lazy.filter({ $0.kind == key.kind }).count < limit else {
            client.respond(503, extra: ["Retry-After": "1"]); return
        }
        let job = MediaJob(mediaID: file.id, client: client)
        mediaJobs[key] = job
        let onClose = client.onClose
        client.onClose = { [weak self, weak job] in
            onClose?()
            guard let self, let job else { return }
            job.process.cancel()
            if self.mediaJobs[key] === job { self.mediaJobs[key] = nil }
        }
        client.touchDeadline(video ? 90 : 120)
        let workers = video ? videoWorkers : subtitleWorkers
        workers.addOperation { [weak self, weak job] in
            guard let self, let job else { return }
            let current = file.sourceIsCurrent()
            let data = current ? try? work(job.process) : nil
            self.queue.async { [weak self, weak job] in
                guard let self, let job, self.mediaJobs[key] === job, let client = job.client, !client.closed else { return }
                guard let data else { client.respond(current ? 500 : 409, head: head); return }
                client.respond(200, data: data, type: type, head: head)
            }
        }
    }

    private func pair(_ request: Request, client: HTTPConnection) {
        let ip = client.peerHost
        let now = Date()
        attempts = attempts.mapValues { $0.filter { now.timeIntervalSince($0) < 60 } }.filter { !$0.value.isEmpty }
        let recent = attempts[ip] ?? []
        guard recent.count < 8, attempts.values.reduce(0, { $0 + $1.count }) < 32 else {
            client.json(["error": "Слишком много попыток. Подождите минуту."], status: 429); return
        }
        attempts[ip] = recent + [now]
        guard let body = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any],
              body["code"] as? String == pairingCode else {
            client.json(["error": "Код не совпадает. Посмотрите код в приложении Mac."], status: 403); return
        }
        guard availableDevices.count < 16 else {
            client.json(["error": "Удалите неиспользуемое устройство в приложении Mac."], status: 409); return
        }
        let name = String((body["name"] as? String ?? "Quest").trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        let saved = SavedDevice(id: UUID().uuidString, token: UUID().uuidString + UUID().uuidString,
                                name: name.isEmpty ? "Quest" : name, trustedHostname: client.secure ? tls?.hostname : nil)
        var device = Device(saved: saved); device.lastSeen = now; device.status = "Готов"
        if autoSendOnPair, let selected {
            device.mediaID = selected.id; device.externalSubtitle = selected.externalSubtitle; device.revision = 1
        }
        devices[saved.id] = device; saveDevices(); publish()
        client.json(["ok": true], extra: ["Set-Cookie": pairingCookie(saved.token, secure: client.secure)])
    }

    private func pairingCookie(_ token: String, secure: Bool) -> String {
        "questdrop=\(token); Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000" + (secure ? "; Secure" : "")
    }
}
