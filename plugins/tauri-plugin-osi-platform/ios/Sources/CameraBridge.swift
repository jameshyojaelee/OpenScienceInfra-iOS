// Lossless lab-image capture for `capture_lab_image` (gels, blots, plates).
//
// Full-screen AVCaptureSession + AVCapturePhotoOutput controller with a 3x3 alignment grid,
// centre crosshair and an AE/AWB lock toggle. Output:
// * `dng`  - RAW sensor data (Apple ProRAW when supported, otherwise Bayer RAW) as DNG.
// * `tiff` / `png` - when the camera offers RAW, the RAW frame is developed with CIRAWFilter and
//   written as 16-bit-per-channel uncompressed TIFF / PNG; otherwise an uncompressed 8-bit BGRA
//   frame is written.
// The result reports the format and bit depth actually written, never just the request.

import AVFoundation
import CoreImage
import CryptoKit
import Foundation
import ImageIO
import UIKit

/// Mirrors `CapturedImage` in src/native.rs.
struct CapturedImagePayload: Encodable {
  let path: String
  let width: UInt32
  let height: UInt32
  let bitDepth: UInt32
  let format: String
  let sha256: String
}

struct CaptureResponsePayload: Encodable {
  let capture: CapturedImagePayload?
}

struct CameraCaptureOptions {
  let format: String
  let lockExposure: Bool
  let showAlignmentGrid: Bool
  let label: String?
  let outputDir: URL
}

final class CameraBridge {
  private var active: UIViewController?

  /// Main thread only. Calls back once on the main thread: `nil` when the user cancels.
  func capture(
    options: CameraCaptureOptions, from presenter: UIViewController,
    completion: @escaping (Result<CapturedImagePayload?, Error>) -> Void
  ) {
    guard #available(iOS 15.0, *) else {
      completion(.failure(BridgeError.message("lab image capture requires iOS 15 or later")))
      return
    }
    guard active == nil else {
      completion(.failure(BridgeError.message("the lab camera is already open")))
      return
    }
    let present = { [weak self] in
      guard let self = self else { return }
      let controller = CameraCaptureViewController(options: options) { [weak self] result in
        self?.active = nil
        completion(result)
      }
      self.active = controller
      presenter.present(controller, animated: true)
    }
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      present()
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async {
          if granted {
            present()
          } else {
            completion(.failure(BridgeError.message("camera access was denied")))
          }
        }
      }
    default:
      completion(
        .failure(
          BridgeError.message("camera access is denied; enable it in Settings for this app")))
    }
  }
}

@available(iOS 15.0, *)
final class CameraCaptureViewController: UIViewController, AVCapturePhotoCaptureDelegate {
  private let options: CameraCaptureOptions
  private var completion: ((Result<CapturedImagePayload?, Error>) -> Void)?
  private let session = AVCaptureSession()
  private let sessionQueue = DispatchQueue(label: "osi.lab-camera.session")
  private let photoOutput = AVCapturePhotoOutput()
  private var device: AVCaptureDevice?
  private var rawPixelFormat: OSType?
  private var previewLayer: AVCaptureVideoPreviewLayer?
  private let gridLayer = CAShapeLayer()
  private let shutterButton = UIButton(type: .system)
  private let lockButton = UIButton(type: .system)
  private let gridButton = UIButton(type: .system)
  private let statusLabel = UILabel()
  private var exposureLocked = false
  private var sessionStarted = false

  init(
    options: CameraCaptureOptions,
    completion: @escaping (Result<CapturedImagePayload?, Error>) -> Void
  ) {
    self.options = options
    self.completion = completion
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .fullScreen  // no swipe-to-dismiss: every exit goes through finish()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  // MARK: - Lifecycle

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    let preview = AVCaptureVideoPreviewLayer(session: session)
    preview.videoGravity = .resizeAspect
    view.layer.addSublayer(preview)
    previewLayer = preview

    gridLayer.strokeColor = UIColor.white.withAlphaComponent(0.6).cgColor
    gridLayer.fillColor = UIColor.clear.cgColor
    gridLayer.lineWidth = 1
    gridLayer.isHidden = !options.showAlignmentGrid
    view.layer.addSublayer(gridLayer)

    configureControls()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // Configure once the presentation has finished, so an early failure (no camera, e.g. the
    // Simulator) can dismiss cleanly instead of racing the presentation animation.
    guard !sessionStarted else { return }
    sessionStarted = true
    sessionQueue.async { [weak self] in self?.configureSession() }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    previewLayer?.frame = view.bounds
    applyInterfaceOrientation()
    updateGridPath()
  }

  override func viewWillTransition(
    to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { _ in
      self.applyInterfaceOrientation()
      self.updateGridPath()
    }
  }

  // MARK: - Orientation

