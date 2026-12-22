// Hardware video / animated image export for `plugin:osi-platform|video_export_*`.
//
// * MP4 (H.264 / HEVC): AVAssetWriter + AVAssetWriterInputPixelBufferAdaptor, hardware encoder,
//   `shouldOptimizeForNetworkUse` (moov atom first, i.e. "+faststart").
// * GIF / WebP: frames are spooled to disk as raw RGBA, then written with CGImageDestination at
//   finish (ImageIO needs the frame count up front; spooling keeps memory flat).
//
// Deliberately free of UIKit and Tauri imports so it can be type-checked and exercised on a
// macOS host. Rust has already validated sizes, order and formats before anything reaches here.

import AVFoundation
import Accelerate
import CoreGraphics
import CoreVideo
import Foundation
import ImageIO

enum VideoExportError: LocalizedError {
  case message(String)

  var errorDescription: String? {
    switch self {
    case .message(let text): return text
    }
  }
}

enum VideoExportFormat: String {
  case mp4, hevc, gif, webp

  var isVideoCodec: Bool { self == .mp4 || self == .hevc }
}

struct VideoEncoderCapabilities: Encodable {
  struct Encoders: Encodable {
    let h264: Bool
    let hevc: Bool
    let gif: Bool
    let webp: Bool
  }

  let available: Bool
  let backend: String
  let encoders: Encoders
}

let gifTypeIdentifier = "com.compuserve.gif"
let webpTypeIdentifier = "org.webmproject.webp"

/// Image types ImageIO can *write* on this OS (decode-only types such as WebP on older
/// systems are absent).
func imageIOWritableTypes() -> Set<String> {
  let ids = (CGImageDestinationCopyTypeIdentifiers() as? [String]) ?? []
  return Set(ids)
}

func probeVideoEncoders() -> VideoEncoderCapabilities {
  let writable = imageIOWritableTypes()
  let presets = AVOutputSettingsAssistant.availableOutputSettingsPresets()
  let hevc = presets.contains(.hevc1920x1080) || presets.contains(.hevc3840x2160)
  let h264 = presets.contains(.preset1920x1080) || presets.contains(.preset1280x720)
  return VideoEncoderCapabilities(
    available: true,
    backend: "avassetwriter",
    encoders: .init(
      h264: h264,
      hevc: hevc,
      gif: writable.contains(gifTypeIdentifier),
      webp: writable.contains(webpTypeIdentifier)))
}

/// Copies a tightly packed RGBA frame into a (possibly row-padded) BGRA pixel buffer.
func copyRGBAIntoBGRA(_ rgba: Data, width: Int, height: Int, pixelBuffer: CVPixelBuffer) throws {
  CVPixelBufferLockBaseAddress(pixelBuffer, [])
  defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }
  guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else {
    throw VideoExportError.message("pixel buffer has no base address")
  }
  let destRowBytes = CVPixelBufferGetBytesPerRow(pixelBuffer)
  try rgba.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
    guard let src = raw.baseAddress else { throw VideoExportError.message("empty frame") }
    var srcBuffer = vImage_Buffer(
      data: UnsafeMutableRawPointer(mutating: src), height: vImagePixelCount(height),
      width: vImagePixelCount(width), rowBytes: width * 4)
    var dstBuffer = vImage_Buffer(
      data: base, height: vImagePixelCount(height), width: vImagePixelCount(width),
      rowBytes: destRowBytes)
    // RGBA (0,1,2,3) -> BGRA (2,1,0,3)
    let map: [UInt8] = [2, 1, 0, 3]
    let err = vImagePermuteChannels_ARGB8888(&srcBuffer, &dstBuffer, map, vImage_Flags(kvImageNoFlags))
    if err != kvImageNoError {
      throw VideoExportError.message("vImage channel permute failed (\(err))")
    }
  }
}

