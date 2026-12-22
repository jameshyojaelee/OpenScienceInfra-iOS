//! iOS/iPadOS backend: forwards native-only work to the Swift `OsiPlatformPlugin`
//! (`ios/Sources/OsiPlatformPlugin.swift`) through `PluginHandle::run_mobile_plugin_async`.
//!
//! Every call is async: the Swift side presents UI on the main thread and resolves later, so a
//! blocking call from a sync command could deadlock the main thread.

use serde::{de::DeserializeOwned, Serialize};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    plugin::{PluginApi, PluginHandle},
    AppHandle, Emitter, Runtime,
};

use crate::{
    error::Result,
    models::{
        HapticStyle, MultiUtiClipboardPayload, NativeSystemInfo, OdrPackResult,
        VideoExportCapabilities,
    },
    native::{
        cmd, CaptureRequest, CaptureResponse, CapturedImage, HapticRequest, OdrRequest,
        PickFilesRequest, PickFolderRequest, ShareRequest, ShareResponse, StagedFiles,
        StagedFolder, StagedItem, VideoFrameRequest, VideoSessionRequest, VideoStartRequest,
        NATIVE_EVENTS,
    },
};

tauri::ios_plugin_binding!(init_plugin_osi_platform);

pub struct Native<R: Runtime> {
    handle: PluginHandle<R>,
}

#[derive(Serialize)]
struct RegisterListener {
    event: &'static str,
    handler: Channel<serde_json::Value>,
}

pub fn init<R: Runtime, C: DeserializeOwned>(
    app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<Native<R>> {
    let handle = api.register_ios_plugin(init_plugin_osi_platform)?;

    // Swift `trigger(...)` only reaches channels registered through `registerListener`.
    // Register one Rust channel per native event and re-emit it as the global `osi:*` event
    // that `listenOsiEvent` (bridge.ts) subscribes to.
    for (native_event, osi_event) in NATIVE_EVENTS {
        let app = app.clone();
        let osi_event: &'static str = osi_event;
        let handler = Channel::<serde_json::Value>::new(move |body| {
            let payload = match body {
                InvokeResponseBody::Json(json) => {
                    serde_json::from_str(&json).unwrap_or(serde_json::Value::Null)
                }
                InvokeResponseBody::Raw(_) => serde_json::Value::Null,
            };
            let _ = app.emit(osi_event, payload);
            Ok(())
        });
        handle.run_mobile_plugin::<serde_json::Value>(
            "registerListener",
            RegisterListener {
                event: native_event,
                handler,
            },
        )?;
    }

    Ok(Native { handle })
}

impl<R: Runtime> Native<R> {
    async fn call<T: DeserializeOwned>(&self, command: &str, payload: impl Serialize) -> Result<T> {
        Ok(self
            .handle
            .run_mobile_plugin_async::<T>(command, payload)
            .await?)
    }

    pub async fn system_info(&self) -> Result<NativeSystemInfo> {
        self.call(cmd::GET_SYSTEM_INFO, serde_json::json!({})).await
    }

    pub async fn pick_files(&self, req: PickFilesRequest) -> Result<Vec<StagedItem>> {
        Ok(self.call::<StagedFiles>(cmd::PICK_FILES, req).await?.files)
    }

    pub async fn pick_folder(&self, req: PickFolderRequest) -> Result<Option<StagedItem>> {
        Ok(self
            .call::<StagedFolder>(cmd::PICK_FOLDER, req)
            .await?
            .folder)
    }

    pub async fn share_file(&self, req: ShareRequest) -> Result<bool> {
        Ok(self
            .call::<ShareResponse>(cmd::SHARE_FILE, req)
            .await?
            .shared)
    }

    pub async fn write_clipboard(&self, payload: MultiUtiClipboardPayload) -> Result<()> {
        self.call::<serde_json::Value>(cmd::WRITE_CLIPBOARD, payload)
            .await
            .map(|_| ())
    }

    pub async fn capture_lab_image(&self, req: CaptureRequest) -> Result<Option<CapturedImage>> {
        Ok(self
            .call::<CaptureResponse>(cmd::CAPTURE_LAB_IMAGE, req)
            .await?
            .capture)
    }

    pub async fn video_probe(&self) -> Result<VideoExportCapabilities> {
        self.call(cmd::VIDEO_PROBE, serde_json::json!({})).await
    }

    pub async fn video_start(&self, req: VideoStartRequest) -> Result<()> {
        self.call::<serde_json::Value>(cmd::VIDEO_START, req)
            .await
            .map(|_| ())
    }

    pub async fn video_push_frame(&self, req: VideoFrameRequest) -> Result<()> {
        self.call::<serde_json::Value>(cmd::VIDEO_PUSH_FRAME, req)
            .await
            .map(|_| ())
    }

    pub async fn video_finish(&self, session_id: &str) -> Result<()> {
        let req = VideoSessionRequest {
            session_id: session_id.to_string(),
        };
        self.call::<serde_json::Value>(cmd::VIDEO_FINISH, req)
            .await
            .map(|_| ())
    }

    pub async fn video_cancel(&self, session_id: &str) -> Result<()> {
        let req = VideoSessionRequest {
            session_id: session_id.to_string(),
        };
        self.call::<serde_json::Value>(cmd::VIDEO_CANCEL, req)
            .await
            .map(|_| ())
    }

    pub async fn trigger_haptic(&self, style: HapticStyle) -> Result<()> {
        self.call::<serde_json::Value>(cmd::TRIGGER_HAPTIC, HapticRequest { style })
            .await
            .map(|_| ())
    }

    pub async fn ensure_odr_pack(&self, tag: &str, allow_download: bool) -> Result<OdrPackResult> {
        self.call(
            cmd::ENSURE_ODR_PACK,
            OdrRequest {
                tag: tag.to_string(),
                allow_download,
            },
        )
        .await
    }
}
