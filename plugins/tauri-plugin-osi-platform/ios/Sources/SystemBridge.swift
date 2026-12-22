// Device facts, memory-pressure events, view-controller lookup and On-Demand Resources.

import Foundation
import UIKit

struct SafeAreaInsetsPayload: Encodable {
  let top: Double
  let right: Double
  let bottom: Double
  let left: Double
}

/// Mirrors `NativeSystemInfo` in src/models.rs.
struct NativeSystemInfoPayload: Encodable {
  let deviceClass: String
  let osVersion: String
  let memoryTierMb: UInt64
  let safeAreaInsets: SafeAreaInsetsPayload
  let applePencilSupported: Bool
}

struct OdrPackPayload: Encodable {
  let tag: String
  let ready: Bool
  let mountPath: String?
}

enum BridgeError: LocalizedError {
  case message(String)

  var errorDescription: String? {
    switch self {
    case .message(let text): return text
    }
  }
}

enum UIHelpers {
  /// Foreground key window, falling back to any window of a connected scene.
  static func keyWindow(preferring view: UIView? = nil) -> UIWindow? {
    if let window = view?.window { return window }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let ordered =
      scenes.filter { $0.activationState == .foregroundActive }
      + scenes.filter { $0.activationState != .foregroundActive }
    for scene in ordered {
      if let key = scene.windows.first(where: { $0.isKeyWindow }) { return key }
    }
    return ordered.first?.windows.first
  }

  /// Top-most view controller that is not being dismissed. Works on every Tauri 2.x
  /// (`Invoke.presentingViewController()` only exists from 2.13). Main thread only.
  static func topViewController(from view: UIView? = nil) -> UIViewController? {
    var controller = keyWindow(preferring: view)?.rootViewController
    while let presented = controller?.presentedViewController, !presented.isBeingDismissed {
      controller = presented
    }
    return controller
  }
}

final class SystemBridge {
  private var memoryObserver: NSObjectProtocol?
  /// Live ODR requests; releasing one lets iOS purge its pack.
  private var odrRequests: [String: NSBundleResourceRequest] = [:]
  private let odrLock = NSLock()

  deinit {
    if let observer = memoryObserver { NotificationCenter.default.removeObserver(observer) }
  }

  /// Calls `handler` on every `UIApplication.didReceiveMemoryWarningNotification`; the plugin
  /// forwards it to Rust, which emits the global `osi:memory-warning` event.
  func observeMemoryWarnings(_ handler: @escaping () -> Void) {
    guard memoryObserver == nil else { return }
    memoryObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
    ) { _ in handler() }
  }

  /// Physical RAM rounded down to the tier studios budget against (MB).
  static func memoryTierMb() -> UInt64 {
    let mb = ProcessInfo.processInfo.physicalMemory / (1024 * 1024)
    let tiers: [UInt64] = [16384, 12288, 8192, 6144, 4096, 3072, 2048, 1024]
    // physicalMemory reports slightly less than the marketed size; allow 10% slack.
    return tiers.first(where: { mb >= $0 * 9 / 10 }) ?? mb
  }

  /// Main thread only.
  func systemInfo(view: UIView?) -> NativeSystemInfoPayload {
    let device = UIDevice.current
    let isPad = device.userInterfaceIdiom == .pad
    let insets = UIHelpers.keyWindow(preferring: view)?.safeAreaInsets ?? .zero
    return NativeSystemInfoPayload(
      deviceClass: isPad ? "ipad" : "iphone",
      osVersion: device.systemVersion,
      memoryTierMb: Self.memoryTierMb(),
      safeAreaInsets: SafeAreaInsetsPayload(
        top: Double(insets.top), right: Double(insets.right), bottom: Double(insets.bottom),
        left: Double(insets.left)),
      // Every iPad that runs the host's iOS 16 minimum supports an Apple Pencil model.
      applePencilSupported: isPad)
  }

  private static func mountPath(for request: NSBundleResourceRequest, tag: String) -> String? {
    request.bundle.path(forResource: tag, ofType: nil) ?? request.bundle.resourcePath
  }

  /// Makes an ODR pack available. With `allowDownload == false` (strict offline) only packs
  /// already on the device are used: `conditionallyBeginAccessingResources` never downloads.
  func ensureOdrPack(
    tag: String, allowDownload: Bool, completion: @escaping (Result<OdrPackPayload, Error>) -> Void
  ) {
    odrLock.lock()
    if let live = odrRequests[tag] {
      odrLock.unlock()
      completion(
        .success(OdrPackPayload(tag: tag, ready: true, mountPath: Self.mountPath(for: live, tag: tag))))
      return
    }
    odrLock.unlock()

    let request = NSBundleResourceRequest(tags: [tag])
    request.loadingPriority = NSBundleResourceRequestLoadingPriorityUrgent
    request.conditionallyBeginAccessingResources { [weak self] available in
      guard let self = self else { return }
      if available {
        self.keep(request, tag: tag)
        completion(
          .success(OdrPackPayload(tag: tag, ready: true, mountPath: Self.mountPath(for: request, tag: tag))))
        return
      }
      guard allowDownload else {
        completion(.success(OdrPackPayload(tag: tag, ready: false, mountPath: nil)))
        return
      }
      request.beginAccessingResources { error in
        if let error = error {
          completion(.failure(BridgeError.message("ODR pack \(tag) unavailable: \(error.localizedDescription)")))
          return
        }
        self.keep(request, tag: tag)
        completion(
          .success(OdrPackPayload(tag: tag, ready: true, mountPath: Self.mountPath(for: request, tag: tag))))
      }
    }
  }

  private func keep(_ request: NSBundleResourceRequest, tag: String) {
    odrLock.lock()
    odrRequests[tag] = request
    odrLock.unlock()
  }
}
