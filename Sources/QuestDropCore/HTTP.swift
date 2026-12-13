import Foundation
import Darwin

public struct ByteRange: Equatable {
    public let start: UInt64
    public let end: UInt64
    public var count: UInt64 { end - start + 1 }

    public static func parse(_ header: String, size: UInt64) -> ByteRange? {
        guard size > 0, header.hasPrefix("bytes=") else { return nil }
        let pieces = header.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
        guard pieces.count == 2 else { return nil }
        func number(_ s: Substring) -> UInt64? {
            guard !s.isEmpty, s.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
            return UInt64(s)
        }
        if pieces[0].isEmpty {
            guard let suffix = number(pieces[1]), suffix > 0 else { return nil }
            return ByteRange(start: size - min(size, suffix), end: size - 1)
        }
        guard let start = number(pieces[0]), start < size else { return nil }
        if pieces[1].isEmpty { return ByteRange(start: start, end: size - 1) }
        guard let requestedEnd = number(pieces[1]), requestedEnd >= start else { return nil }
        return ByteRange(start: start, end: min(requestedEnd, size - 1))
    }
}

struct Request {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
    let webVersion: String?

    var cookieToken: String? {
        headers["cookie"]?.split(separator: ";").compactMap { cookie -> String? in
            let parts = cookie.trimmingCharacters(in: .whitespaces).split(separator: "=", maxSplits: 1)
            return parts.count == 2 && parts[0] == "questdrop" ? String(parts[1]) : nil
        }.first
    }
}

// One request per connection keeps the small LAN server predictable. Video is sent
// in bounded chunks, with transport completions applying backpressure.
final class HTTPConnection {
    static let contentSecurityPolicy = "default-src 'self'; script-src 'self'; style-src 'self'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    private static let chunkSize = 256 * 1024
    private static let maxQueuedChunks = 8
    private static let refillAt = 4

    let transport: SocketTransport
    private(set) var peerHost: String
    let secure: Bool
    let queue: DispatchQueue
    let onRequest: (Request, HTTPConnection) -> Void
    var onClose: (() -> Void)?
    var buffer = Data()
    var file: FileHandle?
    var remaining: UInt64 = 0
    var chunksInFlight = 0
    private lazy var fileReads = DispatchQueue(label: "QuestDrop.file-reads", qos: .userInitiated)
    private var readingFile = false
    var closed = false
    var handled = false
    private var deadline: DispatchSourceTimer?
    private var deadlineAt = DispatchTime.distantFuture

    init(_ transport: SocketTransport, queue: DispatchQueue,
         onRequest: @escaping (Request, HTTPConnection) -> Void) {
        self.transport = transport
        self.peerHost = transport.peerHost ?? ""
        self.secure = transport.peerHost == nil
        self.queue = queue
        self.onRequest = onRequest
    }

    func start() {
        transport.start(queue: queue)
        touchDeadline(15)
        receive()
    }

    func touchDeadline(_ seconds: Double = 45) {
        if deadline == nil {
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.setEventHandler { [weak self] in
                guard let self, DispatchTime.now() >= self.deadlineAt else { return }
                self.close()
            }
            deadline = timer
            timer.activate()
        }
        deadlineAt = .now() + seconds
        deadline?.schedule(deadline: deadlineAt)
    }

    func receive() {
        transport.receive(maximum: 16_384) { [weak self] data, done, error in
            guard let self, !self.closed, !self.handled else { return }
            if let data { self.buffer.append(data) }
            if self.secure && self.peerHost.isEmpty {
                // Only the private Unix socket can supply the TLS peer prefix.
                guard self.buffer.count >= 16 else {
                    if done || error != nil { self.close() } else { self.receive() }
                    return
                }
                let ipv4 = self.buffer.prefix(10).allSatisfy { $0 == 0 } && self.buffer[10] == 255 && self.buffer[11] == 255
                var address = [UInt8](self.buffer[(ipv4 ? 12 : 0)..<16])
                var text = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
                guard inet_ntop(ipv4 ? AF_INET : AF_INET6, &address, &text, socklen_t(text.count)) != nil else {
                    self.close(); return
                }
                self.peerHost = String(cString: text)
                self.buffer = Data(self.buffer.dropFirst(16))
            }
            guard self.buffer.count <= 32_768 else { self.respond(413); return }
            if let separator = self.buffer.range(of: Data("\r\n\r\n".utf8)) {
                guard separator.lowerBound <= 16_384,
                      let head = String(data: self.buffer[..<separator.lowerBound], encoding: .utf8) else {
                    self.respond(400); return
                }
                let lines = head.components(separatedBy: "\r\n")
                let first = lines[0].split(separator: " ")
                guard first.count == 3, first[2] == "HTTP/1.1" || first[2] == "HTTP/1.0",
                      first[1].hasPrefix("/") else { self.respond(400); return }
                var headers: [String: String] = [:]
                for line in lines.dropFirst() {
                    guard let colon = line.firstIndex(of: ":") else { self.respond(400); return }
                    let key = line[..<colon].lowercased()
                    guard headers[key] == nil else { self.respond(400); return }
                    headers[key] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                }
                guard headers["transfer-encoding"] == nil else { self.respond(400); return }
                let rawLength = headers["content-length"] ?? "0"
                guard !rawLength.isEmpty, rawLength.allSatisfy({ $0 >= "0" && $0 <= "9" }),
                      let length = Int(rawLength), length <= 4096 else { self.respond(413); return }
                let offset = separator.upperBound
                if self.buffer.count >= offset + length {
                    self.handled = true
                    let request = Request(method: String(first[0]),
                        path: String(first[1].split(separator: "?", maxSplits: 1)[0]),
                        headers: headers, body: Data(self.buffer[offset..<(offset + length)]),
                        webVersion: URLComponents(string: String(first[1]))?.queryItems?.first { $0.name == "v" }?.value)
                    self.buffer = Data()
                    self.onRequest(request, self)
                    return
                }
            }
            if done || error != nil { self.close() } else { self.receive() }
        }
    }

