//! Non-iOS backend (macOS/Windows/Linux desktop preview, Android builds, unit tests).
//!
//! Vault, handoff, strict-offline and video-session logic is shared Rust and behaves exactly as
//! on iOS. The UIKit/AVFoundation bridges have no desktop equivalent in this crate, so they
//! answer honestly instead of faking output: pickers, share sheet, clipboard, camera and the
//! hardware encoder return an "is not available on this platform" error, the encoder probe
//! reports `available: false`, haptics are a silent no-op, and ODR packs resolve to
//! `<resource_dir>/odr/<tag>` when such a folder is bundled.

use std::marker::PhantomData;

use tauri::{AppHandle, Manager, Runtime};

use crate::{
    error::{Error, Result},
    models::{
        HapticStyle, MultiUtiClipboardPayload, NativeSystemInfo, OdrPackResult, SafeAreaInsets,
        VideoExportCapabilities,
    },
    native::{
        CaptureRequest, CapturedImage, PickFilesRequest, PickFolderRequest, ShareRequest,
        StagedItem, VideoFrameRequest, VideoStartRequest,
    },
};

/// Nominal memory tier reported by the desktop preview (desktops are not memory-tiered).
pub const DESKTOP_MEMORY_TIER_MB: u64 = 8192;

pub struct Native<R: Runtime> {
    app: AppHandle<R>,
    _runtime: PhantomData<fn() -> R>,
}

pub fn init<R: Runtime>(app: &AppHandle<R>) -> Result<Native<R>> {
    Ok(Native {
        app: app.clone(),
        _runtime: PhantomData,
    })
}

pub fn desktop_system_info() -> NativeSystemInfo {
    NativeSystemInfo {
        device_class: "desktop".into(),
        os_version: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        memory_tier_mb: DESKTOP_MEMORY_TIER_MB,
        safe_area_insets: SafeAreaInsets::default(),
        apple_pencil_supported: false,
    }
}

impl<R: Runtime> Native<R> {
    pub async fn system_info(&self) -> Result<NativeSystemInfo> {
        Ok(desktop_system_info())
    }

    pub async fn pick_files(&self, _req: PickFilesRequest) -> Result<Vec<StagedItem>> {
        Err(Error::Unsupported(
            "pick_files (UIDocumentPickerViewController)",
        ))
    }

    pub async fn pick_folder(&self, _req: PickFolderRequest) -> Result<Option<StagedItem>> {
        Err(Error::Unsupported(
            "pick_folder (UIDocumentPickerViewController)",
        ))
    }

    pub async fn share_file(&self, _req: ShareRequest) -> Result<bool> {
        Err(Error::Unsupported(
            "save_or_share_file share sheet (UIActivityViewController)",
        ))
    }

    pub async fn write_clipboard(&self, _payload: MultiUtiClipboardPayload) -> Result<()> {
        Err(Error::Unsupported(
            "write_clipboard_multi_uti (UIPasteboard)",
        ))
    }

    pub async fn capture_lab_image(&self, _req: CaptureRequest) -> Result<Option<CapturedImage>> {
        Err(Error::Unsupported("capture_lab_image (AVCaptureSession)"))
    }

    pub async fn video_probe(&self) -> Result<VideoExportCapabilities> {
        Ok(VideoExportCapabilities::unavailable())
    }

    pub async fn video_start(&self, _req: VideoStartRequest) -> Result<()> {
        Err(Error::Unsupported("video_export_start (AVAssetWriter)"))
    }

    pub async fn video_push_frame(&self, _req: VideoFrameRequest) -> Result<()> {
        Err(Error::Unsupported(
            "video_export_push_frame (AVAssetWriter)",
        ))
    }

    pub async fn video_finish(&self, _session_id: &str) -> Result<()> {
        Err(Error::Unsupported("video_export_finish (AVAssetWriter)"))
    }

    pub async fn video_cancel(&self, _session_id: &str) -> Result<()> {
        Ok(())
    }

    pub async fn trigger_haptic(&self, _style: HapticStyle) -> Result<()> {
        Ok(())
    }

    pub async fn ensure_odr_pack(&self, tag: &str, _allow_download: bool) -> Result<OdrPackResult> {
        let dir = self
            .app
            .path()
            .resource_dir()
            .ok()
            .map(|d| d.join("odr").join(tag));
        let mount = dir.filter(|d| d.is_dir());
        Ok(OdrPackResult {
            tag: tag.to_string(),
            ready: mount.is_some(),
            mount_path: mount.map(|d| d.to_string_lossy().into_owned()),
        })
    }
}
