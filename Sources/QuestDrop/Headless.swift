import Foundation
import QuestDropCore

// Test harness only; no administration endpoint is exposed over the network.
enum Headless {
    static func run() {
        let args = CommandLine.arguments
        guard let flag = args.firstIndex(of: "--test-server"), args.count > flag + 2,
              let port = UInt16(args[flag + 2]), port > 0 else {
            fputs("Usage: QuestDrop --test-server FILE PORT\n", stderr); exit(2)
        }
        do {
            let file = try MediaFile(url: URL(fileURLWithPath: args[flag + 1]))
            let tlsIndex = args.firstIndex(of: "--tls")
            let tlsPort = tlsIndex.flatMap { args.count > $0 + 2 ? UInt16(args[$0 + 1]) : nil }
            let tlsDirectory = tlsIndex.flatMap { args.count > $0 + 2 ? URL(fileURLWithPath: args[$0 + 2]) : nil }
            let trustedTLSIndex = args.firstIndex(of: "--trusted-tls")
            let trustedTLSDirectory = trustedTLSIndex.flatMap { args.count > $0 + 1 ? URL(fileURLWithPath: args[$0 + 1]) : nil }
            let webIndex = args.firstIndex(of: "--web-root")
            let webRoot = webIndex.flatMap { args.count > $0 + 1 ? URL(fileURLWithPath: args[$0 + 1]) : nil }
            let server = StreamServer(port: port, persistDevices: false, autoSendOnPair: true,
                                      tlsPort: tlsPort, tlsDirectory: tlsDirectory, webRoot: webRoot, trustedTLSDirectory: trustedTLSDirectory)
            var announced = false
            server.onSnapshot = { snapshot in
                if let error = snapshot.error { fputs(error + "\n", stderr); exit(1) }
                if !announced, let error = snapshot.secureError { fputs(error + "\n", stderr); exit(1) }
                if snapshot.ready && (tlsPort == nil || snapshot.secureReady) && !announced {
                    announced = true
                    let data = try! JSONSerialization.data(withJSONObject: ["port": port, "code": snapshot.pairingCode,
                        "tlsPort": tlsPort.map { Int($0) } ?? 0])
                    print(String(decoding: data, as: UTF8.self)); fflush(stdout)
                }
            }
            server.select(file); server.start()
            DispatchQueue.global().async {
                while let line = readLine() {
                    guard let data = line.data(using: .utf8),
                          let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let action = cmd["action"] as? String else { continue }
                    if action == "select", let path = cmd["path"] as? String,
                       let media = try? MediaFile(url: URL(fileURLWithPath: path),
                                                 subtitleURL: (cmd["subtitlePath"] as? String).map { URL(fileURLWithPath: $0) }) {
                        server.select(media)
                    }
                    if let id = cmd["device"] as? String {
                        if action == "send" { server.send(to: id, projection: Projection(rawValue: cmd["projection"] as? String ?? "flat") ?? .flat,
                                                        stereo: Stereo(rawValue: cmd["stereo"] as? String ?? "mono") ?? .mono) }
                        else if action == "forget" { server.forget(id) }
                        else { server.control(action, deviceID: id, seekTo: cmd["position"] as? Double ?? 0,
                                              relative: cmd["relative"] as? Bool ?? false) }
                    }
                }
            }
            RunLoop.main.run()
            withExtendedLifetime(server) {}
        } catch { fputs(error.localizedDescription + "\n", stderr); exit(1) }
    }
}
