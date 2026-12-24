//! The 20 `plugin:osi-platform|*` commands (STUDIO_CONTRACT.md section 4). Argument names are
//! the snake_case forms of the camelCase keys `bridge.ts` sends.

use base64::Engine;
use tauri::{command, AppHandle, Emitter, Runtime, State, Webview};

use crate::{
    error::{Error, Result},
    handoff,
    models::{
        AnchorRect, ConsumedHandoff, CreateHandoffInput, HandoffPayload, HapticStyle,
        LabImageCaptureOptions, LabImageCaptureResult, LabImageFormat, MultiUtiClipboardPayload,
        OdrPackResult, OkResult, PickedFile, ShareResult, SystemInfo, VaultReadResult,
        VideoExportCapabilities, VideoExportFinishResult, VideoExportSession,
        VideoExportStartRequest,
    },
    native::{
        CaptureRequest, PickFilesRequest, PickFolderRequest, ShareRequest, VideoFrameRequest,
        VideoStartRequest,
    },
    platform::PlatformCore,
    vault::MAX_READ_BYTES,
    OsiPlatform,
};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Runs blocking filesystem work off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f).await?
}

fn decode_b64(field: &str, value: &str, limit: usize) -> Result<Vec<u8>> {
    if value.len() > limit / 3 * 4 + 4 {
        return Err(Error::TooLarge(format!("{field} exceeds {limit} bytes")));
    }
    Ok(B64.decode(value.as_bytes())?)
}

/// Derives the caller's studio slug from the host-controlled WebView URL rather than trusting
/// JS-supplied parameters. Returns `None` when the caller is the Hub shell (`/` or `/index.html`).
pub(crate) fn caller_studio_from_url(url: &str) -> Option<String> {
    if let Some((scheme, rest)) = url.split_once("://") {
        let scheme_lower = scheme.to_ascii_lowercase();
        let without_qf = rest.split(&['?', '#'][..]).next().unwrap_or(rest);
        let (host, path) = match without_qf.find('/') {
            Some(i) => (&without_qf[..i], &without_qf[i..]),
            None => (without_qf, "/"),
        };
        if scheme_lower == "osiapp" {
            let slug = host.trim();
            if !slug.is_empty() && !slug.eq_ignore_ascii_case("hub") {
                return Some(slug.to_ascii_lowercase());
            }
            return None;
        }
        if matches!(scheme_lower.as_str(), "http" | "https") {
            let host_lower = host.to_ascii_lowercase();
            if let Some(after) = host_lower.strip_prefix("osiapp.") {
                let slug = after.strip_suffix(".localhost").unwrap_or(after);
                if !slug.is_empty() && slug != "hub" {
                    return Some(slug.to_owned());
                }
            }
        }
        let rest_path = path.strip_prefix("/studios/")?;
        let slug = rest_path.split('/').next()?.trim();
        if slug.is_empty() {
            return None;
        }
        return Some(slug.to_ascii_lowercase());
    }
    let clean = url.split(&['?', '#'][..]).next().unwrap_or(url);
    let rest = clean.strip_prefix("/studios/")?;
    let slug = rest.split('/').next()?.trim();
    if slug.is_empty() {
        return None;
    }
    Some(slug.to_ascii_lowercase())
}

fn webview_caller_studio<R: Runtime>(webview: &Webview<R>) -> Option<String> {
    if let Some(slug) = webview.label().strip_prefix("studio-") {
        let clean = slug.trim();
        if !clean.is_empty() {
            return Some(clean.to_ascii_lowercase());
        }
    }
    webview
        .url()
        .ok()
        .and_then(|u| caller_studio_from_url(u.as_str()))
}