/// Builds a CGImage from tightly packed, non-premultiplied RGBA.
func makeRGBAImage(_ rgba: Data, width: Int, height: Int) -> CGImage? {
  guard let provider = CGDataProvider(data: rgba as CFData) else { return nil }
  return CGImage(
    width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
    space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
    provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
}

/// One export. All work runs on the session's own serial queue, never on Tauri's IPC queue.
final class VideoEncoderSession {
  let id: String
  let outputURL: URL
  let width: Int
  let height: Int
  let fps: Double
  let format: VideoExportFormat
  let queue: DispatchQueue

  private var writer: AVAssetWriter?
  private var input: AVAssetWriterInput?
  private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
  private var spoolURL: URL?
  private var spoolHandle: FileHandle?
  private(set) var frameCount = 0
  private static let timescale: CMTimeScale = 60_000

  init(id: String, outputURL: URL, width: Int, height: Int, fps: Double, format: VideoExportFormat)
    throws
  {
    self.id = id
    self.outputURL = outputURL
    self.width = width
    self.height = height
    self.fps = fps
    self.format = format
    self.queue = DispatchQueue(label: "osi.video-export.\(id)", qos: .userInitiated)

    try? FileManager.default.removeItem(at: outputURL)
    try FileManager.default.createDirectory(
      at: outputURL.deletingLastPathComponent(), withIntermediateDirectories: true)

    if format.isVideoCodec {
      try setUpAssetWriter()
    } else {
      let spool = outputURL.appendingPathExtension("rgba-spool")
      try? FileManager.default.removeItem(at: spool)
      guard FileManager.default.createFile(atPath: spool.path, contents: nil) else {
        throw VideoExportError.message("cannot create frame spool at \(spool.path)")
      }
      spoolURL = spool
      spoolHandle = try FileHandle(forWritingTo: spool)
    }
  }

  private func setUpAssetWriter() throws {
    let writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
    writer.shouldOptimizeForNetworkUse = true  // moov before mdat ("+faststart")
    let pixels = Double(width * height)
    let bitsPerPixel = format == .hevc ? 0.07 : 0.12
    let bitrate = max(1_000_000, Int(pixels * fps * bitsPerPixel))
    let compression: [String: Any] = [
      AVVideoAverageBitRateKey: bitrate,
      AVVideoExpectedSourceFrameRateKey: fps,
      AVVideoMaxKeyFrameIntervalKey: max(1, Int(fps.rounded()) * 2),
      AVVideoAllowFrameReorderingKey: true,
    ]
    let settings: [String: Any] = [
      AVVideoCodecKey: format == .hevc ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: compression,
    ]
    guard writer.canApply(outputSettings: settings, forMediaType: .video) else {
      throw VideoExportError.message(
        "\(format.rawValue) encoder rejects \(width)x\(height) at \(fps) fps on this device")
    }
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
      ])
    guard writer.canAdd(input) else {
      throw VideoExportError.message("AVAssetWriter cannot add a video input")
    }
    writer.add(input)
    guard writer.startWriting() else {
      throw VideoExportError.message(
        "AVAssetWriter failed to start: \(writer.error?.localizedDescription ?? "unknown error")")
    }
    writer.startSession(atSourceTime: .zero)
    self.writer = writer
    self.input = input
    self.adaptor = adaptor
  }

  private func presentationTime(_ index: Int) -> CMTime {
    CMTime(
      value: CMTimeValue((Double(index) * Double(Self.timescale) / fps).rounded()),
      timescale: Self.timescale)
  }

  /// Appends frame `index` (tightly packed RGBA, `width * height * 4` bytes). Must run on
  /// `queue`.
  private func appendOnQueue(index: Int, rgba: Data) throws {
    guard index == frameCount else {
      throw VideoExportError.message("expected frame \(frameCount), got \(index)")
    }
    guard rgba.count == width * height * 4 else {
      throw VideoExportError.message("frame \(index) has \(rgba.count) bytes")
    }
    if format.isVideoCodec {
      try appendVideoFrame(index: index, rgba: rgba)
    } else {
      guard let handle = spoolHandle else { throw VideoExportError.message("spool closed") }
      if #available(iOS 13.4, macOS 10.15.4, *) {
        // Throwing API: a full disk becomes an error instead of an uncatchable exception.
        try handle.write(contentsOf: rgba)
      } else {
        handle.write(rgba)
      }
    }
    frameCount += 1
  }

  /// Decodes and appends a base64 RGBA frame on the session queue (never on the caller's
  /// queue, which is Tauri's IPC queue), then calls back on the session queue.
  func append(index: Int, rgbaBase64: String, completion: @escaping (Result<Void, Error>) -> Void) {
    queue.async {
      completion(
        Result {
          guard let data = Data(base64Encoded: rgbaBase64) else {
            throw VideoExportError.message("frame \(index) is not valid base64")
          }
          try self.appendOnQueue(index: index, rgba: data)
        })
    }
  }

  private func appendVideoFrame(index: Int, rgba: Data) throws {
    guard let writer = writer, let input = input, let adaptor = adaptor else {
      throw VideoExportError.message("writer not ready")
    }
    // Offline encoding: wait (bounded) for the encoder to drain.
    let deadline = Date().addingTimeInterval(10)
    while !input.isReadyForMoreMediaData {
      if writer.status == .failed {
        throw VideoExportError.message(
          "encoder failed: \(writer.error?.localizedDescription ?? "unknown error")")
      }
      if Date() > deadline {
        throw VideoExportError.message("encoder did not accept frame \(index) within 10 s")
      }
      Thread.sleep(forTimeInterval: 0.002)
    }
    var pixelBuffer: CVPixelBuffer?
    if let pool = adaptor.pixelBufferPool {
      CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixelBuffer)
    }
    if pixelBuffer == nil {
      CVPixelBufferCreate(
        nil, width, height, kCVPixelFormatType_32BGRA,
        [kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()] as CFDictionary,
        &pixelBuffer)
    }
    guard let buffer = pixelBuffer else {
      throw VideoExportError.message("cannot allocate a pixel buffer")
    }
    try copyRGBAIntoBGRA(rgba, width: width, height: height, pixelBuffer: buffer)
    guard adaptor.append(buffer, withPresentationTime: presentationTime(index)) else {
      throw VideoExportError.message(
        "encoder rejected frame \(index): \(writer.error?.localizedDescription ?? "unknown error")")
    }
  }

  /// Finalizes the file at `outputURL`. Calls back on the session queue.
  func finish(completion: @escaping (Result<Int, Error>) -> Void) {
    queue.async {
      guard self.frameCount > 0 else {
        completion(.failure(VideoExportError.message("no frames were pushed")))
        return
      }
      if self.format.isVideoCodec {
        guard let writer = self.writer, let input = self.input else {
          completion(.failure(VideoExportError.message("writer not ready")))
          return
        }
        input.markAsFinished()
        // Give the last frame its full duration.
        writer.endSession(atSourceTime: self.presentationTime(self.frameCount))
        let frames = self.frameCount
        writer.finishWriting {
          if writer.status == .completed {
            completion(.success(frames))
          } else {
            completion(
              .failure(
                VideoExportError.message(
                  "finishing MP4 failed: \(writer.error?.localizedDescription ?? "status \(writer.status.rawValue)")"
                )))
          }
        }
      } else {
        do {
          try self.writeAnimatedImage()
          completion(.success(self.frameCount))
        } catch {
          completion(.failure(error))
        }
      }
    }
  }

  private func writeAnimatedImage() throws {
    spoolHandle?.closeFile()
    spoolHandle = nil
    guard let spoolURL = spoolURL else { throw VideoExportError.message("missing frame spool") }
    defer { try? FileManager.default.removeItem(at: spoolURL) }

    let typeId = format == .gif ? gifTypeIdentifier : webpTypeIdentifier
    guard
      let destination = CGImageDestinationCreateWithURL(
        outputURL as CFURL, typeId as CFString, frameCount, nil)
    else {
      throw VideoExportError.message("ImageIO cannot write \(format.rawValue) on this OS")
    }
    let delay = 1.0 / fps
    let fileProps: [String: Any]
    let frameProps: [String: Any]
    if format == .gif {
      fileProps = [kCGImagePropertyGIFDictionary as String: [kCGImagePropertyGIFLoopCount as String: 0]]
      frameProps = [
        kCGImagePropertyGIFDictionary as String: [
          kCGImagePropertyGIFDelayTime as String: delay,
          kCGImagePropertyGIFUnclampedDelayTime as String: delay,
        ]
      ]
    } else if #available(iOS 14.0, macOS 11.0, *) {
      fileProps = [kCGImagePropertyWebPDictionary as String: [kCGImagePropertyWebPLoopCount as String: 0]]
      frameProps = [
        kCGImagePropertyWebPDictionary as String: [
          kCGImagePropertyWebPDelayTime as String: delay,
          kCGImagePropertyWebPUnclampedDelayTime as String: delay,
        ]
      ]
    } else {
      throw VideoExportError.message("animated WebP requires iOS 14 or later")
    }
    CGImageDestinationSetProperties(destination, fileProps as CFDictionary)

    let frameBytes = width * height * 4
    let reader = try FileHandle(forReadingFrom: spoolURL)
    defer { reader.closeFile() }
    for index in 0..<frameCount {
      let data = reader.readData(ofLength: frameBytes)
      guard data.count == frameBytes, let image = makeRGBAImage(data, width: width, height: height)
      else {
        throw VideoExportError.message("frame spool is truncated at frame \(index)")
      }
      CGImageDestinationAddImage(destination, image, frameProps as CFDictionary)
    }
    guard CGImageDestinationFinalize(destination) else {
      throw VideoExportError.message("ImageIO failed to finalize the \(format.rawValue) file")
    }
  }

  /// Stops encoding and deletes partial output. Asynchronous: runs after any frame already
  /// queued, without blocking the caller (Tauri's IPC queue).
  func cancel() {
    queue.async { [self] in
      if let writer = writer, writer.status == .writing {
        writer.cancelWriting()
      }
      spoolHandle?.closeFile()
      spoolHandle = nil
      if let spoolURL = spoolURL { try? FileManager.default.removeItem(at: spoolURL) }
      try? FileManager.default.removeItem(at: outputURL)
    }
  }
}

