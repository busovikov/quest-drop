import Foundation

struct MKVStream {
    static let segmentSeconds = 4
    private static let segmentByteLimit = 12 * 1024 * 1024

    private enum HalfStereoPacking {
        case sideBySide, topBottom

        var stereo: Stereo { self == .sideBySide ? .sbs : .tb }

        init?(filename: String) {
            let name = (filename as NSString).deletingPathExtension
            let leftRight = #"(?:^|[^a-z0-9])(?:hsbs|half[ ._-]+sbs)(?:[^a-z0-9]|$)"#
            let topBottom = #"(?:^|[^a-z0-9])(?:hou|htb|half[ ._-]+(?:ou|tb))(?:[^a-z0-9]|$)"#
            if name.range(of: leftRight, options: [.regularExpression, .caseInsensitive]) != nil {
                self = .sideBySide
            } else if name.range(of: topBottom, options: [.regularExpression, .caseInsensitive]) != nil {
                self = .topBottom
            } else {
                return nil
            }
        }

        func scaleFilter(displayAspect: DisplayAspect) -> String {
            // Keep the expanded eye rasters and advertise the aspect of one
            // view so native fullscreen sizes the screen like the movie.
            let width = self == .sideBySide ? "2*iw" : "iw"
            let height = self == .topBottom ? "2*ih" : "ih"
            let factor = "min(1,min(3840/(\(width)),2160/(\(height))))"
            return "scale=w='max(4,trunc((\(width))*\(factor)/4)*4)':h='max(4,trunc((\(height))*\(factor)/4)*4)',"
                + "setdar=\(displayAspect.width)/\(displayAspect.height):max=65535"
        }
    }

    private struct DisplayAspect {
        let width: Int
        let height: Int
        var value: Double { Double(width) / Double(height) }

        init?(reported: String?, width: Int?, height: Int?) {
            let parts = reported?.split(separator: ":").compactMap { Int($0) } ?? []
            if parts.count == 2, parts.allSatisfy({ (1...65_535).contains($0) }) {
                self.width = parts[0]; self.height = parts[1]
            } else if let width, let height, (1...65_535).contains(width), (1...65_535).contains(height) {
                self.width = width; self.height = height
            } else {
                return nil
            }
        }
    }

    struct Subtitle {
        let index: Int
        let label: String
        let language: String?
        var id: String { "mkv-\(index)" }

        func descriptor(mediaID: String) -> [String: String] {
            var fields = ["id": id, "label": label, "url": "/subtitles/\(mediaID)/\(id).vtt"]
            fields["language"] = language
            return fields
        }
    }

    private struct Probe: Decodable {
        struct Track: Decodable {
            let index: Int
            let codec_type: String?
            let codec_name: String?
            let width: Int?
            let height: Int?
            let display_aspect_ratio: String?
            let avg_frame_rate: String?
            let r_frame_rate: String?
            let disposition: [String: Int]?
            let tags: [String: String]?
        }
        struct Format: Decodable { let duration: String? }
        let streams: [Track]
        let format: Format?
    }

    let duration: Double
    let subtitles: [Subtitle]
    let hasImageSubtitles: Bool
    let videoIndex: Int
    let audioIndex: Int?
    let fps: Int
    private let ffmpeg: URL
    private let halfStereoPacking: HalfStereoPacking?
    var fullStereoPacking: Bool { halfStereoPacking != nil && displayAspect != nil }
    private let displayAspect: DisplayAspect?
    func eyeAspectRatio(for stereo: Stereo) -> Double? {
        halfStereoPacking?.stereo == stereo ? displayAspect?.value : nil
    }
    var segmentCount: Int { Int(ceil(duration / Double(Self.segmentSeconds))) }
    var contentType: String {
        let codecs = audioIndex == nil ? "avc1.640034" : "avc1.640034, mp4a.40.2"
        return "video/mp4; codecs=\"\(codecs)\""
    }

