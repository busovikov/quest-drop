import XCTest
@testable import QuestDropCore

final class VideoFormatTests: XCTestCase {
    func testDimensionsAloneDoNotMakeAnOrdinaryVideoSpatial() {
        let format = VideoFormat.inferred(from: "clip.mp4", size: CGSize(width: 1920, height: 960))
        XCTAssertEqual(format.projection, .flat)
        XCTAssertEqual(format.stereo, .mono)
    }

    func testExplicitNamesAndSphericalFrameDimensions() {
        let format = VideoFormat.inferred(from: "clip_VR180.mp4", size: CGSize(width: 3840, height: 1920))
        XCTAssertEqual(format.projection, .vr180)
        XCTAssertEqual(format.stereo, .sbs)
        XCTAssertEqual(VideoFormat.inferred(from: "clip-VR360-TB.m4v").stereo, .tb)
    }

    func testUnlabeledStereoWithSquareEyesIsVR180() {
        let pair = VideoFormat.inferred(from: "Studio VR_Scene_4096p_106112_LR.mp4", size: CGSize(width: 8192, height: 4096))
        XCTAssertEqual(pair.projection, .vr180)
        XCTAssertEqual(pair.stereo, .sbs)
        let stacked = VideoFormat.inferred(from: "scene_TB.mp4", size: CGSize(width: 2880, height: 5760))
        XCTAssertEqual(stacked.projection, .vr180)
        XCTAssertEqual(stacked.stereo, .tb)
        let tagged = VideoFormat.inferred(from: "scene.mp4", atoms: ["st3d": Data([0, 0, 0, 0, 2])],
                                          size: CGSize(width: 5760, height: 2880))
        XCTAssertEqual(tagged.projection, .vr180)
    }

    func testProducerVRHintDetectsUnmarkedSquarePair() {
        let size = CGSize(width: 6144, height: 3072)
        for name in ["StudioVR_Scene_3072p.mp4", "scene_VR_3072p.mp4"] {
            let format = VideoFormat.inferred(from: name, size: size)
            XCTAssertEqual(format.projection, .vr180, name)
            XCTAssertEqual(format.stereo, .sbs, name)
        }
        for name in ["DVR_scene.mp4", "StudioVR_scene_mono.mp4"] {
            let format = VideoFormat.inferred(from: name, size: size)
            XCTAssertEqual(format.projection, .flat, name)
            XCTAssertEqual(format.stereo, .mono, name)
        }
        let mono = VideoFormat.inferred(from: "StudioVR_scene.mp4", atoms: ["st3d": Data([0, 0, 0, 0, 0])], size: size)
        XCTAssertEqual(mono.projection, .flat)
        XCTAssertEqual(mono.stereo, .mono)
    }

    func testManualVR180UsesDimensionsWhenStereoIsUndeclared() {
        let size = CGSize(width: 6144, height: 3072)
        let untagged = VideoFormat.inferred(from: "clip.mp4", size: size)
        XCTAssertEqual(untagged.projection, .flat)
        XCTAssertEqual(untagged.suggestedStereo(for: .vr180), .sbs)
        XCTAssertEqual(untagged.suggestedStereo(for: .vr360), .mono)
        let mono = VideoFormat.inferred(from: "clip_mono.mp4", size: size)
        XCTAssertEqual(mono.suggestedStereo(for: .vr180), .mono)
    }

    func testFlatStereoMoviesStayFlat() {
        for (name, width, height) in [("movie.3D.SBS.mp4", 3840.0, 1080.0), ("movie.HSBS.mp4", 1920, 1080),
                                      ("movie.Half-SBS.mp4", 2160, 1080), ("movie.TB.mp4", 1920, 2160),
                                      ("square.mp4", 4096, 4096)] {
            let format = VideoFormat.inferred(from: name, size: CGSize(width: width, height: height))
            XCTAssertEqual(format.projection, .flat, name)
        }
        let explicit = VideoFormat.inferred(from: "clip_VR360_LR.mp4", size: CGSize(width: 8192, height: 4096))
        XCTAssertEqual(explicit.projection, .vr360)
    }

    func testEmbeddedProjectionAndStereoTakePrecedenceOverName() {
        let equi = box("equi", Data(repeating: 0, count: 20))
        let metadata = ["sv3d": box("proj", equi), "st3d": Data([0, 0, 0, 0, 1])]
        let format = VideoFormat.inferred(from: "clip-VR180-SBS.mp4", atoms: metadata)
        XCTAssertEqual(format.projection, .vr360)
        XCTAssertEqual(format.stereo, .tb)
    }

    func testExplicitUnsupportedProjectionIsNotGuessedFromFilename() {
        let metadata = ["sv3d": box("proj", box("mshp", Data()))]
        let format = VideoFormat.inferred(from: "clip-VR180-SBS.mp4", atoms: metadata)
        XCTAssertTrue(format.unsupportedLayout)
        XCTAssertEqual(format.projection, .flat)
        XCTAssertEqual(format.stereo, .mono)
    }

    func testWebMMetadataReadsVideoCodecSizeProjectionAndStereo() throws {
        let projection = ebml([0x76, 0x70], ebml([0x76, 0x71], Data([1])))
        let size = ebml([0xB0], Data([0x0F, 0x00])) + ebml([0xBA], Data([0x07, 0x80]))
        let video = ebml([0xE0], size + projection + ebml([0x53, 0xB8], Data([1])))
        let track = ebml([0xAE], ebml([0x83], Data([1])) + ebml([0x86], Data("V_VP9".utf8)) + video)
        let tracks = ebml([0x16, 0x54, 0xAE, 0x6B], track)
        let segment = Data([0x18, 0x53, 0x80, 0x67, 0xFF]) + tracks
        let metadata = try XCTUnwrap(WebMVideoMetadata.parse(segment))
        let format = VideoFormat.inferred(from: "wrong-VR180-TB.webm", metadata: metadata)
        XCTAssertEqual(format.codec, "VP9")
        XCTAssertEqual(format.frameSize, CGSize(width: 3840, height: 1920))
        XCTAssertEqual(format.projection, .vr360)
        XCTAssertEqual(format.stereo, .sbs)
        XCTAssertNil(WebMVideoMetadata.parse(Data(segment.dropLast())))
    }

    private func ebml(_ id: [UInt8], _ payload: Data) -> Data {
        Data(id + [UInt8(payload.count) | 0x80]) + payload
    }

    private func box(_ type: String, _ payload: Data) -> Data {
        var size = UInt32(8 + payload.count).bigEndian
        return withUnsafeBytes(of: &size) { Data($0) } + Data(type.utf8) + payload
    }
}
