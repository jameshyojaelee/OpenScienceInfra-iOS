// Swift entry point of `tauri-plugin-osi-platform`.
//
// Rust (`src/mobile.rs`) owns validation, the OSI Vault layout and file naming; this plugin only
// does what needs UIKit / AVFoundation and resolves with the shapes in `src/native.rs`.
// Tauri dispatches commands on a background IPC queue, so every UIKit call hops to main and
// every command resolves or rejects exactly once (cancel paths resolve with empty results).

import Foundation
import Tauri
import UIKit
import WebKit

// MARK: - Arguments (keys mirror src/native.rs)

struct PickFilesArgs: Decodable {
  let extensions: [String]
  let multiple: Bool
  let stagingDir: String
}

struct PickFolderArgs: Decodable {
  let purpose: String?
  let stagingDir: String
}

struct AnchorRectArgs: Decodable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct ShareFileArgs: Decodable {
  let path: String
  let mimeType: String
  let anchorRect: AnchorRectArgs?
}

struct ClipboardArgs: Decodable {
  let pdfBase64: String?
  let svgString: String?
  let pngBase64: String?
  let plainText: String?
  let customUti: String?
  let customDataBase64: String?
  let localOnly: Bool?
}

struct CaptureArgs: Decodable {
  let format: String
  let lockExposure: Bool
  let showAlignmentGrid: Bool
  let label: String?
  let outputDir: String
}

struct VideoStartArgs: Decodable {
  let sessionId: String
  let width: Int
  let height: Int
  let fps: Double
  let format: String
  let outputPath: String
}

struct VideoFrameArgs: Decodable {
  let sessionId: String
  let frameIndex: Int
  let rgbaBase64: String
}

struct VideoSessionArgs: Decodable {
  let sessionId: String
}

struct HapticArgs: Decodable {
  let style: String
}

struct OdrArgs: Decodable {
  let tag: String
  let allowDownload: Bool
}

struct OkPayload: Encodable {
  let ok: Bool
}

// MARK: - Plugin

class OsiPlatformPlugin: Plugin {
  private let files = FileBridge()
  private let share = ShareBridge()
  private let clipboard = ClipboardBridge()
  private let camera = CameraBridge()
  private let video = VideoEncoderBridge()
  private let input = InputBridge()
  private let system = SystemBridge()
  private weak var webView: WKWebView?

  override func load(webview: WKWebView) {
    webView = webview
    system.observeMemoryWarnings { [weak self] in
      // Rust re-emits this as the global `osi:memory-warning` event.
      self?.trigger("memoryWarning", data: [:])
    }
    DispatchQueue.main.async { [weak self] in
      // Paint native WKWebView & scrollView obsidian #050608 to eliminate white flashes
      // during Hub <-> Studio navigation and overscroll on iOS/iPadOS.
      let obsidian = UIColor(red: 5.0 / 255.0, green: 6.0 / 255.0, blue: 8.0 / 255.0, alpha: 1.0)
      webview.isOpaque = false
      webview.backgroundColor = obsidian
      webview.scrollView.backgroundColor = obsidian
      webview.scrollView.bounces = false
      webview.scrollView.contentInsetAdjustmentBehavior = .never

      self?.input.attachPencilInteraction(to: webview) { payload in
        var data: JSObject = [:]
        for (key, value) in payload { data[key] = value }
        // Rust re-emits this as the global `osi:pencil-double-tap` event.
        self?.trigger("pencilDoubleTap", data: data)
      }
    }
  }

  /// Parses args, rejecting the invoke on failure.
  private func args<T: Decodable>(_ invoke: Invoke, _ type: T.Type) -> T? {
    do {
      return try invoke.parseArgs(type)
    } catch {
      invoke.reject("invalid arguments for \(invoke.command): \(error)")
      return nil
    }
  }

  /// Runs `body` on the main thread with the top-most view controller to present from.
  private func onMain(_ invoke: Invoke, _ body: @escaping (UIViewController) -> Void) {
    DispatchQueue.main.async { [weak self] in
      guard let presenter = UIHelpers.topViewController(from: self?.webView) else {
        invoke.reject("no view controller is available to present from")
        return
      }
      body(presenter)
    }
  }

  // MARK: System

