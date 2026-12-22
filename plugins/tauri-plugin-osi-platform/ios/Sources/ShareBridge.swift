// UIActivityViewController (Share Sheet) for `save_or_share_file`.

import Foundation
import UIKit

struct ShareResultPayload: Encodable {
  let shared: Bool
}

final class ShareBridge {
  private var activeController: UIActivityViewController?

  /// Main thread only. `anchorRect` is in the webview's coordinate space (CSS pixels); on iPad
  /// the popover points at it, otherwise at the centre of `anchorView` with no arrow.
  /// Calls back exactly once: `true` when the user completed an activity.
  func share(
    fileURL: URL, anchorRect: CGRect?, anchorView: UIView?, from presenter: UIViewController,
    completion: @escaping (Bool) -> Void
  ) {
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
      completion(false)
      return
    }
    let controller = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    var finished = false
    controller.completionWithItemsHandler = { [weak self] _, completed, _, _ in
      guard !finished else { return }
      finished = true
      self?.activeController = nil
      completion(completed)
    }

    // iPad presents the share sheet as a popover, which crashes without a source.
    if let popover = controller.popoverPresentationController {
      let sourceView = anchorView ?? presenter.view!
      popover.sourceView = sourceView
      if let rect = anchorRect, rect.width >= 0, rect.height >= 0, rect.origin.x.isFinite,
        rect.origin.y.isFinite
      {
        popover.sourceRect = rect
        popover.permittedArrowDirections = .any
      } else {
        popover.sourceRect = CGRect(x: sourceView.bounds.midX, y: sourceView.bounds.midY, width: 1, height: 1)
        popover.permittedArrowDirections = []
      }
    }
    activeController = controller
    presenter.present(controller, animated: true)
  }
}
