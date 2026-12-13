import CoreImage
import Foundation

public enum ConnectionQRCode {
    private static let context = CIContext()

    public static func publicAddress(for trustedURL: String) -> String? {
        guard let url = URL(string: trustedURL), url.scheme == "https", let host = url.host else { return nil }
        let components = host.split(separator: ".")
        if components.count == 3, components[1] == "pc-quest", components[2] == "stream",
           components[0].range(of: #"^mac-[a-hj-np-z2-9]{6}$"#, options: .regularExpression) != nil {
            return "https://pc-quest.stream/drop/\(components[0].dropFirst(4).uppercased())"
        }
        return trustedURL
    }

    public static func png(for address: String) -> Data? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(address.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let image = filter.outputImage else { return nil }
        let extent = image.extent.insetBy(dx: -4, dy: -4)
        let white = CIImage(color: .white).cropped(to: extent)
        let padded = image.composited(over: white).transformed(by: .init(translationX: -extent.minX, y: -extent.minY))
        return context.pngRepresentation(of: padded.transformed(by: .init(scaleX: 8, y: 8)),
                                         format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
    }
}