/// Registry of live sessions, keyed by the session id Rust generated.
final class VideoEncoderBridge {
  private var sessions: [String: VideoEncoderSession] = [:]
  private let lock = NSLock()

  func probe() -> VideoEncoderCapabilities { probeVideoEncoders() }

  func start(
    sessionId: String, outputPath: String, width: Int, height: Int, fps: Double, format: String
  ) throws {
    guard let fmt = VideoExportFormat(rawValue: format) else {
      throw VideoExportError.message("unknown format \(format)")
    }
    let caps = probe().encoders
    let supported: Bool
    switch fmt {
    case .mp4: supported = caps.h264
    case .hevc: supported = caps.hevc
    case .gif: supported = caps.gif
    case .webp: supported = caps.webp
    }
    guard supported else {
      throw VideoExportError.message("\(format) encoding is not available on this device")
    }
    let session = try VideoEncoderSession(
      id: sessionId, outputURL: URL(fileURLWithPath: outputPath), width: width, height: height,
      fps: fps, format: fmt)
    lock.lock()
    defer { lock.unlock() }
    if let old = sessions[sessionId] { old.cancel() }
    sessions[sessionId] = session
  }

  private func session(_ id: String) throws -> VideoEncoderSession {
    lock.lock()
    defer { lock.unlock() }
    guard let s = sessions[id] else { throw VideoExportError.message("unknown session \(id)") }
    return s
  }

  /// Calls back on the session's queue once the frame is encoded (MP4) or spooled (GIF/WebP).
  func pushFrame(
    sessionId: String, frameIndex: Int, rgbaBase64: String,
    completion: @escaping (Result<Void, Error>) -> Void
  ) {
    do {
      try session(sessionId).append(index: frameIndex, rgbaBase64: rgbaBase64, completion: completion)
    } catch {
      completion(.failure(error))
    }
  }

  func finish(sessionId: String, completion: @escaping (Result<Int, Error>) -> Void) {
    let s: VideoEncoderSession
    do { s = try session(sessionId) } catch { completion(.failure(error)); return }
    s.finish { [weak self] result in
      self?.remove(sessionId)
      completion(result)
    }
  }

  func cancel(sessionId: String) {
    lock.lock()
    let s = sessions.removeValue(forKey: sessionId)
    lock.unlock()
    s?.cancel()
  }

  private func remove(_ id: String) {
    lock.lock()
    sessions.removeValue(forKey: id)
    lock.unlock()
  }
}
