import Foundation

enum WebMVideoMetadata {
    static func read(_ url: URL) -> VideoFormat.Metadata? {
        guard let file = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? file.close() }
        guard let prefix = try? file.read(upToCount: 256 * 1024) else { return nil }
        return parse(prefix)
    }

    static func parse(_ data: Data) -> VideoFormat.Metadata? {
        let bytes = [UInt8](data)
        guard let segment = children(of: 0..<bytes.count, in: bytes, allowPartialSegment: true)
                .first(where: { $0.id == 0x18538067 }),
              let tracks = children(of: segment.payload, in: bytes).first(where: { $0.id == 0x1654AE6B }) else { return nil }

        for entry in children(of: tracks.payload, in: bytes) where entry.id == 0xAE {
            let fields = children(of: entry.payload, in: bytes)
            guard integer(0x83, in: fields, bytes: bytes) == 1,
                  let video = fields.first(where: { $0.id == 0xE0 }) else { continue }
            let settings = children(of: video.payload, in: bytes)
            var metadata = VideoFormat.Metadata()
            if let codec = fields.first(where: { $0.id == 0x86 }), codec.payload.count <= 32 {
                let codecID = String(bytes: bytes[codec.payload], encoding: .ascii)
                metadata.codec = ["V_VP8": "VP8", "V_VP9": "VP9", "V_AV1": "AV1",
                                  "V_MPEG4/ISO/AVC": "H.264", "V_MPEGH/ISO/HEVC": "HEVC"][codecID ?? ""]
            }
            if let width = integer(0xB0, in: settings, bytes: bytes),
               let height = integer(0xBA, in: settings, bytes: bytes),
               (1...65536).contains(width), (1...65536).contains(height) {
                metadata.size = CGSize(width: Int(width), height: Int(height))
            }
            if let mode = integer(0x53B8, in: settings, bytes: bytes) {
                switch mode {
                case 0: metadata.stereo = .supported(.mono)
                case 1: metadata.stereo = .supported(.sbs)
                case 3: metadata.stereo = .supported(.tb)
                default: metadata.stereo = .unsupported
                }
            }
            if let projection = settings.first(where: { $0.id == 0x7670 }) {
                let fields = children(of: projection.payload, in: bytes)
                switch integer(0x7671, in: fields, bytes: bytes) ?? 0 {
                case 0: metadata.projection = .supported(.flat)
                case 1:
                    let bounds = fields.first(where: { $0.id == 0x7672 })
                    metadata.projection = bounds.map { VideoFormat.equirectangular(Data(bytes[$0.payload])) } ?? .supported(.vr360)
                default: metadata.projection = .unsupported
                }
            }
            return metadata
        }
        return nil
    }

    private struct Element {
        let id: UInt64
        let payload: Range<Int>
    }

    private static func integer(_ id: UInt64, in elements: [Element], bytes: [UInt8]) -> UInt64? {
        guard let element = elements.first(where: { $0.id == id }), element.payload.count <= 8 else { return nil }
        return bytes[element.payload].reduce(0) { ($0 << 8) | UInt64($1) }
    }

    private static func children(of range: Range<Int>, in bytes: [UInt8], allowPartialSegment: Bool = false) -> [Element] {
        var elements: [Element] = []
        var offset = range.lowerBound
        while let id = variableInteger(in: bytes, offset: &offset, end: range.upperBound, maxLength: 4, isID: true),
              let length = variableInteger(in: bytes, offset: &offset, end: range.upperBound, maxLength: 8) {
            let remaining = range.upperBound - offset
            if length > UInt64(remaining) {
                // Tracks are near the header. The Segment itself may span the entire file or have no stored size.
                if allowPartialSegment && id == 0x18538067 {
                    elements.append(Element(id: id, payload: offset..<range.upperBound))
                }
                break
            }
            let end = offset + Int(length)
            elements.append(Element(id: id, payload: offset..<end))
            offset = end
        }
        return elements
    }

    private static func variableInteger(in bytes: [UInt8], offset: inout Int, end: Int,
                                        maxLength: Int, isID: Bool = false) -> UInt64? {
        guard offset < end else { return nil }
        let first = bytes[offset]
        let length = first.leadingZeroBitCount + 1
        guard length <= maxLength, length <= end - offset else { return nil }
        let marker = UInt8(1) << (8 - length)
        let initial = isID ? first : first & (marker - 1)
        let value = bytes[(offset + 1)..<(offset + length)].reduce(UInt64(initial)) { ($0 << 8) | UInt64($1) }
        offset += length
        if !isID && value == (UInt64(1) << (7 * length)) - 1 { return UInt64.max }
        return value
    }
}
