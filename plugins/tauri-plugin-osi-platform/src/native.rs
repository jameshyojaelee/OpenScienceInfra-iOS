//! Rust <-> Swift wire protocol for the iOS bridge (`ios/Sources/OsiPlatformPlugin.swift`).
//!
//! Kept platform-independent so host-side unit tests pin the exact JSON keys and command
//! names the Swift `Decodable` structs and `@objc` selectors expect.

use serde::{Deserialize, Serialize};

use crate::models::{AnchorRect, HapticStyle, LabImageFormat, VideoFormat};

/// Swift `@objc public func <name>(_ invoke: Invoke)` selectors on `OsiPlatformPlugin`.
pub mod cmd {
    pub const GET_SYSTEM_INFO: &str = "getSystemInfo";
    pub const PICK_FILES: &str = "pickFiles";
    pub const PICK_FOLDER: &str = "pickFolder";
    pub const SHARE_FILE: &str = "shareFile";
    pub const WRITE_CLIPBOARD: &str = "writeClipboard";
    pub const CAPTURE_LAB_IMAGE: &str = "captureLabImage";
    pub const VIDEO_PROBE: &str = "videoProbe";
    pub const VIDEO_START: &str = "videoStart";
    pub const VIDEO_PUSH_FRAME: &str = "videoPushFrame";
    pub const VIDEO_FINISH: &str = "videoFinish";
    pub const VIDEO_CANCEL: &str = "videoCancel";
    pub const TRIGGER_HAPTIC: &str = "triggerHaptic";
    pub const ENSURE_ODR_PACK: &str = "ensureOdrPack";

    pub const ALL: &[&str] = &[
        GET_SYSTEM_INFO,
        PICK_FILES,
        PICK_FOLDER,
        SHARE_FILE,
        WRITE_CLIPBOARD,
        CAPTURE_LAB_IMAGE,
        VIDEO_PROBE,
        VIDEO_START,
        VIDEO_PUSH_FRAME,
        VIDEO_FINISH,
        VIDEO_CANCEL,
        TRIGGER_HAPTIC,
        ENSURE_ODR_PACK,
    ];
}

/// Native plugin events (Swift `trigger(...)`) re-emitted by Rust as global Tauri events.
pub const NATIVE_EVENTS: &[(&str, &str)] = &[
    ("memoryWarning", "osi:memory-warning"),
    ("pencilDoubleTap", "osi:pencil-double-tap"),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickFilesRequest {
    pub extensions: Vec<String>,
    pub multiple: bool,
    /// Hidden directory inside the vault the picked files are copied into.
    pub staging_dir: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickFolderRequest {
    pub purpose: Option<String>,
    pub staging_dir: String,
}

/// One item the native picker copied into `staging_dir`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedItem {
    pub path: String,
    pub name: String,
    pub is_directory: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StagedFiles {
    pub files: Vec<StagedItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StagedFolder {
    pub folder: Option<StagedItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareRequest {
    pub path: String,
    pub mime_type: String,
    pub anchor_rect: Option<AnchorRect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShareResponse {
    pub shared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRequest {
    pub format: LabImageFormat,
    pub lock_exposure: bool,
    pub show_alignment_grid: bool,
    pub label: Option<String>,
    /// Hidden vault directory the capture is written into before Rust names it.
    pub output_dir: String,
}

/// What the camera actually produced (may differ from the request, e.g. no RAW support).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedImage {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub bit_depth: u32,
    /// `dng` | `tiff` | `png`.
    pub format: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureResponse {
    pub capture: Option<CapturedImage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStartRequest {
    pub session_id: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub format: VideoFormat,
    pub output_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoFrameRequest {
    pub session_id: String,
    pub frame_index: u32,
    pub rgba_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSessionRequest {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HapticRequest {
    pub style: HapticStyle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OdrRequest {
    pub tag: String,
    /// `false` while strict offline is on: only already-downloaded packs may be used.
    pub allow_download: bool,
}