// ---------------------------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn get_system_info<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
) -> Result<SystemInfo> {
    let native = state.native.system_info().await?;
    Ok(SystemInfo {
        device_class: native.device_class,
        os_version: native.os_version,
        memory_tier_mb: native.memory_tier_mb,
        safe_area_insets: native.safe_area_insets,
        vault_root: state.core.vault().root().to_string_lossy().into_owned(),
        strict_offline: state.core.strict_offline(),
        apple_pencil_supported: native.apple_pencil_supported,
    })
}

#[command]
pub(crate) async fn set_strict_offline<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    enabled: bool,
) -> Result<bool> {
    if webview.label() != "main" {
        return Err(Error::PermissionDenied(format!(
            "window {:?} cannot modify Strict Offline Mode (Hub shell only)",
            webview.label()
        )));
    }
    if let Some(caller) = webview_caller_studio(&webview) {
        return Err(Error::PermissionDenied(format!(
            "studio {caller:?} cannot modify Strict Offline Mode (Hub shell only)"
        )));
    }
    let core = state.core.clone();
    let value = blocking(move || core.set_strict_offline(enabled)).await?;
    if let Some(hook) = state.on_strict_offline_changed.as_ref() {
        hook(&app, value);
    }
    let _ = app.emit(
        "osi:strict-offline-changed",
        serde_json::json!({ "enabled": value }),
    );
    Ok(value)
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn pick_files<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    extensions: Option<Vec<String>>,
    multiple: Option<bool>,
    studio_slug: Option<String>,
) -> Result<Vec<PickedFile>> {
    if let Some(slug) = studio_slug.as_deref().filter(|s| !s.is_empty()) {
        crate::vault::studio_folder(slug)?;
    }
    let extensions: Vec<String> = extensions
        .unwrap_or_default()
        .into_iter()
        .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|e| {
            !e.is_empty()
                && e.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        })
        .collect();
    let staging = state.core.vault().scratch_dir("pick")?;
    let req = PickFilesRequest {
        extensions,
        multiple: multiple.unwrap_or(true),
        staging_dir: staging.to_string_lossy().into_owned(),
    };
    let staged = match state.native.pick_files(req).await {
        Ok(items) => items,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
        }
    };
    let core = state.core.clone();
    blocking(move || core.import_staged(&staging, staged, studio_slug.as_deref(), false)).await
}

#[command]
pub(crate) async fn pick_folder<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    purpose: Option<String>,
    studio_slug: Option<String>,
) -> Result<Option<PickedFile>> {
    if let Some(slug) = studio_slug.as_deref().filter(|s| !s.is_empty()) {
        crate::vault::studio_folder(slug)?;
    }
    let staging = state.core.vault().scratch_dir("pick")?;
    let req = PickFolderRequest {
        purpose,
        staging_dir: staging.to_string_lossy().into_owned(),
    };
    let staged = match state.native.pick_folder(req).await {
        Ok(Some(item)) => item,
        other => {
            let _ = std::fs::remove_dir_all(&staging);
            return other.map(|_| None);
        }
    };
    let core = state.core.clone();
    let mut imported =
        blocking(move || core.import_staged(&staging, vec![staged], studio_slug.as_deref(), true))
            .await?;
    Ok(imported.pop())
}

#[command]
pub(crate) async fn save_or_share_file<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    suggested_name: String,
    bytes_base64: String,
    mime_type: Option<String>,
    anchor_rect: Option<AnchorRect>,
) -> Result<ShareResult> {
    let mime_type = mime_type.unwrap_or_else(|| "application/octet-stream".into());
    handoff::validate_mime_type(&mime_type)?;
    let core = state.core.clone();
    let path = blocking(move || {
        core.sweep_share_files();
        let bytes = decode_b64("bytesBase64", &bytes_base64, MAX_READ_BYTES as usize)?;
        core.prepare_share_file(&suggested_name, &bytes)
    })
    .await?;
    let path_str = path.to_string_lossy().into_owned();
    let shared = state
        .native
        .share_file(ShareRequest {
            path: path_str.clone(),
            mime_type,
            anchor_rect,
        })
        .await?;
    Ok(ShareResult {
        path: path_str,
        shared,
    })
}

