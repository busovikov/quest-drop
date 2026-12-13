import Darwin

struct LANSubnet {
    private let network: UInt32
    private let mask: UInt32

    init?(address: String, netmask: sockaddr_in) {
        guard let local = Self.privateAddress(address) else { return nil }
        let mask = UInt32(bigEndian: netmask.sin_addr.s_addr)
        guard mask != 0 else { return nil }
        self.network = local & mask
        self.mask = mask
    }

    func contains(_ peer: String) -> Bool {
        guard let address = Self.privateAddress(peer) else { return false }
        return address & mask == network
    }

    private static func privateAddress(_ text: String) -> UInt32? {
        var address = in_addr()
        // The TLS relay can report an IPv4 peer as an IPv4-mapped IPv6 address.
        let ipv4 = text.hasPrefix("::ffff:") ? String(text.dropFirst(7)) : text
        guard inet_pton(AF_INET, ipv4, &address) == 1 else { return nil }
        let value = UInt32(bigEndian: address.s_addr)
        switch value {
        case 0x0a000000...0x0affffff, 0xac100000...0xac1fffff, 0xc0a80000...0xc0a8ffff,
             0xa9fe0000...0xa9feffff:
            return value
        default:
            return nil
        }
    }
}
