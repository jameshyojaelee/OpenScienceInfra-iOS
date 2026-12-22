// Apple Pencil double-tap (UIPencilInteraction) and haptic feedback generators.

import Foundation
import UIKit

final class InputBridge: NSObject, UIPencilInteractionDelegate {
  private var pencilInteraction: UIPencilInteraction?
  private var onDoubleTap: (([String: String]) -> Void)?
  private var impactGenerators: [UIImpactFeedbackGenerator.FeedbackStyle: UIImpactFeedbackGenerator] = [:]
  private lazy var notificationGenerator = UINotificationFeedbackGenerator()
  private lazy var selectionGenerator = UISelectionFeedbackGenerator()

  /// Main thread only. Attaches one pencil interaction to the studio webview.
  func attachPencilInteraction(to view: UIView, onDoubleTap: @escaping ([String: String]) -> Void) {
    self.onDoubleTap = onDoubleTap
    if let existing = pencilInteraction {
      existing.view?.removeInteraction(existing)
    }
    let interaction = UIPencilInteraction()
    interaction.delegate = self
    view.addInteraction(interaction)
    pencilInteraction = interaction
  }

  private static func preferredActionName() -> String {
    switch UIPencilInteraction.preferredTapAction {
    case .ignore: return "ignore"
    case .switchEraser: return "switchEraser"
    case .switchPrevious: return "switchPrevious"
    case .showColorPalette: return "showColorPalette"
    default:
      if #available(iOS 16.0, *) {
        if UIPencilInteraction.preferredTapAction == .showInkAttributes { return "showInkAttributes" }
      }
      return "unknown"
    }
  }

  // iOS 12.1 - 17.4 (and later systems when the newer method below is not called).
  func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
    onDoubleTap?(["preferredAction": Self.preferredActionName()])
  }

  @available(iOS 17.5, *)
  func pencilInteraction(
    _ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap
  ) {
    onDoubleTap?(["preferredAction": Self.preferredActionName()])
  }

  /// Main thread only. `light` | `medium` | `heavy` | `selection` | `success` | `warning`.
  func trigger(style: String) {
    switch style {
    case "selection":
      selectionGenerator.prepare()
      selectionGenerator.selectionChanged()
    case "success":
      notificationGenerator.prepare()
      notificationGenerator.notificationOccurred(.success)
    case "warning":
      notificationGenerator.prepare()
      notificationGenerator.notificationOccurred(.warning)
    default:
      let impact: UIImpactFeedbackGenerator.FeedbackStyle
      switch style {
      case "medium": impact = .medium
      case "heavy": impact = .heavy
      default: impact = .light
      }
      let generator = impactGenerators[impact] ?? UIImpactFeedbackGenerator(style: impact)
      impactGenerators[impact] = generator
      generator.prepare()
      generator.impactOccurred()
    }
  }
}
