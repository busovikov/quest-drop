import AVFoundation
import Foundation

public struct VideoFormat: Equatable {
    public let projection: Projection
    public let stereo: Stereo
    public let codec: String?
    public let frameSize: CGSize?
    public let unsupportedLayout: Bool
    private let declaredStereo: Stereo?

    enum Layout<Value> {
        case supported(Value)
        case unsupported

        var value: Value? {
            if case let .supported(value) = self { return value }
            return nil
        }

        var isUnsupported: Bool {
            if case .unsupported = self { return true }
            return false
        }
    }

    struct Metadata {
        var codec: String?
        var size: CGSize?
        var projection: Layout<Projection>?
        var stereo: Layout<Stereo>?
    }

    public static func detect(in url: URL) async -> Self {
        if ["webm", "mkv"].contains(url.pathExtension.lowercased()), let metadata = WebMVideoMetadata.read(url) {
            return inferred(from: url.lastPathComponent, metadata: metadata)
        }
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .video).first else {
            return inferred(from: url.lastPathComponent)
        }
        let format = try? await track.load(.formatDescriptions).first
        let atoms = format.flatMap {
            CMFormatDescriptionGetExtension($0, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms)
        } as? [String: Data] ?? [:]
        let size = try? await track.load(.naturalSize)
        let codec = format.flatMap(codecName)
        if #available(macOS 14, *), atoms["st3d"] == nil, let format,
           CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_HasLeftStereoEyeView) as? Bool == true,
           CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_HasRightStereoEyeView) as? Bool == true {
            return Self(projection: .flat, stereo: .mono, codec: codec, frameSize: size,
                        unsupportedLayout: true, declaredStereo: nil)
        }
        return inferred(from: url.lastPathComponent, atoms: atoms, size: size, codec: codec)
    }

    public static func inferred(from filename: String, atoms: [String: Data] = [:], size: CGSize? = nil,
                                codec: String? = nil) -> Self {
        let projection = atoms["sv3d"].map(sphericalProjection)
        let stereo = atoms["st3d"].map(stereoLayout)
        return inferred(from: filename, metadata: Metadata(codec: codec, size: size, projection: projection, stereo: stereo))
    }

    static func inferred(from filename: String, metadata: Metadata) -> Self {
        if metadata.projection?.isUnsupported == true || metadata.stereo?.isUnsupported == true {
            return Self(projection: .flat, stereo: .mono, codec: metadata.codec,
                        frameSize: metadata.size, unsupportedLayout: true, declaredStereo: nil)
        }
        let name = (filename as NSString).deletingPathExtension
        let tokens = name.components(separatedBy: CharacterSet.alphanumerics.inverted)
        let words = Set(tokens.map { $0.lowercased() })
        let namedProjection: Projection? = !words.isDisjoint(with: ["vr180", "180", "180x180"]) ? .vr180 :
            !words.isDisjoint(with: ["vr360", "360", "360x180"]) ? .vr360 : nil
        let namedStereo: Stereo? = !words.isDisjoint(with: ["sbs", "hsbs", "fsbs", "lr", "leftright"]) ? .sbs :
            !words.isDisjoint(with: ["tb", "ou", "htb", "hou", "fou", "topbottom", "overunder"]) ? .tb :
            words.contains("mono") ? .mono : nil
        let knownStereo = metadata.stereo?.value ?? namedStereo
        let halfPacked = !words.isDisjoint(with: ["hsbs", "htb", "hou", "half"])
        // Some producers attach a capitalized VR suffix to their name.
        // Match the case boundary so an unrelated acronym like DVR stays flat.
        let vrHint = words.contains("vr") || tokens.contains { token in
            token.hasSuffix("VR") && token.dropLast(2).last?.isLowercase == true
        }
        let squarePair = hasSquareEyes(metadata.size, stereo: knownStereo ?? (vrHint ? .sbs : nil))
        let projection = metadata.projection?.value ?? namedProjection
            ?? (!halfPacked && squarePair ? .vr180 : .flat)
        let stereo = knownStereo ?? stereoFromSize(metadata.size, projection: projection)
        return Self(projection: projection, stereo: stereo, codec: metadata.codec,
                    frameSize: metadata.size, unsupportedLayout: false, declaredStereo: knownStereo)
    }

    public func suggestedStereo(for projection: Projection) -> Stereo {
        guard !unsupportedLayout else { return stereo }
        return declaredStereo ?? Self.stereoFromSize(frameSize, projection: projection)
    }

    private static func codecName(_ format: CMFormatDescription) -> String? {
        let code = CMFormatDescriptionGetMediaSubType(format)
        let bytes = [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: code >> $0) }
        guard bytes.allSatisfy({ (0x20...0x7E).contains($0) }) else { return nil }
        let fourCC = String(decoding: bytes, as: UTF8.self)
        switch fourCC {
        case "avc1", "avc3": return "H.264"
        case "hvc1", "hev1": return "HEVC"
        case "av01": return "AV1"
        case "vp09": return "VP9"
        case "mp4v": return "MPEG-4"
        default: return fourCC
        }
    }

    private static func stereoLayout(_ data: Data) -> Layout<Stereo> {
        let payload = child("st3d", in: data) ?? data
        guard payload.count >= 5, payload.first == 0 else { return .unsupported }
        switch payload[payload.startIndex + 4] {
        case 0: return .supported(.mono)
        case 1: return .supported(.tb)
        case 2: return .supported(.sbs)
        default: return .unsupported
        }
    }

    private static func sphericalProjection(_ data: Data) -> Layout<Projection> {
        let payload = child("sv3d", in: data) ?? data
        guard let projection = child("proj", in: payload), let equi = child("equi", in: projection) else {
            return .unsupported
        }
        return equirectangular(equi)
    }

    static func equirectangular(_ data: Data) -> Layout<Projection> {
        // An XR equirect layer supports a centered horizontal span. Leave
        // other crops to the explicit format selector.
        guard data.count >= 20, data.first == 0, uint32(data, 4) == 0, uint32(data, 8) == 0 else {
            return .unsupported
        }
        let left = Double(uint32(data, 12)) / 4_294_967_296
        let right = Double(uint32(data, 16)) / 4_294_967_296
        if left == 0 && right == 0 { return .supported(.vr360) }
        return abs(left - 0.25) < 0.01 && abs(right - 0.25) < 0.01 ? .supported(.vr180) : .unsupported
    }

    /// Full-resolution square eyes are the VR180 layout (for example 8192x4096
    /// LR). Flat stereo movies use wide eyes, so an unlabeled square pair is
    /// treated as a half sphere rather than stretched onto a flat screen.
    private static func hasSquareEyes(_ size: CGSize?, stereo: Stereo?) -> Bool {
        guard let size, size.width > 0, size.height > 0, let stereo, stereo != .mono else { return false }
        let ratio = stereo == .sbs ? size.width / 2 / size.height : size.width / (size.height / 2)
        return abs(ratio - 1) <= 0.08
    }

    private static func stereoFromSize(_ size: CGSize?, projection: Projection) -> Stereo {
        guard projection != .flat, let size, size.width > 0, size.height > 0 else { return .mono }
        let ratio = size.width / size.height
        let mono: CGFloat = projection == .vr180 ? 1 : 2
        if abs(ratio / (2 * mono) - 1) <= 0.08 { return .sbs }
        if abs(ratio / (mono / 2) - 1) <= 0.08 { return .tb }
        return .mono
    }

    private static func uint32(_ data: Data, _ offset: Int) -> UInt32 {
        data.dropFirst(offset).prefix(4).reduce(0) { ($0 << 8) | UInt32($1) }
    }

    private static func child(_ name: String, in data: Data) -> Data? {
        var offset = 0
        while data.count - offset >= 8 {
            let size = Int(uint32(data, offset))
            guard size >= 8, size <= data.count - offset else { return nil }
            let type = data.dropFirst(offset + 4).prefix(4)
            if type.elementsEqual(name.utf8) { return Data(data.dropFirst(offset + 8).prefix(size - 8)) }
            offset += size
        }
        return nil
    }
}