    init(url: URL, process: MediaProcess) throws {
        guard let tools = Self.tools() else { throw MediaPreparationError.missingFFmpeg }
        let data: Data
        do {
            _ = try process.run(tools.ffmpeg, ["-version"], limit: 32_768, timeout: 5)
            data = try process.run(tools.ffprobe, [
                "-v", "error", "-protocol_whitelist", "file", "-f", "matroska",
                "-show_entries", "format=duration:stream=index,codec_type,codec_name,width,height,display_aspect_ratio,avg_frame_rate,r_frame_rate:stream_disposition=default,attached_pic:stream_tags=title,language",
                "-of", "json", url.path
            ], limit: 256 * 1024, timeout: 15)
        } catch let error as MediaProcess.Failure where error == .launch || error == .signal {
            throw MediaPreparationError.missingFFmpeg
        } catch let error as CancellationError {
            throw error
        } catch {
            throw MediaPreparationError.invalidMKV
        }
        guard let probe = try? JSONDecoder().decode(Probe.self, from: data),
              let duration = probe.format?.duration.flatMap(Double.init), duration.isFinite, duration > 0, duration <= 7 * 86_400,
              let video = probe.streams.first(where: { $0.codec_type == "video" && $0.disposition?["attached_pic"] != 1 }) else {
            throw MediaPreparationError.invalidMKV
        }
        self.duration = duration
        self.ffmpeg = tools.ffmpeg
        halfStereoPacking = HalfStereoPacking(filename: url.lastPathComponent)
        displayAspect = DisplayAspect(reported: video.display_aspect_ratio, width: video.width, height: video.height)
        videoIndex = video.index
        let audio = probe.streams.filter { $0.codec_type == "audio" }
        audioIndex = (audio.first { $0.disposition?["default"] == 1 } ?? audio.first)?.index
        fps = Self.frameRate(video.avg_frame_rate) ?? Self.frameRate(video.r_frame_rate) ?? 30
        let textCodecs = ["subrip", "ass", "ssa", "webvtt", "text", "mov_text"]
        let subtitles = probe.streams.filter { $0.codec_type == "subtitle" }
        hasImageSubtitles = subtitles.contains { !textCodecs.contains($0.codec_name ?? "") }
        self.subtitles = subtitles.filter { textCodecs.contains($0.codec_name ?? "") }.prefix(16).enumerated().map { offset, stream in
            let language = stream.tags?["language"].flatMap {
                $0.range(of: #"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$"#, options: .regularExpression) != nil
                    && $0 != "und" ? $0 : nil
            }
            let title = stream.tags?["title"]?.trimmingCharacters(in: .whitespacesAndNewlines)
            let label = title.flatMap { $0.isEmpty ? nil : String($0.prefix(100)) }
                ?? "Дорожка \(offset + 1)" + (language.map { " (\($0))" } ?? "")
            return Subtitle(index: stream.index, label: label, language: language)
        }
    }

    private static func frameRate(_ ratio: String?) -> Int? {
        let terms = ratio?.split(separator: "/").compactMap { Double($0) } ?? []
        guard terms.count == 2, terms[1] > 0 else { return nil }
        let rate = terms[0] / terms[1]
        guard rate.isFinite, rate >= 1 else { return nil }
        return Int(min(60, rate.rounded()))
    }

    private static func tools() -> (ffmpeg: URL, ffprobe: URL)? {
        let env = ProcessInfo.processInfo.environment
        let configured = env["QUESTDROP_FFMPEG_DIR"].map { [$0] } ?? []
        let bundled = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true)
        let paths = (env["PATH"] ?? "").split(separator: ":").map(String.init)
        let dirs = configured + [bundled.path] + paths + ["/opt/homebrew/bin", "/usr/local/bin"]
        for path in dirs where path.hasPrefix("/") {
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            let ffmpeg = directory.appendingPathComponent("ffmpeg")
            let ffprobe = directory.appendingPathComponent("ffprobe")
            if [ffmpeg, ffprobe].allSatisfy({ FileManager.default.isExecutableFile(atPath: $0.path) }) {
                return (ffmpeg, ffprobe)
            }
        }
        return nil
    }

