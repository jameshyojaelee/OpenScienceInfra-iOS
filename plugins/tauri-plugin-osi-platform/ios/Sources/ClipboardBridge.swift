// UIPasteboard multi-representation copy for `write_clipboard_multi_uti`.
//
// All representations go into ONE pasteboard item, so a paste target picks the richest type it
// understands: Keynote/Pages take PDF, Illustrator/Figma-like apps SVG, Notes/Photos PNG,
// plain text fields the UTF-8 text, and OSI studios their custom studio UTI.

import Foundation
import UIKit

enum PasteboardTypes {
  static let pdf = "com.adobe.pdf"
  static let svg = "public.svg-image"
  static let png = "public.png"
  static let utf8Text = "public.utf8-plain-text"
}

final class ClipboardBridge {
  /// Builds the single pasteboard item. Rust has validated base64 and the custom UTI.
  static func makeItem(
    pdfBase64: String?, svgString: String?, pngBase64: String?, plainText: String?,
    customUti: String?, customDataBase64: String?
  ) throws -> [String: Any] {
    var item: [String: Any] = [:]
    func decode(_ value: String?, _ field: String) throws -> Data? {
      guard let value = value else { return nil }
      guard let data = Data(base64Encoded: value) else {
        throw BridgeError.message("\(field) is not valid base64")
      }
      return data
    }
    if let pdf = try decode(pdfBase64, "pdfBase64") { item[PasteboardTypes.pdf] = pdf }
    if let svg = svgString { item[PasteboardTypes.svg] = Data(svg.utf8) }
    if let png = try decode(pngBase64, "pngBase64") { item[PasteboardTypes.png] = png }
    if let text = plainText { item[PasteboardTypes.utf8Text] = text }
    if let uti = customUti, let data = try decode(customDataBase64, "customDataBase64") {
      item[uti] = data
    }
    guard !item.isEmpty else { throw BridgeError.message("clipboard payload is empty") }
    return item
  }

  /// Replaces the general pasteboard contents with one multi-UTI item. Main thread only.
  /// When `localOnly` is true (Strict Offline Mode), prevents Universal Clipboard / Handoff sync.
  func write(item: [String: Any], localOnly: Bool = false) {
    var options: [UIPasteboard.OptionsKey: Any] = [:]
    if localOnly {
      options[.localOnly] = true
    }
    UIPasteboard.general.setItems([item], options: options)
  }
}