#[command]
pub(crate) async fn vault_list<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    studio_slug: Option<String>,
) -> Result<Vec<PickedFile>> {
    let core = state.core.clone();
    blocking(move || core.vault().list(studio_slug.as_deref())).await
}

#[command]
pub(crate) async fn vault_read_bytes<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    path: String,
) -> Result<VaultReadResult> {
    let core = state.core.clone();
    blocking(move || {
        let (_, bytes) = core.vault().read_bytes(&path)?;
        Ok(VaultReadResult {
            size_bytes: bytes.len() as u64,
            bytes_base64: B64.encode(&bytes),
        })
    })
    .await
}

#[command]
pub(crate) async fn vault_write_bytes<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    studio_slug: String,
    relative_name: String,
    bytes_base64: String,
) -> Result<PickedFile> {
    if let Some(caller) = webview_caller_studio(&webview) {
        let caller_folder = crate::vault::studio_folder_path(&caller)?;
        let requested_folder = crate::vault::studio_folder_path(&studio_slug)?;
        if caller_folder != requested_folder {
            return Err(Error::PermissionDenied(format!(
                "studio {caller:?} cannot write into studio folder {studio_slug:?}"
            )));
        }
    }
    let core = state.core.clone();
    blocking(move || {
        let bytes = decode_b64("bytesBase64", &bytes_base64, MAX_READ_BYTES as usize)?;
        core.vault()
            .write_bytes(&studio_slug, &relative_name, &bytes)
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Clipboard & camera
// ---------------------------------------------------------------------------------------------

/// Reverse-DNS UTI such as `com.openscienceinfra.figsmith.figure`.
pub(crate) fn validate_uti(uti: &str) -> Result<()> {
    let ok = uti.len() <= 255
        && uti.contains('.')
        && uti.split('.').all(|part| {
            !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        });
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!("invalid UTI {uti:?}")))
    }
}

pub(crate) fn validate_clipboard_payload(payload: &MultiUtiClipboardPayload) -> Result<()> {
    const LIMIT: usize = 64 * 1024 * 1024;
    let mut any = payload.svg_string.is_some() || payload.plain_text.is_some();
    for (field, value) in [
        ("pdfBase64", &payload.pdf_base64),
        ("pngBase64", &payload.png_base64),
        ("customDataBase64", &payload.custom_data_base64),
    ] {
        if let Some(v) = value {
            decode_b64(field, v, LIMIT)?;
            any = true;
        }
    }
    match (&payload.custom_uti, &payload.custom_data_base64) {
        (Some(uti), Some(_)) => validate_uti(uti)?,
        (None, None) => {}
        _ => {
            return Err(Error::InvalidArgument(
                "customUti and customDataBase64 must be given together".into(),
            ))
        }
    }
    if !any {
        return Err(Error::InvalidArgument("clipboard payload is empty".into()));
    }
    Ok(())
}

#[command]
pub(crate) async fn write_clipboard_multi_uti<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    payload: MultiUtiClipboardPayload,
) -> Result<OkResult> {
    validate_clipboard_payload(&payload)?;
    state.native.write_clipboard(payload).await?;
    Ok(OkResult { ok: true })
}

