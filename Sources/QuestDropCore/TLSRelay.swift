import Darwin
import Foundation

/// Owns the bundled TLS process and its private Unix socket into StreamServer.
final class TLSRelay {
    enum Event: UInt8 {
        case ready = 82          // R
        case invalidIdentity = 73 // I
        case cannotListen = 66    // B
        case stopped = 0
    }

    private let directory: URL
    private let listener: SocketListener
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var stopped = false

    init(port: UInt16, queue: DispatchQueue, accept: @escaping (SocketTransport) -> Void,
         onEvent: @escaping (Event) -> Void) throws {
        let bundle = Bundle.main
        let helper = bundle.bundleURL.pathExtension == "app"
            ? bundle.bundleURL.appendingPathComponent("Contents/Helpers/questdrop-tls")
            : bundle.executableURL?.deletingLastPathComponent().appendingPathComponent("questdrop-tls")
        guard let helper, FileManager.default.isExecutableFile(atPath: helper.path) else {
            throw Self.error("В сборке QuestDrop отсутствует компонент HTTPS.")
        }
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("qd-\(UUID().uuidString.prefix(12))", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        let socket = directory.appendingPathComponent("tls.sock").path
        do {
            listener = try SocketListener(unixPath: socket, queue: queue, accepted: accept)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
        self.directory = directory
        do {
            let fd = input.fileHandleForWriting.fileDescriptor
            guard fcntl(fd, F_SETNOSIGPIPE, 1) == 0 else { throw Self.error("Не удалось запустить компонент HTTPS.") }
            process.executableURL = helper
            process.arguments = [String(port), socket]
            process.standardInput = input
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { _ in queue.async { onEvent(.stopped) } }
            output.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty { handle.readabilityHandler = nil; return }
                queue.async {
                    for value in data {
                        if let event = Event(rawValue: value) { onEvent(event) }
                    }
                }
            }
            try process.run()
        } catch {
            stop()
            throw error
        }
    }

    func load(_ identity: LocalTLS) throws {
        var command = try JSONEncoder().encode(identity.directory.path)
        command.append(10)
        try input.fileHandleForWriting.write(contentsOf: command)
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        process.terminationHandler = nil
        output.fileHandleForReading.readabilityHandler = nil
        try? input.fileHandleForWriting.close()
        listener.cancel()
        try? FileManager.default.removeItem(at: directory)
    }

    deinit { stop() }

    private static func error(_ text: String) -> NSError {
        NSError(domain: "QuestDrop.TLS", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }
}