    func header(_ status: Int, length: UInt64, type: String, extra: [String: String]) -> Data {
        let reasons = [200: "OK", 206: "Partial Content", 400: "Bad Request", 401: "Unauthorized",
                       403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 410: "Gone",
                       413: "Payload Too Large", 416: "Range Not Satisfiable", 429: "Too Many Requests",
                       500: "Internal Server Error", 503: "Service Unavailable"]
        var fields = ["Content-Length": String(length), "Content-Type": type,
                      "Connection": "close", "Cache-Control": "no-store",
                      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
                      "Cross-Origin-Resource-Policy": "same-origin",
                      "Content-Security-Policy": Self.contentSecurityPolicy]
        fields.merge(extra) { _, new in new }
        let text = "HTTP/1.1 \(status) \(reasons[status] ?? "Error")\r\n" +
            fields.map { "\($0.key): \($0.value)\r\n" }.joined() + "\r\n"
        return Data(text.utf8)
    }

    func respond(_ status: Int, data: Data = Data(), type: String = "text/plain; charset=utf-8",
                 extra: [String: String] = [:], head: Bool = false) {
        handled = true
        var bytes = header(status, length: UInt64(data.count), type: type, extra: extra)
        if !head { bytes.append(data) }
        transport.send(bytes) { [weak self] _ in self?.close() }
    }

    func json(_ value: [String: Any], status: Int = 200, extra: [String: String] = [:]) {
        guard let bytes = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else {
            respond(500); return
        }
        respond(status, data: bytes, type: "application/json", extra: extra)
    }

    func stream(url: URL, expectedSize: UInt64, request: Request) {
        do {
            let handle = try FileHandle(forReadingFrom: url)
            file = handle
            let size = try handle.seekToEnd()
            guard size == expectedSize, size > 0 else { respond(409); return }
            var start: UInt64 = 0
            var count = size
            var status = 200
            var extra = ["Accept-Ranges": "bytes"]
            // Multi-range is deliberately ignored (a full 200 is legal); a normal
            // single range, including suffix ranges, receives 206 or 416.
            if request.method == "GET", let raw = request.headers["range"],
               raw.hasPrefix("bytes="), !raw.contains(","), request.headers["if-range"] == nil {
                guard let range = ByteRange.parse(raw, size: size) else {
                    respond(416, extra: ["Content-Range": "bytes */\(size)"]); return
                }
                start = range.start; count = range.count; status = 206
                extra["Content-Range"] = "bytes \(range.start)-\(range.end)/\(size)"
            }
            try handle.seek(toOffset: start)
            remaining = request.method == "HEAD" ? 0 : count
            let type = url.pathExtension.lowercased() == "webm" ? "video/webm" : "video/mp4"
            transport.send(header(status, length: count, type: type, extra: extra)) { [weak self] error in
                guard let self else { return }
                if error != nil { self.close() } else { self.sendChunk() }
            }
        } catch { respond(404) }
    }

    func sendChunk() {
        guard !closed, !readingFile else { return }
        if remaining == 0 {
            if chunksInFlight == 0 { close() }
            return
        }
        guard chunksInFlight <= Self.refillAt, let file else { return }

        // Count the next read against the same 2 MiB limit as the sends already
        // in flight. Read ahead while those sends drain, off the server queue.
        let slots = Self.maxQueuedChunks - chunksInFlight
        let bytesToRead = remaining
        readingFile = true
        touchDeadline(600)
        let callbacks = queue
        fileReads.async { [weak self] in
            let batch = try? Self.readBatch(file, slots: slots, remaining: bytesToRead)
            callbacks.async { [weak self] in
                guard let self, !self.closed else { return }
                self.readingFile = false
                guard let batch else { self.close(); return }
                self.remaining = batch.remaining
                self.chunksInFlight += batch.chunks.count
                for data in batch.chunks {
                    self.transport.send(data) { [weak self] error in
                        guard let self, !self.closed else { return }
                        self.chunksInFlight -= 1
                        if error != nil { self.close() } else { self.sendChunk() }
                    }
                }
                self.sendChunk()
            }
        }
    }

    private static func readBatch(_ file: FileHandle, slots: Int, remaining: UInt64) throws
        -> (chunks: [Data], remaining: UInt64) {
        var chunks: [Data] = []
        var unread = remaining
        while chunks.count < slots && unread > 0 {
            let count = Int(min(unread, UInt64(chunkSize)))
            guard let data = try file.read(upToCount: count), !data.isEmpty else {
                throw CocoaError(.fileReadUnknown)
            }
            chunks.append(data)
            unread -= UInt64(data.count)
        }
        return (chunks, unread)
    }

    func close() {
        guard !closed else { return }
        closed = true
        deadline?.cancel(); deadline = nil
        if let file { fileReads.async { try? file.close() } }
        file = nil
        transport.cancel()
        onClose?(); onClose = nil
    }
}