    func segment(_ index: Int, from url: URL, process: MediaProcess) throws -> Data {
        let start = index * Self.segmentSeconds
        let span = min(Double(Self.segmentSeconds), duration - Double(start))
        let audio = audioIndex.map {
            ["-map", "0:\($0)", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "160k",
             "-af", "aresample=48000:async=1:first_pts=0,apad"]
        } ?? []
        let input = ["-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file",
                     "-f", "matroska", "-threads", "4", "-ss", String(start), "-i", url.path,
                     "-map", "0:\(videoIndex)"] + audio
        let scale: String
        if let halfStereoPacking, let displayAspect {
            scale = halfStereoPacking.scaleFilter(displayAspect: displayAspect)
        } else {
            scale = "scale=w='min(3840,iw)':h='min(2160,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
        }
        let filters = "\(scale),fps=\(fps),tpad=stop_mode=clone:stop_duration=1,setpts=N/(\(fps)*TB)"
        let output = ["-t", String(format: "%.6f", span), "-vf", filters, "-filter_threads", "4", "-pix_fmt", "yuv420p",
                      "-profile:v", "high", "-level:v", "5.2", "-bf", "0", "-g", String(fps * Self.segmentSeconds),
                      "-b:v", "9M", "-maxrate", "12M", "-bufsize", "12M", "-video_track_timescale", "90000",
                      "-map_metadata", "-1", "-map_chapters", "-1",
                      "-movflags", "+empty_moov+default_base_moof+frag_keyframe+skip_trailer", "-f", "mp4", "pipe:1"]
        let hardware = ["-c:v", "h264_videotoolbox"]
        let software = ["-c:v", "libx264", "-preset", "ultrafast", "-coder", "1", "-8x8dct", "1", "-threads:v", "4"]
        let data: Data
        do {
            data = try process.run(ffmpeg, input + hardware + output, limit: Self.segmentByteLimit, timeout: 35)
        } catch MediaProcess.Failure.exit {
            data = try process.run(ffmpeg, input + software + output, limit: Self.segmentByteLimit, timeout: 35)
        }
        guard data.range(of: Data("moof".utf8)) != nil, data.range(of: Data("mdat".utf8)) != nil else {
            throw MediaPreparationError.conversionFailed
        }
        return data
    }

    func subtitle(_ track: Subtitle, from url: URL, process: MediaProcess) throws -> Data {
        let data = try process.run(ffmpeg, [
            "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file",
            "-f", "matroska", "-copyts", "-start_at_zero", "-i", url.path, "-map", "0:\(track.index)",
            "-c:s", "webvtt", "-f", "webvtt", "pipe:1"
        ], limit: SubtitleTrack.sizeLimit, timeout: 100)
        guard data.starts(with: "WEBVTT".utf8) else { throw MediaPreparationError.conversionFailed }
        return data
    }
}

final class MediaProcess: @unchecked Sendable {
    enum Failure: Error { case launch, signal, exit, tooLarge }

    private let lock = NSLock()
    private var cancelled = false
    private var child: Process?

    func cancel() {
        lock.lock()
        defer { lock.unlock() }
        cancelled = true
        if let child, child.isRunning { child.terminate() }
    }

    func run(_ executable: URL, _ arguments: [String], limit: Int, timeout: TimeInterval) throws -> Data {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = executable; process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = pipe; process.standardError = FileHandle.nullDevice
        try launch(process)
        try? pipe.fileHandleForWriting.close()
        let timer = DispatchWorkItem { [weak self, weak process] in
            guard let self, let process else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            if self.child === process, process.isRunning { process.terminate() }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: timer)
        defer {
            timer.cancel()
            try? pipe.fileHandleForReading.close()
            lock.lock(); child = nil; lock.unlock()
        }
        var data = Data()
        do {
            while let bytes = try pipe.fileHandleForReading.read(upToCount: 65_536), !bytes.isEmpty {
                guard data.count <= limit - bytes.count else { throw Failure.tooLarge }
                data.append(bytes)
            }
        } catch {
            if process.isRunning { process.terminate() }
            try? pipe.fileHandleForReading.close()
            process.waitUntilExit()
            throw error
        }
        process.waitUntilExit()
        lock.lock(); let stopped = cancelled; lock.unlock()
        if stopped { throw CancellationError() }
        guard process.terminationReason == .exit else { throw Failure.signal }
        guard process.terminationStatus == 0 else { throw Failure.exit }
        return data
    }

    private func launch(_ process: Process) throws {
        lock.lock()
        defer { lock.unlock() }
        if cancelled { throw CancellationError() }
        do { try process.run() }
        catch { throw Failure.launch }
        child = process
    }
}
