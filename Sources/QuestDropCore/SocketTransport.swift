import Foundation
import Darwin

// Shared by LAN HTTP and the private HTTPS relay. Blocking syscalls are isolated
// per connection, with HTTPConnection bounding the amount of queued data.
final class SocketTransport {
    let peerHost: String?
    private let descriptor: Int32
    private let io = DispatchQueue(label: "QuestDrop.socket", qos: .userInitiated)
    private var callbacks: DispatchQueue!
    private var cancelled = false // Accessed only on the server/callback queue.

    init(descriptor: Int32, peerHost: String?) {
        self.descriptor = descriptor; self.peerHost = peerHost
        var enabled: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size))
        if peerHost != nil {
            setsockopt(descriptor, Int32(IPPROTO_TCP), TCP_NODELAY, &enabled, socklen_t(MemoryLayout<Int32>.size))
        }
        // A new accepted socket must not inherit a nonblocking listener flag.
        let flags = fcntl(descriptor, F_GETFL)
        if flags >= 0 { _ = fcntl(descriptor, F_SETFL, flags & ~O_NONBLOCK) }
    }
    func start(queue: DispatchQueue) { callbacks = queue }
    func receive(maximum: Int, completion: @escaping (Data?, Bool, Error?) -> Void) {
        guard !cancelled else { return }
        let fd = descriptor, callbackQueue = callbacks!
        io.async {
            var bytes = [UInt8](repeating: 0, count: maximum)
            var count: Int
            repeat { count = Darwin.recv(fd, &bytes, maximum, 0) } while count < 0 && errno == EINTR
            let error: Error? = count < 0 ? NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) : nil
            let data = count > 0 ? Data(bytes.prefix(count)) : nil
            callbackQueue.async { completion(data, count == 0, error) }
        }
    }
    func send(_ data: Data, completion: @escaping (Error?) -> Void) {
        guard !cancelled else { return }
        let fd = descriptor, callbackQueue = callbacks!
        io.async {
            var error: Error?
            data.withUnsafeBytes { buffer in
                guard let base = buffer.baseAddress else { return }
                var offset = 0
                while offset < buffer.count {
                    let count = Darwin.send(fd, base.advanced(by: offset), buffer.count - offset, 0)
                    if count < 0 && errno == EINTR { continue }
                    guard count > 0 else {
                        error = NSError(domain: NSPOSIXErrorDomain, code: Int(count == 0 ? EPIPE : errno)); return
                    }
                    offset += count
                }
            }
            callbackQueue.async { completion(error) }
        }
    }
    func cancel() {
        guard !cancelled else { return }; cancelled = true
        // shutdown interrupts an outstanding blocking syscall. Close is queued
        // afterwards so that the fd cannot be reused while old writes still run.
        Darwin.shutdown(descriptor, SHUT_RDWR)
        let fd = descriptor
        io.async { Darwin.close(fd) }
    }
}

final class SocketListener {
    private let source: DispatchSourceRead
    convenience init(port: UInt16, queue: DispatchQueue, accepted: @escaping (SocketTransport) -> Void) throws {
        try self.init(family: AF_INET, queue: queue, bind: { fd in
            var enabled: Int32 = 1
            guard setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &enabled, socklen_t(MemoryLayout<Int32>.size)) == 0 else { return -1 }
            var address = sockaddr_in()
            let length = MemoryLayout<sockaddr_in>.size
            address.sin_len = UInt8(length)
            address.sin_family = sa_family_t(AF_INET); address.sin_port = port.bigEndian
            address.sin_addr = in_addr(s_addr: INADDR_ANY)
            return withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(length)) }
            }
        }, accepted: accepted)
    }

    convenience init(unixPath: String, queue: DispatchQueue, accepted: @escaping (SocketTransport) -> Void) throws {
        var address = sockaddr_un()
        guard unixPath.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(ENAMETOOLONG))
        }
        address.sun_family = sa_family_t(AF_UNIX)
        let length = MemoryLayout<sockaddr_un>.size
        address.sun_len = UInt8(length)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: unixPath.utf8) }
        try self.init(family: AF_UNIX, queue: queue, bind: { fd in
            withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(length)) }
            }
        }, accepted: accepted)
    }

    private init(family: Int32, queue: DispatchQueue, bind: (Int32) -> Int32,
                 accepted: @escaping (SocketTransport) -> Void) throws {
        let fd = Darwin.socket(family, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        do {
            guard fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
                  bind(fd) == 0, Darwin.listen(fd, 96) == 0,
                  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) == 0 else {
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            source.setCancelHandler { Darwin.close(fd) }
            source.setEventHandler {
                while true {
                    var peer = sockaddr_in(), length = socklen_t(MemoryLayout<sockaddr_in>.size)
                    let client = family == AF_UNIX ? Darwin.accept(fd, nil, nil) :
                        withUnsafeMutablePointer(to: &peer) { pointer in
                            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.accept(fd, $0, &length) }
                        }
                    if client < 0 { if errno == EINTR { continue }; break }
                    if fcntl(client, F_SETFD, FD_CLOEXEC) < 0 { Darwin.close(client); continue }
                    if family == AF_UNIX {
                        accepted(SocketTransport(descriptor: client, peerHost: nil))
                    } else {
                        var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                        _ = inet_ntop(AF_INET, &peer.sin_addr, &text, socklen_t(text.count))
                        accepted(SocketTransport(descriptor: client, peerHost: String(cString: text)))
                    }
                }
            }
            source.resume()
        } catch { Darwin.close(fd); throw error }
    }
    func cancel() { source.cancel() }
    deinit { source.cancel() }
}