#[command]
pub(crate) async fn capture_lab_image<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    options: Option<LabImageCaptureOptions>,
) -> Result<Option<LabImageCaptureResult>> {
    let options = options.unwrap_or_default();
    let staging = state.core.vault().scratch_dir("capture")?;
    let req = CaptureRequest {
        format: options.format.unwrap_or(LabImageFormat::Tiff),
        lock_exposure: options.lock_exposure.unwrap_or(false),
        show_alignment_grid: options.show_alignment_grid.unwrap_or(true),
        label: options.label.clone(),
        output_dir: staging.to_string_lossy().into_owned(),
    };
    let captured = match state.native.capture_lab_image(req).await {
        Ok(Some(c)) => c,
        other => {
            let _ = std::fs::remove_dir_all(&staging);
            return other.map(|_| None);
        }
    };
    let core = state.core.clone();
    let label = options.label;
    blocking(move || {
        core.import_capture(&staging, captured, label.as_deref())
            .map(Some)
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Video export
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn video_export_probe<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
) -> Result<VideoExportCapabilities> {
    state.native.video_probe().await
}

#[command]
pub(crate) async fn video_export_start<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    request: VideoExportStartRequest,
) -> Result<VideoExportSession> {
    let caps = state.native.video_probe().await?;
    crate::video::validate_request(&request)?;
    if !caps.supports(request.format) {
        return Err(Error::VideoExport(format!(
            "{:?} encoding is not available on this device (see video_export_probe)",
            request.format
        )));
    }
    let session = state.core.start_video(request)?;
    let native_req = VideoStartRequest {
        session_id: session.id.clone(),
        width: session.request.width,
        height: session.request.height,
        fps: session.request.fps,
        format: session.request.format,
        output_path: session.partial_path.to_string_lossy().into_owned(),
    };
    if let Err(e) = state.native.video_start(native_req).await {
        if let Some(s) = state.core.videos().take_for_cancel(&session.id) {
            state.core.discard_video(&s);
        }
        return Err(e);
    }
    Ok(VideoExportSession {
        session_id: session.id,
    })
}

#[command]
pub(crate) async fn video_export_push_frame<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
    frame_index: u32,
    rgba_base64: String,
) -> Result<()> {
    let expected = state.core.videos().get(&session_id)?.frame_len();
    let decoded_len = decode_b64("rgbaBase64", &rgba_base64, expected)?.len();
    state
        .core
        .videos()
        .accept_frame(&session_id, frame_index, decoded_len)?;
    let req = VideoFrameRequest {
        session_id: session_id.clone(),
        frame_index,
        rgba_base64,
    };
    if let Err(e) = state.native.video_push_frame(req).await {
        state.core.videos().fail(&session_id, e.to_string());
        return Err(e);
    }
    Ok(())
}

#[command]
pub(crate) async fn video_export_finish<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
) -> Result<VideoExportFinishResult> {
    let session = state.core.videos().take_for_finish(&session_id)?;
    if let Err(e) = state.native.video_finish(&session_id).await {
        state.core.discard_video(&session);
        return Err(e);
    }
    let core = state.core.clone();
    blocking(move || {
        let result = core.publish_video(&session);
        if result.is_err() {
            core.discard_video(&session);
        }
        result
    })
    .await
}

#[command]
pub(crate) async fn video_export_cancel<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
) -> Result<()> {
    let session = state.core.videos().take_for_cancel(&session_id);
    if let Some(session) = session {
        let native = state.native.video_cancel(&session_id).await;
        state.core.discard_video(&session);
        native?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Handoffs
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn create_handoff<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    input: CreateHandoffInput,
) -> Result<HandoffPayload> {
    if let Some(caller) = webview_caller_studio(&webview) {
        if !input.from_studio.eq_ignore_ascii_case(&caller) {
            return Err(Error::PermissionDenied(format!(
                "studio {caller:?} cannot spoof handoff from {:?}",
                input.from_studio
            )));
        }
    }
    let core = state.core.clone();
    let payload = blocking(move || handoff::create(core.vault(), input)).await?;
    let _ = app.emit(
        "osi:handoff-received",
        PlatformCore::handoff_event(&payload),
    );
    Ok(payload)
}

#[command]
pub(crate) async fn consume_handoff<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    handoff_id: String,
) -> Result<ConsumedHandoff> {
    let core = state.core.clone();
    blocking(move || {
        let (payload, bytes) = handoff::consume(core.vault(), &handoff_id)?;
        Ok(ConsumedHandoff {
            payload,
            bytes_base64: B64.encode(&bytes),
        })
    })
    .await
}

