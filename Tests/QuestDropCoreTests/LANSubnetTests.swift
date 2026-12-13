import Darwin
import XCTest
@testable import QuestDropCore

final class LANSubnetTests: XCTestCase {
    func testOnlyPrivatePeersOnTheMacsSubnetAreAllowed() throws {
        var mask = sockaddr_in()
        XCTAssertEqual(inet_pton(AF_INET, "255.255.255.0", &mask.sin_addr), 1)
        let subnet = try XCTUnwrap(LANSubnet(address: "192.168.42.10", netmask: mask))
        XCTAssertTrue(subnet.contains("192.168.42.50"))
        XCTAssertTrue(subnet.contains("::ffff:192.168.42.50"))
        XCTAssertFalse(subnet.contains("192.168.41.50"))
        XCTAssertFalse(subnet.contains("8.8.8.8"))
        XCTAssertFalse(subnet.contains("2001:db8::1"))
        XCTAssertNil(LANSubnet(address: "8.8.8.8", netmask: mask))
        XCTAssertNil(LANSubnet(address: "192.168.42.10", netmask: sockaddr_in()))
    }
}
