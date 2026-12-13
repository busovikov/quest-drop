import Foundation
import CryptoKit

/// The server owns immutable generations so a page can never mix old HTML with
/// a newer script halfway through an edit. All access is on the server queue.
final class WebAssets {
    static let filenames = ["index.html", "style.css", "vr.js", "hot.js", "app.js"]
    struct Snapshot {
        let version: String
        let files: [String: Data]
    }
    private(set) var current: Snapshot
    private let root: URL?
    private let settleTime: TimeInterval
    private let pagePolicy: String
    private var candidate: Snapshot?
    private var candidateSince = Date.distantPast
    private var history: [Snapshot] = []

    init(root: URL? = nil, bundledRoot: URL? = nil, settleTime: TimeInterval = 0.75,
         pagePolicy: String = HTTPConnection.contentSecurityPolicy, live: Bool = true) {
        self.settleTime = settleTime
        self.pagePolicy = pagePolicy
        let appBundle = Bundle.main.url(forResource: "QuestDrop_QuestDropCore", withExtension: "bundle").flatMap(Bundle.init(url:))
        let embedded = bundledRoot ?? (appBundle ?? Bundle.module).url(forResource: "Web", withExtension: nil)!
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Web", isDirectory: true)
        let configured = ProcessInfo.processInfo.environment["QUESTDROP_WEB_ROOT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        // On this development Mac, edits in Sources/.../Web are live. A copied
        // application on another Mac uses its bundle unless a root is supplied.
        let explicitRoot = live ? root ?? configured : nil
        self.root = live ? explicitRoot ?? source : nil
        // Start from the bundled page. Reading a development folder in Documents
        // here can block macOS's file-access prompt before the app has an event
        // loop. The server queue discovers live edits through refresh().
        let initial = explicitRoot.flatMap { Self.read($0, pagePolicy: pagePolicy) }
            ?? Self.read(embedded, pagePolicy: pagePolicy)!
        current = initial
        history = [initial]
    }

    @discardableResult
    func refresh(now: Date = Date()) -> Snapshot {
        guard let root, let next = Self.read(root, pagePolicy: pagePolicy) else {
            candidate = nil; return current
        }
        guard next.version != current.version else { candidate = nil; return current }
        if candidate?.version != next.version {
            candidate = next; candidateSince = now
        }
        guard now.timeIntervalSince(candidateSince) >= settleTime else { return current }
        current = next; candidate = nil
        history.append(next)
        if history.count > 8 { history.removeFirst(history.count - 8) }
        return current
    }

    func snapshot(version: String?) -> Snapshot? {
        refresh()
        guard let version else { return current }
        return history.last { $0.version == version }
    }

    func data(named name: String, version: String?) -> (Data, String)? {
        guard let snapshot = snapshot(version: version), let bytes = snapshot.files[name] else { return nil }
        guard name == "index.html", var html = String(data: bytes, encoding: .utf8) else {
            return (bytes, snapshot.version)
        }
        html = html.replacingOccurrences(of: "</head>",
            with: "<meta name=\"questdrop-web-version\" content=\"\(snapshot.version)\">\n</head>")
        for filename in Self.filenames where filename != "index.html" {
            html = html.replacingOccurrences(of: "\"/\(filename)\"", with: "\"/\(filename)?v=\(snapshot.version)\"")
        }
        return (Data(html.utf8), snapshot.version)
    }

    private static func read(_ root: URL, pagePolicy: String) -> Snapshot? {
        var files: [String: Data] = [:]
        var hash = SHA256()
        // A loaded page keeps its original response policy across a server restart.
        hash.update(data: Data("Content-Security-Policy\0\(pagePolicy)\0".utf8))
        for name in filenames {
            guard let data = try? Data(contentsOf: root.appendingPathComponent(name)),
                  !data.isEmpty, data.count <= 2_000_000 else { return nil }
            files[name] = data
            hash.update(data: Data(name.utf8)); hash.update(data: Data([0]))
            hash.update(data: data); hash.update(data: Data([0]))
        }
        guard let htmlData = files["index.html"], let html = String(data: htmlData, encoding: .utf8),
              ["/hot.js", "/app.js", "/vr.js", "/style.css", "id=\"video\""].allSatisfy(html.contains) else { return nil }
        return Snapshot(version: hash.finalize().map { String(format: "%02x", $0) }.joined(), files: files)
    }
}
