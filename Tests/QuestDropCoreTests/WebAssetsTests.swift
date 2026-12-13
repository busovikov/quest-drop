import XCTest
@testable import QuestDropCore

final class WebAssetsTests: XCTestCase {
    var directory: URL!
    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for name in WebAssets.filenames {
            let content = name == "index.html"
                ? "<head><script src=\"/hot.js\"></script><script src=\"/app.js\"></script><script src=\"/vr.js\"></script><link href=\"/style.css\"></head><video id=\"video\"></video>"
                : "original-\(name)"
            try Data(content.utf8).write(to: directory.appendingPathComponent(name))
        }
    }
    override func tearDownWithError() throws { try FileManager.default.removeItem(at: directory) }

    func testDefaultStartupUsesBundleBeforeProbingDevelopmentFolder() {
        let store = WebAssets(bundledRoot: directory)
        XCTAssertEqual(store.current.files["app.js"], Data("original-app.js".utf8))
    }

    func testLiveEditPublishesWithoutRecreatingServerStore() throws {
        let store = WebAssets(root: directory)
        let old = store.current.version
        try Data("new-js".utf8).write(to: directory.appendingPathComponent("app.js"), options: .atomic)
        let now = Date()
        XCTAssertEqual(store.refresh(now: now).version, old)
        XCTAssertNotEqual(store.refresh(now: now.addingTimeInterval(1)).version, old)
        XCTAssertEqual(store.data(named: "app.js", version: nil)?.0, Data("new-js".utf8))
        XCTAssertEqual(store.data(named: "app.js", version: old)?.0, Data("original-app.js".utf8))
    }

    func testPartialSaveCannotReplaceWorkingPage() throws {
        let store = WebAssets(root: directory)
        let old = store.current.version
        try Data().write(to: directory.appendingPathComponent("app.js"))
        XCTAssertEqual(store.refresh().version, old)
        try FileManager.default.removeItem(at: directory.appendingPathComponent("hot.js"))
        XCTAssertEqual(store.refresh(now: Date().addingTimeInterval(10)).version, old)
        XCTAssertEqual(store.data(named: "app.js", version: nil)?.0, Data("original-app.js".utf8))
    }

    func testEachEditMustSettleBeforePublication() throws {
        let store = WebAssets(root: directory)
        let old = store.current.version
        let now = Date()
        try Data("candidate-a".utf8).write(to: directory.appendingPathComponent("app.js"))
        XCTAssertEqual(store.refresh(now: now).version, old)
        try Data("candidate-b".utf8).write(to: directory.appendingPathComponent("app.js"))
        XCTAssertEqual(store.refresh(now: now.addingTimeInterval(1)).version, old)
        XCTAssertEqual(store.refresh(now: now.addingTimeInterval(1.3)).version, old)
        XCTAssertNotEqual(store.refresh(now: now.addingTimeInterval(2)).version, old)
    }

    func testHTMLPinsAllScriptsAndStylesToOneGeneration() throws {
        let store = WebAssets(root: directory)
        let version = store.current.version
        let html = String(decoding: try XCTUnwrap(store.data(named: "index.html", version: nil)?.0), as: UTF8.self)
        XCTAssertTrue(html.contains("name=\"questdrop-web-version\" content=\"\(version)\""))
        for file in ["hot.js", "app.js", "vr.js", "style.css"] { XCTAssertTrue(html.contains("/\(file)?v=\(version)")) }
        XCTAssertNil(store.data(named: "app.js", version: "unknown"))
    }

    func testPagePolicyChangeInvalidatesEvenIdenticalWebFiles() {
        let previous = WebAssets(root: directory, pagePolicy: "media-src 'self'")
        let updated = WebAssets(root: directory)
        XCTAssertEqual(previous.current.files, updated.current.files)
        XCTAssertNotEqual(previous.current.version, updated.current.version)
    }
}
