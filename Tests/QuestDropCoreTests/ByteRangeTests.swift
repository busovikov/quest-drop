import XCTest
@testable import QuestDropCore

final class ByteRangeTests: XCTestCase {
    func testClosedRange() {
        let range = ByteRange.parse("bytes=10-19", size: 100)
        XCTAssertEqual(range?.start, 10); XCTAssertEqual(range?.end, 19); XCTAssertEqual(range?.count, 10)
    }
    func testOpenRangeAndSuffix() {
        XCTAssertEqual(ByteRange.parse("bytes=70-", size: 100)?.count, 30)
        XCTAssertEqual(ByteRange.parse("bytes=-30", size: 100)?.start, 70)
        XCTAssertEqual(ByteRange.parse("bytes=-300", size: 100)?.count, 100)
    }
    func testEndClampsToSize() {
        XCTAssertEqual(ByteRange.parse("bytes=90-1000", size: 100)?.end, 99)
    }
    func testInvalidAndUnsatisfiable() {
        for raw in ["bytes=100-", "bytes=10-9", "bytes=-0", "bytes=-", "bytes=", "bytes=1-2-3",
                    "bytes=a-9", "items=0-1", "bytes=0-1,3-4", "bytes=+1-9", "bytes= 1-9",
                    "bytes=18446744073709551616-", "bytes=0-18446744073709551616"] {
            XCTAssertNil(ByteRange.parse(raw, size: 100), raw)
        }
        XCTAssertNil(ByteRange.parse("bytes=0-", size: 0))
    }
    func testLargeFilesDoNotTruncate() {
        let size: UInt64 = 24_000_000_000
        let range = ByteRange.parse("bytes=23000000000-", size: size)
        XCTAssertEqual(range?.start, 23_000_000_000)
        XCTAssertEqual(range?.count, 1_000_000_000)
    }
}
