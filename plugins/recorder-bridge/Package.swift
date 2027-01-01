// swift-tools-version: 5.9
import PackageDescription

// The package and product must both be called "RecorderBridge": the Capacitor CLI derives that name from the
// npm package name (recorder-bridge) when it writes ios/App/CapApp-SPM/Package.swift.
let package = Package(
    name: "RecorderBridge",
    platforms: [.iOS(.v15)],
    products: [
        .library(
            name: "RecorderBridge",
            targets: ["RecorderBridgePlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        .target(
            name: "RecorderBridgePlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm")
            ],
            path: "ios/Sources/RecorderBridgePlugin")
    ]
)