  @objc public func getSystemInfo(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return invoke.reject("plugin released") }
      invoke.resolve(self.system.systemInfo(view: self.webView))
    }
  }

  @objc public func ensureOdrPack(_ invoke: Invoke) {
    guard let args = args(invoke, OdrArgs.self) else { return }
    system.ensureOdrPack(tag: args.tag, allowDownload: args.allowDownload) { result in
      switch result {
      case .success(let payload): invoke.resolve(payload)
      case .failure(let error): invoke.reject(error.localizedDescription)
      }
    }
  }

  // MARK: Files

  @objc public func pickFiles(_ invoke: Invoke) {
    guard let args = args(invoke, PickFilesArgs.self) else { return }
    guard #available(iOS 14.0, *) else {
      return invoke.reject("the document picker requires iOS 14 or later")
    }
    onMain(invoke) { presenter in
      self.files.pickFiles(
        extensions: args.extensions, multiple: args.multiple,
        stagingDir: URL(fileURLWithPath: args.stagingDir, isDirectory: true), from: presenter
      ) { result in
        switch result {
        case .success(let items): invoke.resolve(StagedFilesPayload(files: items))
        case .failure(let error): invoke.reject(error.localizedDescription)
        }
      }
    }
  }

  @objc public func pickFolder(_ invoke: Invoke) {
    guard let args = args(invoke, PickFolderArgs.self) else { return }
    guard #available(iOS 14.0, *) else {
      return invoke.reject("the folder picker requires iOS 14 or later")
    }
    onMain(invoke) { presenter in
      self.files.pickFolder(
        stagingDir: URL(fileURLWithPath: args.stagingDir, isDirectory: true), from: presenter
      ) { result in
        switch result {
        case .success(let folder): invoke.resolve(StagedFolderPayload(folder: folder))
        case .failure(let error): invoke.reject(error.localizedDescription)
        }
      }
    }
  }

  @objc public func shareFile(_ invoke: Invoke) {
    guard let args = args(invoke, ShareFileArgs.self) else { return }
    onMain(invoke) { presenter in
      let rect = args.anchorRect.map { CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height) }
      self.share.share(
        fileURL: URL(fileURLWithPath: args.path), anchorRect: rect, anchorView: self.webView,
        from: presenter
      ) { shared in
        invoke.resolve(ShareResultPayload(shared: shared))
      }
    }
  }

  // MARK: Clipboard & camera

  @objc public func writeClipboard(_ invoke: Invoke) {
    guard let args = args(invoke, ClipboardArgs.self) else { return }
    let item: [String: Any]
    do {
      item = try ClipboardBridge.makeItem(
        pdfBase64: args.pdfBase64, svgString: args.svgString, pngBase64: args.pngBase64,
        plainText: args.plainText, customUti: args.customUti, customDataBase64: args.customDataBase64)
    } catch {
      return invoke.reject(error.localizedDescription)
    }
    DispatchQueue.main.async {
      self.clipboard.write(item: item, localOnly: args.localOnly ?? false)
      invoke.resolve(OkPayload(ok: true))
    }
  }

  @objc public func captureLabImage(_ invoke: Invoke) {
    guard let args = args(invoke, CaptureArgs.self) else { return }
    let options = CameraCaptureOptions(
      format: args.format, lockExposure: args.lockExposure,
      showAlignmentGrid: args.showAlignmentGrid, label: args.label,
      outputDir: URL(fileURLWithPath: args.outputDir, isDirectory: true))
    onMain(invoke) { presenter in
      self.camera.capture(options: options, from: presenter) { result in
        switch result {
        case .success(let capture): invoke.resolve(CaptureResponsePayload(capture: capture))
        case .failure(let error): invoke.reject(error.localizedDescription)
        }
      }
    }
  }

  // MARK: Video export

  @objc public func videoProbe(_ invoke: Invoke) {
    invoke.resolve(video.probe())
  }

  @objc public func videoStart(_ invoke: Invoke) {
    guard let args = args(invoke, VideoStartArgs.self) else { return }
    do {
      try video.start(
        sessionId: args.sessionId, outputPath: args.outputPath, width: args.width,
        height: args.height, fps: args.fps, format: args.format)
      invoke.resolve(OkPayload(ok: true))
    } catch {
      invoke.reject(error.localizedDescription)
    }
  }

  @objc public func videoPushFrame(_ invoke: Invoke) {
    guard let args = args(invoke, VideoFrameArgs.self) else { return }
    video.pushFrame(
      sessionId: args.sessionId, frameIndex: args.frameIndex, rgbaBase64: args.rgbaBase64
    ) { result in
      switch result {
      case .success: invoke.resolve(OkPayload(ok: true))
      case .failure(let error): invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func videoFinish(_ invoke: Invoke) {
    guard let args = args(invoke, VideoSessionArgs.self) else { return }
    video.finish(sessionId: args.sessionId) { result in
      switch result {
      case .success: invoke.resolve(OkPayload(ok: true))
      case .failure(let error): invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func videoCancel(_ invoke: Invoke) {
    guard let args = args(invoke, VideoSessionArgs.self) else { return }
    video.cancel(sessionId: args.sessionId)
    invoke.resolve(OkPayload(ok: true))
  }

  // MARK: Haptics

  @objc public func triggerHaptic(_ invoke: Invoke) {
    guard let args = args(invoke, HapticArgs.self) else { return }
    DispatchQueue.main.async {
      self.input.trigger(style: args.style)
      invoke.resolve(OkPayload(ok: true))
    }
  }
}

@_cdecl("init_plugin_osi_platform")
func initPlugin() -> Plugin {
  return OsiPlatformPlugin()
}