#[command]
pub(crate) async fn list_handoffs<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    to_studio: Option<String>,
) -> Result<Vec<HandoffPayload>> {
    let core = state.core.clone();
    blocking(move || handoff::list(core.vault(), to_studio.as_deref())).await
}

// ---------------------------------------------------------------------------------------------
// Haptics & on-demand resources
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn trigger_haptic<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    style: Option<HapticStyle>,
) -> Result<()> {
    state.native.trigger_haptic(style.unwrap_or_default()).await
}

/// ODR tags as accepted by Xcode asset tags: `[A-Za-z0-9._-]{1,128}`.
pub(crate) fn validate_odr_tag(tag: &str) -> Result<()> {
    let ok = !tag.is_empty()
        && tag.len() <= 128
        && !tag.starts_with('.')
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!(
            "invalid on-demand resource tag {tag:?}"
        )))
    }
}

#[command]
pub(crate) async fn ensure_odr_pack<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    tag: String,
) -> Result<OdrPackResult> {
    validate_odr_tag(&tag)?;
    let allow_download = !state.core.strict_offline();
    state.native.ensure_odr_pack(&tag, allow_download).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uti_and_tag_validation() {
        assert!(validate_uti("com.openscienceinfra.figsmith.figure").is_ok());
        assert!(validate_uti("public.png").is_ok());
        for bad in ["", "nodot", "com..x", "com.x/y", "com.x y", ".com.x"] {
            assert!(validate_uti(bad).is_err(), "{bad}");
        }
        assert!(validate_odr_tag("figsmith-icons-full").is_ok());
        for bad in ["", "../x", "a/b", ".hidden", "sp ace"] {
            assert!(validate_odr_tag(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn clipboard_payload_validation() {
        let png = Some(B64.encode(b"\x89PNG"));
        assert!(validate_clipboard_payload(&MultiUtiClipboardPayload::default()).is_err());
        assert!(validate_clipboard_payload(&MultiUtiClipboardPayload {
            png_base64: png.clone(),
            svg_string: Some("<svg/>".into()),
            plain_text: Some("x".into()),
            custom_uti: Some("com.openscienceinfra.figsmith.figure".into()),
            custom_data_base64: Some(B64.encode(b"{}")),
            ..Default::default()
        })
        .is_ok());
        assert!(validate_clipboard_payload(&MultiUtiClipboardPayload {
            pdf_base64: Some("not base64!".into()),
            ..Default::default()
        })
        .is_err());
        assert!(validate_clipboard_payload(&MultiUtiClipboardPayload {
            png_base64: png,
            custom_uti: Some("com.x.y".into()),
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn base64_limit_is_enforced_before_decoding() {
        let big = "A".repeat(100);
        assert!(matches!(decode_b64("x", &big, 10), Err(Error::TooLarge(_))));
        assert_eq!(
            decode_b64("x", &B64.encode([0u8; 10]), 10).unwrap().len(),
            10
        );
    }

    #[test]
    fn caller_studio_is_derived_from_webview_url() {
        assert_eq!(caller_studio_from_url("tauri://localhost"), None);
        assert_eq!(caller_studio_from_url("tauri://localhost/"), None);
        assert_eq!(caller_studio_from_url("tauri://localhost/index.html"), None);
        assert_eq!(
            caller_studio_from_url("tauri://localhost/studios/flowcyto/index.html?file=a.fcs"),
            Some("flowcyto".into())
        );
        assert_eq!(
            caller_studio_from_url("https://app.openscienceinfra.com/studios/CytoCount/"),
            Some("cytocount".into())
        );
        assert_eq!(
            caller_studio_from_url("osiapp://sigcurve/index.html"),
            Some("sigcurve".into())
        );
        assert_eq!(
            caller_studio_from_url("http://osiapp.sigcurve.localhost/index.html"),
            Some("sigcurve".into())
        );
    }
}
