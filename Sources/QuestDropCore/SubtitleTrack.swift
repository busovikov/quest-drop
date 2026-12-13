import CryptoKit
import Foundation

struct SubtitleTrack {
    static let sizeLimit = 2 * 1024 * 1024
    let id: String
    let label: String
    let language: String?
    let data: Data

    init(id: String, label: String, language: String? = nil, data: Data) {
        self.id = id
        self.label = label
        self.language = language
        self.data = data
    }

    func descriptor(mediaID: String) -> [String: String] {
        var fields = ["id": id, "label": label, "url": "/subtitles/\(mediaID)/\(id).vtt"]
        fields["language"] = language
        return fields
    }

    static func external(_ url: URL) throws -> Self {
        guard url.pathExtension.lowercased() == "srt",
              try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true,
              let bytes = try readBounded(url), let data = webVTT(from: bytes) else {
            throw MediaPreparationError.invalidSRT
        }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        return Self(id: "srt-\(digest)", label: String(url.lastPathComponent.prefix(100)), data: data)
    }

    static func readBounded(_ url: URL) throws -> Data? {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let bytes = try handle.read(upToCount: sizeLimit + 1), bytes.count <= sizeLimit else { return nil }
        return bytes
    }

    private static let timing = try! NSRegularExpression(
        pattern: #"^\s*([0-9]{2,3}):([0-5][0-9]):([0-5][0-9])[,.]([0-9]{3})\s*-->\s*([0-9]{2,3}):([0-5][0-9]):([0-5][0-9])[,.]([0-9]{3})(?:\s+.*)?$"#
    )

    static func webVTT(from bytes: Data) -> Data? {
        let utf16 = bytes.starts(with: [0xFF, 0xFE]) || bytes.starts(with: [0xFE, 0xFF])
        guard let text = String(data: bytes, encoding: utf16 ? .utf16 : .utf8) else { return nil }
        let normalized = text.replacingOccurrences(of: "\u{FEFF}", with: "")
            .replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        var cues: [(start: Int, end: Int, text: String)] = []
        var block: [Substring] = []
        for line in normalized.split(separator: "\n", omittingEmptySubsequences: false) + [Substring()] {
            if !line.trimmingCharacters(in: .whitespaces).isEmpty {
                block.append(line); continue
            }
            defer { block.removeAll(keepingCapacity: true) }
            guard let first = block.first else { continue }
            let index = Int(first.trimmingCharacters(in: .whitespaces)) == nil ? 0 : 1
            guard block.count > index + 1 else { continue }
            let times = String(block[index])
            guard let match = timing.firstMatch(in: times, range: NSRange(times.startIndex..., in: times)) else { continue }
            let values = (1...8).compactMap { Range(match.range(at: $0), in: times).flatMap { Int(times[$0]) } }
            guard values.count == 8 else { continue }
            func milliseconds(_ offset: Int) -> Int {
                ((values[offset] * 60 + values[offset + 1]) * 60 + values[offset + 2]) * 1000 + values[offset + 3]
            }
            let start = milliseconds(0), end = milliseconds(4)
            guard end > start else { continue }
            var cue = block.dropFirst(index + 1).joined(separator: "\n")
                .replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
            for tag in ["i", "/i", "b", "/b", "u", "/u"] {
                cue = cue.replacingOccurrences(of: "&lt;\(tag)&gt;", with: "<\(tag)>")
            }
            cues.append((start, end, cue))
        }
        guard !cues.isEmpty else { return nil }
        func timestamp(_ value: Int) -> String {
            String(format: "%02d:%02d:%02d.%03d", value / 3_600_000, value / 60_000 % 60, value / 1_000 % 60, value % 1_000)
        }
        var result = "WEBVTT\n\n"
        for cue in cues.sorted(by: { $0.start < $1.start }) {
            result += "\(timestamp(cue.start)) --> \(timestamp(cue.end))\n\(cue.text)\n\n"
        }
        let data = Data(result.utf8)
        return data.count <= sizeLimit ? data : nil
    }
}
