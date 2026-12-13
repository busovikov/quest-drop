import Foundation

public struct MediaFile {
    private static let extensions = ["mp4", "m4v", "webm", "mkv"]
    public internal(set) var id = UUID().uuidString.lowercased()
    public let url: URL
    public let size: UInt64
    public var name: String { url.lastPathComponent }
    public var subtitleName: String? { externalSubtitle?.label }
    public var subtitleWarning: String? {
        if invalidSidecar { return MediaPreparationError.invalidSRT.localizedDescription }
        return mkv?.hasImageSubtitles == true ? "Графические субтитры MKV недоступны." : nil
    }

    public let modified: Date?
    let mkv: MKVStream?
    var externalSubtitle: SubtitleTrack?
    private var invalidSidecar = false

    public init(url: URL, subtitleURL: URL? = nil) throws {
        let process = MediaProcess()
        try self.init(url: url, subtitleURL: subtitleURL, process: process)
        withExtendedLifetime(process) {}
    }

    init(url: URL, subtitleURL: URL?, process: MediaProcess) throws {
        guard Self.extensions.contains(url.pathExtension.lowercased()) else {
            throw MediaPreparationError.unsupportedFile
        }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
        guard values.isRegularFile == true, let size = values.fileSize, size > 0,
              FileManager.default.isReadableFile(atPath: url.path) else {
            throw MediaPreparationError.unreadableFile
        }
        self.url = url; self.size = UInt64(size); modified = values.contentModificationDate
        mkv = url.pathExtension.lowercased() == "mkv" ? try MKVStream(url: url, process: process) : nil
        let explicit = subtitleURL != nil
        let sidecar = url.deletingPathExtension()
        guard let subtitleURL = subtitleURL ?? ["srt", "SRT"].map(sidecar.appendingPathExtension)
            .first(where: { FileManager.default.fileExists(atPath: $0.path) }) else { return }
        do {
            externalSubtitle = try SubtitleTrack.external(subtitleURL)
        } catch {
            if explicit { throw MediaPreparationError.invalidSRT }
            invalidSidecar = true
        }
    }

    public static func prepare(url: URL, subtitleURL: URL? = nil) async throws -> MediaFile {
        let process = MediaProcess()
        return try await withTaskCancellationHandler {
            try await Task.detached(priority: .userInitiated) {
                try Self(url: url, subtitleURL: subtitleURL, process: process)
            }.value
        } onCancel: {
            process.cancel()
        }
    }

    func hasSameSource(as other: MediaFile) -> Bool {
        url.standardizedFileURL == other.url.standardizedFileURL && size == other.size && modified == other.modified
    }

    func sourceIsCurrent() -> Bool {
        let current = URL(fileURLWithPath: url.path)
        guard let values = try? current.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
              values.isRegularFile == true, let currentSize = values.fileSize, currentSize > 0 else { return false }
        return UInt64(currentSize) == size && values.contentModificationDate == modified
    }
}

enum MediaPreparationError: LocalizedError {
    case unsupportedFile, unreadableFile, missingFFmpeg, invalidMKV, invalidSRT, conversionFailed

    var errorDescription: String? {
        switch self {
        case .unsupportedFile: return "Выберите MP4, M4V, WebM или MKV."
        case .unreadableFile: return "Файл пуст или недоступен для чтения."
        case .missingFFmpeg: return "Для открытия MKV нужны рабочие FFmpeg и FFprobe. Команда для Homebrew: brew install ffmpeg."
        case .invalidMKV: return "Не удалось прочитать MKV. Проверьте, что в файле есть видеодорожка и длительность."
        case .invalidSRT: return "Не удалось прочитать SRT. Проверьте кодировку UTF-8 и размер файла (до 2 МБ)."
        case .conversionFailed: return "Не удалось обработать фрагмент MKV."
        }
    }
}
