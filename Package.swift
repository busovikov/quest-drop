// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "QuestDrop",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "QuestDrop", targets: ["QuestDrop"])],
    targets: [
        .target(name: "QuestDropCore", resources: [.copy("Web")]),
        .executableTarget(name: "QuestDrop", dependencies: ["QuestDropCore"]),
        .testTarget(name: "QuestDropCoreTests", dependencies: ["QuestDropCore"])
    ]
)
