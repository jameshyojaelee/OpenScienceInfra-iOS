// UIDocumentPickerViewController import for `pick_files` / `pick_folder`.
//
// Files are opened in place (not `asCopy`), read inside a security-scoped access window with a
// coordinated read (so iCloud placeholders download first), and copied into the hidden staging
// directory Rust created inside the OSI Vault. Rust then moves them to their studio folder.
// A copy is used instead of a stored bookmark so the vault stays self-contained and
// Files.app-visible even after the source is moved, deleted or its provider goes offline.

import Foundation
import UIKit
import UniformTypeIdentifiers

/// Mirrors `StagedItem` in src/native.rs.
struct StagedItemPayload: Encodable {
  let path: String
  let name: String
  let isDirectory: Bool
}

struct StagedFilesPayload: Encodable {
  let files: [StagedItemPayload]
}

struct StagedFolderPayload: Encodable {
  let folder: StagedItemPayload?
}

final class FileBridge: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  // Held strongly until the picker calls back (UIKit keeps the delegate weak).
  private var completion: ((Result<[URL], Error>) -> Void)?
  private var activePicker: UIDocumentPickerViewController?

  @available(iOS 14.0, *)
  static func contentTypes(for extensions: [String]) -> [UTType] {
    let types = extensions.compactMap { UTType(filenameExtension: $0) }
    // Extensions without a registered type (e.g. `ab1`, `fcs` on some systems) only yield
    // dynamic types, which providers may not match: fall back to "any item" rather than
    // making the user's file unselectable.
    if types.isEmpty || types.contains(where: { $0.isDynamic }) {
      return [.item]
    }
    return types
  }

  /// Main thread only. Calls back on a background queue with staged copies (empty on cancel).
  @available(iOS 14.0, *)
  func pickFiles(
    extensions: [String], multiple: Bool, stagingDir: URL, from presenter: UIViewController,
    completion: @escaping (Result<[StagedItemPayload], Error>) -> Void
  ) {
    let picker = UIDocumentPickerViewController(
      forOpeningContentTypes: Self.contentTypes(for: extensions), asCopy: false)
    picker.allowsMultipleSelection = multiple
    present(picker, from: presenter) { result in
      switch result {
      case .failure(let error):
        completion(.failure(error))
      case .success(let urls):
        DispatchQueue.global(qos: .userInitiated).async {
          do {
            completion(.success(try urls.map { try Self.copyIntoStaging($0, stagingDir: stagingDir) }))
          } catch {
            completion(.failure(error))
          }
        }
      }
    }
  }

  /// Main thread only. Calls back with the staged folder, or `nil` on cancel.
  @available(iOS 14.0, *)
  func pickFolder(
    stagingDir: URL, from presenter: UIViewController,
    completion: @escaping (Result<StagedItemPayload?, Error>) -> Void
  ) {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
    picker.allowsMultipleSelection = false
    present(picker, from: presenter) { result in
      switch result {
      case .failure(let error):
        completion(.failure(error))
      case .success(let urls):
        guard let url = urls.first else {
          completion(.success(nil))
          return
        }
        DispatchQueue.global(qos: .userInitiated).async {
          do {
            completion(.success(try Self.copyIntoStaging(url, stagingDir: stagingDir)))
          } catch {
            completion(.failure(error))
          }
        }
      }
    }
  }

  private func present(
    _ picker: UIDocumentPickerViewController, from presenter: UIViewController,
    completion: @escaping (Result<[URL], Error>) -> Void
  ) {
    guard self.completion == nil else {
      completion(.failure(BridgeError.message("a document picker is already open")))
      return
    }
    self.completion = completion
    self.activePicker = picker
    picker.delegate = self
    picker.modalPresentationStyle = .formSheet
    // A swipe-down on the sheet may bypass documentPickerWasCancelled; treat it as cancel too,
    // otherwise the command never resolves and the next pick reports "already open".
    picker.presentationController?.delegate = self
    presenter.present(picker, animated: true)
  }

  private func finish(_ result: Result<[URL], Error>) {
    let callback = completion
    completion = nil
    activePicker = nil
    callback?(result)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(.success(urls))
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(.success([]))
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(.success([]))  // no-op if a delegate callback already finished
  }

  /// Copies one picked URL (file or directory) into `<stagingDir>/<uuid>/<name>` under a
  /// security-scoped, coordinated read.
  static func copyIntoStaging(_ url: URL, stagingDir: URL) throws -> StagedItemPayload {
    let scoped = url.startAccessingSecurityScopedResource()
    defer {
      if scoped { url.stopAccessingSecurityScopedResource() }
    }
    let bucket = stagingDir.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: bucket, withIntermediateDirectories: true)
    let name = url.lastPathComponent
    let destination = bucket.appendingPathComponent(name)

    var coordinationError: NSError?
    var copyError: Error?
    var isDirectory = false
    NSFileCoordinator(filePresenter: nil).coordinate(
      readingItemAt: url, options: [.withoutChanges], error: &coordinationError
    ) { readURL in
      do {
        isDirectory = (try readURL.resourceValues(forKeys: [.isDirectoryKey])).isDirectory ?? false
        try FileManager.default.copyItem(at: readURL, to: destination)
      } catch {
        copyError = error
      }
    }
    if let error = coordinationError ?? copyError {
      throw BridgeError.message("could not import \(name): \(error.localizedDescription)")
    }
    return StagedItemPayload(path: destination.path, name: name, isDirectory: isDirectory)
  }
}
