//! Wire types for `plugin:osi-platform|*`. Field names and shapes mirror
//! `packages/osi-mobile-kit/src/bridge.ts` exactly (camelCase JSON).

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct SafeAreaInsets {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

/// `OsiSystemInfo` in bridge.ts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    /// `iphone` | `ipad` | `desktop`.
    pub device_class: String,
    pub os_version: String,
    pub memory_tier_mb: u64,
    pub safe_area_insets: SafeAreaInsets,
    pub vault_root: String,
    pub strict_offline: bool,
    pub apple_pencil_supported: bool,
}

/// The part of [`SystemInfo`] only the native layer can answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSystemInfo {
    pub device_class: String,
    pub os_version: String,
    pub memory_tier_mb: u64,
    pub safe_area_insets: SafeAreaInsets,
    pub apple_pencil_supported: bool,
}

/// `PickedFile` in bridge.ts. `path` is absolute and always inside the OSI Vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedFile {
    pub path: String,
    pub name: String,
    pub extension: String,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct AnchorRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareResult {
    pub path: String,
    pub shared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultReadResult {
    pub bytes_base64: String,
    pub size_bytes: u64,
}

/// `MultiUtiClipboardPayload` in bridge.ts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiUtiClipboardPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub svg_string: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub png_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plain_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_uti: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_only: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OkResult {
    pub ok: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LabImageFormat {
    Dng,
    Tiff,
    Png,
}

/// `LabImageCaptureOptions` in bridge.ts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabImageCaptureOptions {
    #[serde(default)]
    pub format: Option<LabImageFormat>,
    #[serde(default)]
    pub lock_exposure: Option<bool>,
    #[serde(default)]
    pub show_alignment_grid: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
}

/// `LabImageCaptureResult` in bridge.ts. `format` and `bitDepth` report what was actually
/// written, which can differ from the request (e.g. no RAW sensor access on the device).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabImageCaptureResult {
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub bit_depth: u32,
    pub format: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoEncoders {
    pub h264: bool,
    pub hevc: bool,
    pub gif: bool,
    pub webp: bool,
}

/// `VideoExportCapabilities` in bridge.ts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportCapabilities {
    pub available: bool,
    /// `avassetwriter` | `unavailable`.
    pub backend: String,
    pub encoders: VideoEncoders,
}

impl VideoExportCapabilities {
    pub fn unavailable() -> Self {
        Self {
            available: false,
            backend: "unavailable".into(),
            encoders: VideoEncoders::default(),
        }
    }

    pub fn supports(&self, format: VideoFormat) -> bool {
        self.available
            && match format {
                VideoFormat::Mp4 => self.encoders.h264,
                VideoFormat::Hevc => self.encoders.hevc,
                VideoFormat::Gif => self.encoders.gif,
                VideoFormat::Webp => self.encoders.webp,
            }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoFormat {
    /// H.264 in an MP4 container.
    Mp4,
    /// HEVC (H.265) in an MP4 container.
    Hevc,
    Gif,
    Webp,
}

impl VideoFormat {
    pub fn extension(self) -> &'static str {
        match self {
            VideoFormat::Mp4 | VideoFormat::Hevc => "mp4",
            VideoFormat::Gif => "gif",
            VideoFormat::Webp => "webp",
        }
    }

    pub fn is_video_codec(self) -> bool {
        matches!(self, VideoFormat::Mp4 | VideoFormat::Hevc)
    }
}

/// `VideoExportStartRequest` in bridge.ts (plus an optional `studioSlug` choosing the vault
/// folder for the output; defaults to `Figures`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportStartRequest {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub format: VideoFormat,
    pub suggested_name: String,
    #[serde(default)]
    pub total_frames: Option<u32>,
    #[serde(default)]
    pub studio_slug: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportSession {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportFinishResult {
    pub path: String,
    pub size_bytes: u64,
    pub duration_sec: f64,
}

/// Attached sidecar or referenced Vault file in `osi-handoff-v2`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffAttachedFile {
    pub path: String,
    pub name: String,
    pub mime_type: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// `createHandoff` input in bridge.ts (supports v1 `fromStudio`/`toStudio` and v2 `fromApp`/`toApp` + provenance).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateHandoffInput {
    #[serde(alias = "fromApp")]
    pub from_studio: String,
    #[serde(alias = "toApp")]
    pub to_studio: String,
    pub mime_type: String,
    pub label: String,
    pub file_name: String,
    pub bytes_base64: String,
    #[serde(default)]
    pub metadata: Option<Value>,
    #[serde(default)]
    pub payload_contract: Option<String>,
    #[serde(default)]
    pub clean_sha256: Option<String>,
    #[serde(default)]
    pub source_sha256: Option<String>,
    #[serde(default)]
    pub source_uri: Option<String>,
    #[serde(default)]
    pub source_rev: Option<String>,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub recipe_sha256: Option<String>,
    #[serde(default)]
    pub raw_input_sha256s: Option<Vec<String>>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub design_ref: Option<String>,
    #[serde(default)]
    pub calibration: Option<Value>,
    #[serde(default)]
    pub style_contract: Option<Value>,
    #[serde(default)]
    pub attached_files: Option<Vec<HandoffAttachedFile>>,
}

/// `HandoffPayload` in bridge.ts (includes `fromStudio`/`toStudio` for v1 JS callers AND
/// `schemaVersion: "osi-handoff-v2"`, `fromApp`/`toApp`, `artifactId`, `rawSha256`, `provenance` for OSI v2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<String>,
    pub handoff_id: String,
    pub from_studio: String,
    pub to_studio: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_app: Option<String>,
    pub mime_type: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,
    pub file_name: String,
    pub file_path: String,
    pub created_at_iso: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_iso: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_contract: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_contract: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_rev: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_input_sha256s: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_files: Option<Vec<HandoffAttachedFile>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumedHandoff {
    pub payload: HandoffPayload,
    pub bytes_base64: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HapticStyle {
    #[default]
    Light,
    Medium,
    Heavy,
    Selection,
    Success,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OdrPackResult {
    pub tag: String,
    pub ready: bool,
    pub mount_path: Option<String>,
}