  /// Rotation of the back camera's landscape sensor for the current interface orientation.
  private func currentRotation() -> (angle: CGFloat, legacy: AVCaptureVideoOrientation) {
    switch view.window?.windowScene?.interfaceOrientation ?? .portrait {
    case .landscapeRight: return (0, .landscapeRight)
    case .landscapeLeft: return (180, .landscapeLeft)
    case .portraitUpsideDown: return (270, .portraitUpsideDown)
    default: return (90, .portrait)
    }
  }

  private static func apply(
    _ rotation: (angle: CGFloat, legacy: AVCaptureVideoOrientation), to connection: AVCaptureConnection?
  ) {
    guard let connection = connection else { return }
    if #available(iOS 17.0, *) {
      if connection.isVideoRotationAngleSupported(rotation.angle) {
        connection.videoRotationAngle = rotation.angle
      }
    } else if connection.isVideoOrientationSupported {
      connection.videoOrientation = rotation.legacy
    }
  }

  /// Keeps the preview upright and tags captures with the orientation the user sees
  /// (iPad is commonly used in landscape on a copy stand). Main thread only.
  private func applyInterfaceOrientation() {
    let rotation = currentRotation()
    Self.apply(rotation, to: previewLayer?.connection)
    sessionQueue.async { [photoOutput] in
      Self.apply(rotation, to: photoOutput.connection(with: .video))
    }
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    sessionQueue.async { [session] in
      if session.isRunning { session.stopRunning() }
    }
  }

  // MARK: - UI

  private func configureControls() {
    func style(_ button: UIButton, _ title: String) {
      var config = UIButton.Configuration.filled()
      config.title = title
      config.baseForegroundColor = .white
      config.baseBackgroundColor = UIColor.black.withAlphaComponent(0.45)
      config.cornerStyle = .medium
      config.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14)
      button.configuration = config
      button.translatesAutoresizingMaskIntoConstraints = false
    }
    let cancel = UIButton(type: .system)
    style(cancel, "Cancel")
    cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    style(gridButton, "Grid")
    gridButton.addTarget(self, action: #selector(gridTapped), for: .touchUpInside)
    style(lockButton, "AE/AWB Auto")
    lockButton.addTarget(self, action: #selector(lockTapped), for: .touchUpInside)

    shutterButton.translatesAutoresizingMaskIntoConstraints = false
    shutterButton.backgroundColor = .white
    shutterButton.layer.cornerRadius = 36
    shutterButton.layer.borderWidth = 4
    shutterButton.layer.borderColor = UIColor.lightGray.cgColor
    shutterButton.accessibilityLabel = "Capture"
    shutterButton.isEnabled = false
    shutterButton.addTarget(self, action: #selector(shutterTapped), for: .touchUpInside)

    statusLabel.translatesAutoresizingMaskIntoConstraints = false
    statusLabel.textColor = .white
    statusLabel.font = .monospacedSystemFont(ofSize: 13, weight: .medium)
    statusLabel.text = "Starting camera…"

    let bar = UIStackView(arrangedSubviews: [cancel, gridButton, lockButton])
    bar.axis = .horizontal
    bar.spacing = 12
    bar.translatesAutoresizingMaskIntoConstraints = false
    for sub in [bar, shutterButton, statusLabel] as [UIView] { view.addSubview(sub) }
    let guide = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: guide.topAnchor, constant: 12),
      bar.centerXAnchor.constraint(equalTo: guide.centerXAnchor),
      statusLabel.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 8),
      statusLabel.centerXAnchor.constraint(equalTo: guide.centerXAnchor),
      shutterButton.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -20),
      shutterButton.centerXAnchor.constraint(equalTo: guide.centerXAnchor),
      shutterButton.widthAnchor.constraint(equalToConstant: 72),
      shutterButton.heightAnchor.constraint(equalToConstant: 72),
    ])
  }

  /// Rule-of-thirds grid plus a centre crosshair, drawn over the visible video rect.
  private func updateGridPath() {
    let rect = previewLayer?.layerRectConverted(fromMetadataOutputRect: CGRect(x: 0, y: 0, width: 1, height: 1))
      ?? view.bounds
    let path = UIBezierPath()
    for i in 1...2 {
      let x = rect.minX + rect.width * CGFloat(i) / 3
      let y = rect.minY + rect.height * CGFloat(i) / 3
      path.move(to: CGPoint(x: x, y: rect.minY))
      path.addLine(to: CGPoint(x: x, y: rect.maxY))
      path.move(to: CGPoint(x: rect.minX, y: y))
      path.addLine(to: CGPoint(x: rect.maxX, y: y))
    }
    let c = CGPoint(x: rect.midX, y: rect.midY)
    path.move(to: CGPoint(x: c.x - 14, y: c.y))
    path.addLine(to: CGPoint(x: c.x + 14, y: c.y))
    path.move(to: CGPoint(x: c.x, y: c.y - 14))
    path.addLine(to: CGPoint(x: c.x, y: c.y + 14))
    gridLayer.frame = view.bounds
    gridLayer.path = path.cgPath
  }

  @objc private func cancelTapped() { finish(.success(nil)) }

  @objc private func gridTapped() { gridLayer.isHidden.toggle() }

  @objc private func lockTapped() { setExposureLocked(!exposureLocked) }

  @objc private func shutterTapped() {
    shutterButton.isEnabled = false
    statusLabel.text = "Capturing…"
    sessionQueue.async { [weak self] in self?.capturePhoto() }
  }

  // MARK: - Session

  private func configureSession() {
    session.beginConfiguration()
    session.sessionPreset = .photo
    guard
      let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
        ?? AVCaptureDevice.default(for: .video),
      let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input),
      session.canAddOutput(photoOutput)
    else {
      session.commitConfiguration()
      DispatchQueue.main.async {
        self.finish(.failure(BridgeError.message("no usable camera on this device")))
      }
      return
    }
    session.addInput(input)
    session.addOutput(photoOutput)
    self.device = device
    photoOutput.maxPhotoQualityPrioritization = .quality
    if photoOutput.isAppleProRAWSupported {
      photoOutput.isAppleProRAWEnabled = true
    }
    session.commitConfiguration()
    // RAW formats are only reported once the output is attached and configured.
    let rawTypes = photoOutput.availableRawPhotoPixelFormatTypes
    rawPixelFormat =
      rawTypes.first(where: {
        photoOutput.isAppleProRAWEnabled && AVCapturePhotoOutput.isAppleProRAWPixelFormat($0)
      }) ?? rawTypes.first(where: { AVCapturePhotoOutput.isBayerRAWPixelFormat($0) })
    session.startRunning()

    let mode: String
    switch (options.format, rawPixelFormat != nil) {
    case ("dng", true): mode = photoOutput.isAppleProRAWEnabled ? "ProRAW DNG" : "Bayer RAW DNG"
    case ("dng", false): mode = "RAW unavailable - 8-bit TIFF"
    case (let f, true): mode = "16-bit \(f.uppercased()) from RAW"
    case (let f, false): mode = "8-bit \(f.uppercased())"
    }
    DispatchQueue.main.async {
      self.statusLabel.text = mode
      self.shutterButton.isEnabled = true
      self.applyInterfaceOrientation()
      self.updateGridPath()
      if self.options.lockExposure {
        // Let auto exposure / white balance settle on the subject before freezing them.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { self.setExposureLocked(true) }
      }
    }
  }

  private func setExposureLocked(_ locked: Bool) {
    sessionQueue.async { [weak self] in
      guard let self = self, let device = self.device else { return }
      do {
        try device.lockForConfiguration()
        if locked {
          if device.isExposureModeSupported(.locked) { device.exposureMode = .locked }
          if device.isWhiteBalanceModeSupported(.locked) { device.whiteBalanceMode = .locked }
          if device.isFocusModeSupported(.locked) { device.focusMode = .locked }
        } else {
          if device.isExposureModeSupported(.continuousAutoExposure) {
            device.exposureMode = .continuousAutoExposure
          }
          if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
            device.whiteBalanceMode = .continuousAutoWhiteBalance
          }
          if device.isFocusModeSupported(.continuousAutoFocus) { device.focusMode = .continuousAutoFocus }
        }
        device.unlockForConfiguration()
        DispatchQueue.main.async {
          self.exposureLocked = locked
          self.lockButton.configuration?.title = locked ? "AE/AWB Locked" : "AE/AWB Auto"
        }
      } catch {
        DispatchQueue.main.async { self.statusLabel.text = "Exposure lock failed" }
      }
    }
  }

  private func capturePhoto() {
    let settings: AVCapturePhotoSettings
    if let raw = rawPixelFormat {
      settings = AVCapturePhotoSettings(rawPixelFormatType: raw)
    } else if photoOutput.availablePhotoPixelFormatTypes.contains(kCVPixelFormatType_32BGRA) {
      settings = AVCapturePhotoSettings(format: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
      ])
    } else {
      settings = AVCapturePhotoSettings()
    }
    if let raw = rawPixelFormat {
      // AVCapturePhotoOutput.h "Bayer RAW rules": Bayer RAW captures must use .speed (anything
      // else raises an exception); ProRAW may use any value up to the output's maximum.
      settings.photoQualityPrioritization =
        AVCapturePhotoOutput.isBayerRAWPixelFormat(raw) ? .speed : .quality
      // Bayer RAW also requires zoom 1.0.
      if AVCapturePhotoOutput.isBayerRAWPixelFormat(raw), let device = device,
        device.videoZoomFactor != 1.0, (try? device.lockForConfiguration()) != nil
      {
        device.videoZoomFactor = 1.0
        device.unlockForConfiguration()
      }
    } else {
      settings.photoQualityPrioritization = .quality
    }
    settings.flashMode = .off
    photoOutput.capturePhoto(with: settings, delegate: self)
  }

  // MARK: - AVCapturePhotoCaptureDelegate

  func photoOutput(
    _ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?
  ) {
    if let error = error {
      DispatchQueue.main.async { self.finish(.failure(error)) }
      return
    }
    let result = Result { try self.writeCapture(photo) }
    DispatchQueue.main.async { self.finish(result.map { Optional($0) }) }
  }

  // MARK: - Writing

  private func writeCapture(_ photo: AVCapturePhoto) throws -> CapturedImagePayload {
    try FileManager.default.createDirectory(at: options.outputDir, withIntermediateDirectories: true)
    let orientation = (photo.metadata[kCGImagePropertyOrientation as String] as? UInt32) ?? 1

    if photo.isRawPhoto {
      guard let dng = photo.fileDataRepresentation() else {
        throw BridgeError.message("the camera returned no RAW data")
      }
      if options.format == "dng" {
        let url = options.outputDir.appendingPathComponent("capture.dng")
        try dng.write(to: url, options: .atomic)
        return try describe(url: url, format: "dng", fallbackDepth: 16)
      }
      guard let filter = CIRAWFilter(imageData: dng, identifierHint: nil),
        let developed = filter.outputImage
      else {
        throw BridgeError.message("could not develop the RAW frame")
      }
      let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
      guard
        let image = CIContext(options: [.workingColorSpace: space]).createCGImage(
          developed, from: developed.extent, format: .RGBA16, colorSpace: space)
      else {
        throw BridgeError.message("could not render the developed RAW frame")
      }
      // CIRAWFilter already applied the orientation.
      return try write(image: image, orientation: nil)
    }

    guard let image = Self.cgImage(from: photo) else {
      throw BridgeError.message("the camera returned no image data")
    }
    return try write(image: image, orientation: orientation)
  }

  private static func cgImage(from photo: AVCapturePhoto) -> CGImage? {
    if let buffer = photo.pixelBuffer {
      let ci = CIImage(cvPixelBuffer: buffer)
      return CIContext().createCGImage(ci, from: ci.extent)
    }
    guard let data = photo.fileDataRepresentation(),
      let source = CGImageSourceCreateWithData(data as CFData, nil)
    else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
  }

  /// Writes TIFF (uncompressed) or PNG; a `dng` request without RAW support falls back to TIFF.
  private func write(image: CGImage, orientation: UInt32?) throws -> CapturedImagePayload {
    let format = options.format == "png" ? "png" : "tiff"
    let typeId = format == "png" ? "public.png" : "public.tiff"
    let url = options.outputDir.appendingPathComponent("capture.\(format)")
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, typeId as CFString, 1, nil)
    else {
      throw BridgeError.message("ImageIO cannot write \(format)")
    }
    var props: [String: Any] = [:]
    if let orientation = orientation { props[kCGImagePropertyOrientation as String] = orientation }
    if format == "tiff" {
      props[kCGImagePropertyTIFFDictionary as String] = [kCGImagePropertyTIFFCompression as String: 1]
    }
    CGImageDestinationAddImage(destination, image, props as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      throw BridgeError.message("ImageIO failed to finalize the \(format) file")
    }
    return try describe(url: url, format: format, fallbackDepth: UInt32(image.bitsPerComponent))
  }

  private func describe(url: URL, format: String, fallbackDepth: UInt32) throws -> CapturedImagePayload {
    let data = try Data(contentsOf: url, options: .mappedIfSafe)
    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    var width: UInt32 = 0
    var height: UInt32 = 0
    var depth = fallbackDepth
    if let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]
    {
      width = (props[kCGImagePropertyPixelWidth as String] as? NSNumber)?.uint32Value ?? 0
      height = (props[kCGImagePropertyPixelHeight as String] as? NSNumber)?.uint32Value ?? 0
      depth = (props[kCGImagePropertyDepth as String] as? NSNumber)?.uint32Value ?? fallbackDepth
    }
    return CapturedImagePayload(
      path: url.path, width: width, height: height, bitDepth: depth, format: format, sha256: digest)
  }

  // MARK: - Completion

  private func finish(_ result: Result<CapturedImagePayload?, Error>) {
    guard let completion = completion else { return }
    self.completion = nil
    sessionQueue.async { [session] in
      if session.isRunning { session.stopRunning() }
    }
    dismiss(animated: true) { completion(result) }
  }
}
