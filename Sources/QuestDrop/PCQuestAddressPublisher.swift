import Foundation
import QuestDropCore

@MainActor
final class PCQuestAddressPublisher {
    private let installationKey: String
    private let session: URLSession
    private let redirectPolicy = PCQuestRejectRedirects()
    private var running = false
    private var attemptedAddress: String?
    private var nextAttempt = Date.distantPast

    init?() {
        guard let key = PCQuestSetup.installationKey(), key.count == 32 else { return nil }
        installationKey = PCQuestSetup.hex(key)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 15
        session = URLSession(configuration: configuration)
    }

    func refresh(for snapshot: ServerSnapshot) {
        guard snapshot.secureReady, !running,
              snapshot.addresses.contains(where: Self.isPCQuestAddress),
              let address = Self.localAddress(in: snapshot),
              address != attemptedAddress || Date() >= nextAttempt else { return }

        running = true
        attemptedAddress = address
        Task {
            let success = await publish(address)
            nextAttempt = Date().addingTimeInterval(success ? 600 : 30)
            running = false
        }
    }

    private func publish(_ address: String) async -> Bool {
        var request = URLRequest(url: URL(string: "https://pc-quest.stream/api/v1/address")!)
        request.httpMethod = "POST"
        request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(installationKey)", forHTTPHeaderField: "Authorization")
        request.setValue("1", forHTTPHeaderField: "PCQuest-Drop-Ready")
        request.httpBody = Data(address.utf8)
        guard let (_, response) = try? await session.data(for: request, delegate: redirectPolicy),
              let http = response as? HTTPURLResponse else { return false }
        return http.statusCode == 204
    }

    private static func isPCQuestAddress(_ address: String) -> Bool {
        guard let url = URL(string: address), url.scheme == "https", let host = url.host else { return false }
        return PCQuestSetup.isPCQuestHost(host)
    }

    static func localAddress(in snapshot: ServerSnapshot) -> String? {
        snapshot.addresses.lazy.compactMap({ URL(string: $0)?.host }).first(where: Self.isPrivateIPv4)
    }

    private static func isPrivateIPv4(_ address: String) -> Bool {
        let octets = address.split(separator: ".", omittingEmptySubsequences: false).compactMap { UInt8($0) }
        guard octets.count == 4 else { return false }
        return octets[0] == 10 || (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 172 && (16...31).contains(octets[1]))
    }
}

final class PCQuestRejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
