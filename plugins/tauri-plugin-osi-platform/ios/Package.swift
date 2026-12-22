// swift-tools-version:5.3
// Swift side of `tauri-plugin-osi-platform`. `tauri-plugin`'s build script (ios_path("ios"))
// compiles this package with `swift build` and links the static product named after the crate.
// `../.tauri/tauri-api` is copied there from the `tauri` crate by that same build script.

import PackageDescription

let package = Package(
  name: "tauri-plugin-osi-platform",
  platforms: [
    .macOS(.v10_13),
    .iOS(.v13),
  ],
  products: [
    .library(
      name: "tauri-plugin-osi-platform",
      type: .static,
      targets: ["tauri-plugin-osi-platform"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-osi-platform",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources",
      linkerSettings: [
        .linkedFramework("AVFoundation"),
        .linkedFramework("Accelerate"),
        .linkedFramework("CoreImage"),
        .linkedFramework("CoreVideo"),
        .linkedFramework("ImageIO"),
        .linkedFramework("UniformTypeIdentifiers"),
      ])
  ]
)
