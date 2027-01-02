//! The 20 `plugin:osi-platform|*` commands (STUDIO_CONTRACT.md section 4). Argument names are
//! the snake_case forms of the camelCase keys `bridge.ts` sends.

use std::path::Path;

use base64::Engine;
use tauri::{command, AppHandle, Emitter, Runtime, State, Webview};

use crate::{
    error::{Error, Result},
    handoff, live_v2,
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
    platform::{PlatformCore, UNROUTED_IMPORTS},
    vault::{Vault, HANDOFF_FOLDER, MAX_READ_BYTES, REVIEWS_FOLDER},
    OsiPlatform,
};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Authenticated caller identity derived strictly from host window label, latched top-level
/// navigation state, and normalized WebView URL (never from JS arguments).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallerIdentity {
    Hub,
    Studio(String),
}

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

fn valid_studio_slug_strict(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let ok = !lower.is_empty()
        && lower.len() <= 64
        && lower != "hub"
        && !lower.starts_with('-')
        && lower
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    ok.then_some(lower)
}

fn percent_decode_once(raw: &str) -> Result<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(Error::PermissionDenied(
                    "malformed percent-encoding in caller URL".into(),
                ));
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or_else(|| {
                Error::PermissionDenied("invalid hex in caller URL percent-encoding".into())
            })?;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or_else(|| {
                Error::PermissionDenied("invalid hex in caller URL percent-encoding".into())
            })?;
            let decoded = ((hi << 4) | lo) as u8;
            if decoded.is_ascii_control() || decoded == b'\\' {
                return Err(Error::PermissionDenied(
                    "forbidden decoded character in caller URL".into(),
                ));
            }
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| Error::PermissionDenied("invalid UTF-8 in caller URL".into()))
}

fn is_allowed_app_origin(scheme: &str, host: &str) -> bool {
    match scheme {
        "tauri" => host == "localhost",
        "http" => {
            host == "tauri.localhost"
                || (cfg!(any(debug_assertions, test))
                    && (host == "localhost:5180"
                        || host == "127.0.0.1:5180"
                        || (cfg!(test) && (host == "localhost" || host == "127.0.0.1"))))
        }
        "https" => host == "tauri.localhost",
        _ => false,
    }
}

/// Fail-closed URL classifier matching `osi_core::caller::classify_caller_url`:
/// - Percent-decodes path, rejects `@` userinfo, `.`, `..`, `\`, whitespace, control chars, and
///   non-numeric ports (`http://localhost:80@evil.com/index.html` -> `Err`).
/// - Recognizes `/Studios/<slug>`, `/%73tudios/<slug>`, `//studios/<slug>` as `Studio(slug)`.
/// - Recognizes ONLY `/` or `/index.html` on an allowed app origin (or `osiapp://hub`) as `Hub`.
/// - Everything else (`about:blank`, foreign origins, unknown paths) fails closed with `Err`.
pub fn classify_caller_url(url: &str) -> Result<CallerIdentity> {
    if url.is_empty()
        || url
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace() || b == b'\\')
    {
        return Err(Error::PermissionDenied(format!(
            "untrusted caller URL {url:?}"
        )));
    }
    let Some((raw_scheme, rest)) = url.split_once("://") else {
        return Err(Error::PermissionDenied(format!(
            "caller URL missing scheme: {url:?}"
        )));
    };
    let without_qf = rest.split(&['?', '#'][..]).next().unwrap_or(rest);
    let (raw_host, raw_path) = match without_qf.find('/') {
        Some(i) => (&without_qf[..i], &without_qf[i..]),
        None => (without_qf, "/"),
    };
    if raw_host.is_empty() || raw_host.contains('@') {
        return Err(Error::PermissionDenied(format!(
            "invalid host in caller URL {url:?}"
        )));
    }
    let scheme = raw_scheme.to_ascii_lowercase();
    let host = raw_host.to_ascii_lowercase();

    if scheme == "osiapp" {
        #[cfg(target_os = "ios")]
        {
            return Err(Error::PermissionDenied(
                "osiapp:// scheme is not enabled on iOS".into(),
            ));
        }
        #[cfg(not(target_os = "ios"))]
        {
            if host == "hub" {
                return Ok(CallerIdentity::Hub);
            }
            return valid_studio_slug_strict(&host)
                .map(CallerIdentity::Studio)
                .ok_or_else(|| {
                    Error::PermissionDenied(format!("invalid osiapp studio host {host:?}"))
                });
        }
    }

    if matches!(scheme.as_str(), "http" | "https") {
        if let Some(after) = host.strip_prefix("osiapp.") {
            #[cfg(target_os = "ios")]
            {
                let _ = after;
                return Err(Error::PermissionDenied(
                    "osiapp localhost origins are not enabled on iOS".into(),
                ));
            }
            #[cfg(not(target_os = "ios"))]
            {
                let Some(candidate) = after.strip_suffix(".localhost") else {
                    return Err(Error::PermissionDenied(format!(
                        "invalid osiapp host without .localhost suffix: {host:?}"
                    )));
                };
                if candidate == "hub" {
                    return Ok(CallerIdentity::Hub);
                }
                return valid_studio_slug_strict(candidate)
                    .map(CallerIdentity::Studio)
                    .ok_or_else(|| {
                        Error::PermissionDenied(format!("invalid osiapp localhost host {host:?}"))
                    });
            }
        }
    }

    if !is_allowed_app_origin(&scheme, &host) {
        return Err(Error::PermissionDenied(format!(
            "foreign caller origin {scheme}://{host}"
        )));
    }

    let decoded_path = percent_decode_once(raw_path)?;
    let mut segments = Vec::new();
    for seg in decoded_path.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err(Error::PermissionDenied(format!(
                "dot segment in caller URL {url:?}"
            )));
        }
        segments.push(seg);
    }

    if segments.is_empty()
        || (segments.len() == 1 && segments[0].eq_ignore_ascii_case("index.html"))
    {
        return Ok(CallerIdentity::Hub);
    }

    if segments[0].eq_ignore_ascii_case("studios") {
        if let Some(slug) = segments.get(1).and_then(|s| valid_studio_slug_strict(s)) {
            return Ok(CallerIdentity::Studio(slug));
        }
        return Err(Error::PermissionDenied(format!(
            "invalid studio path in caller URL {url:?}"
        )));
    }

    Err(Error::PermissionDenied(format!(
        "unrecognized caller route in URL {url:?}"
    )))
}

/// Resolves the authenticated caller from window label, URL, and host-latched iOS top-level
/// navigation studio (defeating `window.history.replaceState(null, '', '/index.html')`).
pub fn resolve_caller_identity(
    label: &str,
    url: &str,
    latched_main_studio: Option<&str>,
) -> Result<CallerIdentity> {
    if let Some(rest) = label.strip_prefix("studio-") {
        let label_slug = valid_studio_slug_strict(rest).ok_or_else(|| {
            Error::PermissionDenied(format!("invalid studio window label {label:?}"))
        })?;
        match classify_caller_url(url) {
            Ok(CallerIdentity::Studio(url_slug)) if url_slug == label_slug => {
                return Ok(CallerIdentity::Studio(label_slug));
            }
            Ok(CallerIdentity::Studio(other)) => {
                return Err(Error::PermissionDenied(format!(
                    "window {label:?} URL belongs to studio {other:?}"
                )));
            }
            Ok(CallerIdentity::Hub) => {
                // `studio-<slug>` whose URL was rewritten to `/index.html` can NEVER impersonate Hub.
                return Err(Error::PermissionDenied(format!(
                    "studio window {label:?} cannot claim Hub URL"
                )));
            }
            Err(_) if url == "about:blank" => {
                return Ok(CallerIdentity::Studio(label_slug));
            }
            Err(e) => return Err(e),
        }
    }

    if label != "main" {
        return Err(Error::PermissionDenied(format!(
            "unrecognized window label {label:?}"
        )));
    }

    if let Some(latched) = latched_main_studio {
        let latched_slug = valid_studio_slug_strict(latched).ok_or_else(|| {
            Error::PermissionDenied(format!("invalid latched studio {latched:?}"))
        })?;
        return match classify_caller_url(url) {
            Ok(CallerIdentity::Studio(url_slug)) if url_slug != latched_slug => {
                Err(Error::PermissionDenied(format!(
                    "latched studio {latched_slug:?} mismatches URL studio {url_slug:?}"
                )))
            }
            // Even if JS called `history.replaceState(null, '', '/index.html')` (classifying as Hub),
            // top-level `on_navigation` latched `latched_slug`, so caller stays `Studio(latched_slug)`!
            Ok(CallerIdentity::Studio(_)) | Ok(CallerIdentity::Hub) => {
                Ok(CallerIdentity::Studio(latched_slug))
            }
            Err(e) => Err(e),
        };
    }

    classify_caller_url(url)
}

fn resolve_webview_caller<R: Runtime>(
    webview: &Webview<R>,
    core: &PlatformCore,
) -> Result<CallerIdentity> {
    let url = webview.url().map(|u| u.to_string()).unwrap_or_default();
    let latched = core.latched_main_studio();
    resolve_caller_identity(webview.label(), &url, latched.as_deref())
}

fn caller_vault_key(caller_slug: &str) -> Result<String> {
    if crate::vault::studio_folder(caller_slug).is_ok() {
        return Ok(caller_slug.to_owned());
    }
    if crate::vault::is_valid_studio_slug(caller_slug) {
        return Ok(format!("apps/{caller_slug}"));
    }
    Err(Error::UnknownStudio(caller_slug.to_owned()))
}

fn is_clinical_imaging_extension(path: &Path) -> bool {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "svs" | "scn" | "ndpi" | "mrxs" | "dcm" | "qptiff" | "nii"
    )
}

pub(crate) fn enforce_studio_import_slug(
    caller: &CallerIdentity,
    requested: Option<String>,
) -> Result<Option<String>> {
    match caller {
        CallerIdentity::Hub => {
            if let Some(slug) = requested.as_deref().filter(|s| !s.trim().is_empty()) {
                crate::vault::studio_folder_path(slug)?;
            }
            Ok(requested)
        }
        CallerIdentity::Studio(caller_slug) => {
            let caller_key = caller_vault_key(caller_slug)?;
            let caller_folder = crate::vault::studio_folder_path(&caller_key)?;
            if let Some(req) = requested.as_deref().filter(|s| !s.trim().is_empty()) {
                let req_key = if req.eq_ignore_ascii_case(caller_slug) {
                    caller_key.clone()
                } else {
                    req.to_owned()
                };
                let req_folder = crate::vault::studio_folder_path(&req_key)?;
                if req_folder != caller_folder {
                    return Err(Error::PermissionDenied(format!(
                        "studio {caller_slug:?} cannot import or export into {req:?}"
                    )));
                }
            }
            Ok(Some(caller_key))
        }
    }
}

pub(crate) fn enforce_studio_vault_list(
    caller: &CallerIdentity,
    requested: Option<&str>,
) -> Result<Option<String>> {
    match caller {
        CallerIdentity::Hub => Ok(requested.map(str::to_owned)),
        CallerIdentity::Studio(caller_slug) => {
            let caller_key = caller_vault_key(caller_slug)?;
            let caller_folder = crate::vault::studio_folder_path(&caller_key)?;
            if let Some(req) = requested.filter(|s| !s.trim().is_empty()) {
                let req_key = if req.eq_ignore_ascii_case(caller_slug) {
                    caller_key.clone()
                } else {
                    req.to_owned()
                };
                let req_folder = crate::vault::studio_folder_path(&req_key)?;
                if req_folder != caller_folder {
                    return Err(Error::PermissionDenied(format!(
                        "studio {caller_slug:?} cannot list vault folder {req:?}"
                    )));
                }
            }
            Ok(Some(caller_key))
        }
    }
}

pub(crate) fn enforce_studio_vault_write(
    caller: &CallerIdentity,
    requested_studio: &str,
) -> Result<String> {
    match caller {
        CallerIdentity::Hub => {
            crate::vault::studio_folder_path(requested_studio)?;
            Ok(requested_studio.to_owned())
        }
        CallerIdentity::Studio(caller_slug) => {
            let caller_key = caller_vault_key(caller_slug)?;
            let caller_folder = crate::vault::studio_folder_path(&caller_key)?;
            let req_key = if requested_studio.trim().eq_ignore_ascii_case(caller_slug) {
                caller_key.clone()
            } else {
                requested_studio.to_owned()
            };
            let requested_folder = crate::vault::studio_folder_path(&req_key)?;
            if requested_folder == HANDOFF_FOLDER || requested_folder == REVIEWS_FOLDER {
                return Err(Error::PermissionDenied(format!(
                    "studio {caller_slug:?} cannot write directly into {requested_folder}"
                )));
            }
            if caller_folder != requested_folder {
                return Err(Error::PermissionDenied(format!(
                    "studio {caller_slug:?} cannot write into studio folder {requested_studio:?}"
                )));
            }
            Ok(caller_key)
        }
    }
}

pub(crate) fn enforce_studio_vault_read(
    caller: &CallerIdentity,
    vault: &Vault,
    resolved_path: &Path,
) -> Result<()> {
    let CallerIdentity::Studio(caller_slug) = caller else {
        return Ok(());
    };
    let caller_key = caller_vault_key(caller_slug)?;
    let caller_folder = crate::vault::studio_folder_path(&caller_key)?;
    if resolved_path.starts_with(vault.folder_dir(&caller_folder)) {
        return Ok(());
    }
    let handoff_dir = vault.folder_dir(HANDOFF_FOLDER);
    if resolved_path.starts_with(handoff_dir.join(UNROUTED_IMPORTS)) {
        if is_clinical_imaging_extension(resolved_path)
            && !caller_slug.eq_ignore_ascii_case("pixelogy")
        {
            return Err(Error::PermissionDenied(format!(
                "studio {caller_slug:?} cannot read clinical imaging files from Imports"
            )));
        }
        return Ok(());
    }
    if let Ok(rel) = resolved_path.strip_prefix(&handoff_dir) {
        let comps: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        // `Handoff/Runs/<runId>/osi-refs.json` addressed to `caller_slug`
        // Note: `Handoff/<uuid>/payload/*` is intentionally NOT readable via `vault_read_bytes`;
        // studios MUST go through `consume_handoff` so the SVG firewall & integrity checks run.
        if comps.len() == 3 && comps[0] == "Runs" && comps[2] == "osi-refs.json" {
            if let Ok(raw) =
                vault.read_resolved_bounded(resolved_path, "osi-refs.json", 4 * 1024 * 1024)
            {
                if let Ok(doc) = serde_json::from_slice::<serde_json::Value>(&raw) {
                    if doc
                        .get("studioSlug")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| s.eq_ignore_ascii_case(caller_slug))
                    {
                        return Ok(());
                    }
                }
            }
        }
    }
    Err(Error::PermissionDenied(format!(
        "studio {caller_slug:?} cannot read files outside its vault folder"
    )))
}

pub(crate) fn enforce_studio_list_handoffs(
    caller: &CallerIdentity,
    vault: &Vault,
    to_studio: Option<&str>,
) -> Result<Vec<HandoffPayload>> {
    match caller {
        CallerIdentity::Hub => handoff::list(vault, to_studio),
        CallerIdentity::Studio(caller_slug) => {
            if let Some(req) = to_studio.filter(|s| !s.trim().is_empty()) {
                if !req.eq_ignore_ascii_case(caller_slug) {
                    return Err(Error::PermissionDenied(format!(
                        "studio {caller_slug:?} cannot list handoffs addressed to {req:?}"
                    )));
                }
            }
            let all = handoff::list(vault, None)?;
            Ok(all
                .into_iter()
                .filter(|h| {
                    if to_studio.is_some_and(|s| !s.trim().is_empty()) {
                        h.to_studio.eq_ignore_ascii_case(caller_slug)
                    } else {
                        h.to_studio.eq_ignore_ascii_case(caller_slug)
                            || h.from_studio.eq_ignore_ascii_case(caller_slug)
                    }
                })
                .collect())
        }
    }
}

// ---------------------------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn get_system_info<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
) -> Result<SystemInfo> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let native = state.native.system_info().await?;
    let vault_root = match caller {
        CallerIdentity::Hub => state.core.vault().root().to_string_lossy().into_owned(),
        CallerIdentity::Studio(_) => "OSI-Vault".to_owned(),
    };
    Ok(SystemInfo {
        device_class: native.device_class,
        os_version: native.os_version,
        memory_tier_mb: native.memory_tier_mb,
        safe_area_insets: native.safe_area_insets,
        vault_root,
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
    match resolve_webview_caller(&webview, &state.core)? {
        CallerIdentity::Hub => {}
        CallerIdentity::Studio(caller) => {
            return Err(Error::PermissionDenied(format!(
                "studio {caller:?} cannot modify Strict Offline Mode (Hub shell only)"
            )));
        }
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    extensions: Option<Vec<String>>,
    multiple: Option<bool>,
    studio_slug: Option<String>,
) -> Result<Vec<PickedFile>> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let scoped_slug = enforce_studio_import_slug(&caller, studio_slug)?;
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
    blocking(move || core.import_staged(&staging, staged, scoped_slug.as_deref(), false)).await
}

#[command]
pub(crate) async fn pick_folder<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    purpose: Option<String>,
    studio_slug: Option<String>,
) -> Result<Option<PickedFile>> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let scoped_slug = enforce_studio_import_slug(&caller, studio_slug)?;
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
        blocking(move || core.import_staged(&staging, vec![staged], scoped_slug.as_deref(), true))
            .await?;
    Ok(imported.pop())
}

#[command]
pub(crate) async fn save_or_share_file<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    suggested_name: String,
    bytes_base64: String,
    mime_type: Option<String>,
    anchor_rect: Option<AnchorRect>,
) -> Result<ShareResult> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    if let CallerIdentity::Studio(ref slug) = caller {
        if state.core.strict_offline() {
            return Err(Error::PermissionDenied(format!(
                "studio {slug:?} cannot export via external share sheet while Strict Offline Mode is active"
            )));
        }
    }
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    studio_slug: Option<String>,
) -> Result<Vec<PickedFile>> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let scoped = enforce_studio_vault_list(&caller, studio_slug.as_deref())?;
    let core = state.core.clone();
    blocking(move || core.vault().list(scoped.as_deref())).await
}

#[command]
pub(crate) async fn vault_read_bytes<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    path: String,
) -> Result<VaultReadResult> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let core = state.core.clone();
    blocking(move || {
        let resolved = core.vault().resolve_existing(&path)?;
        enforce_studio_vault_read(&caller, core.vault(), &resolved)?;
        let bytes = core
            .vault()
            .read_resolved_bounded(&resolved, &path, MAX_READ_BYTES)?;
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
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let resolved_studio_key = enforce_studio_vault_write(&caller, &studio_slug)?;
    let core = state.core.clone();
    blocking(move || {
        let bytes = decode_b64("bytesBase64", &bytes_base64, MAX_READ_BYTES as usize)?;
        core.vault()
            .write_bytes(&resolved_studio_key, &relative_name, &bytes)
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    mut payload: MultiUtiClipboardPayload,
) -> Result<OkResult> {
    let _caller = resolve_webview_caller(&webview, &state.core)?;
    validate_clipboard_payload(&payload)?;
    if let Some(ref svg) = payload.svg_string {
        let sanitized = crate::svg_firewall::sanitize_svg(svg.as_bytes())?;
        if !sanitized.dropped_visuals.is_empty() {
            return Err(Error::InvalidArgument(format!(
                "clipboard SVG uses unsupported features: {}",
                sanitized.dropped_visuals.join(", ")
            )));
        }
        payload.svg_string = Some(sanitized.clean);
    }
    if state.core.strict_offline() {
        payload.local_only = Some(true);
    }
    state.native.write_clipboard(payload).await?;
    Ok(OkResult { ok: true })
}

#[command]
pub(crate) async fn capture_lab_image<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    options: Option<LabImageCaptureOptions>,
) -> Result<Option<LabImageCaptureResult>> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let target_studio = match caller {
        CallerIdentity::Hub => "pixelogy",
        CallerIdentity::Studio(ref slug) if slug == "pixelogy" => "pixelogy",
        CallerIdentity::Studio(ref slug) if slug == "cytocount" => "cytocount",
        CallerIdentity::Studio(ref slug) => {
            return Err(Error::PermissionDenied(format!(
                "studio {slug:?} cannot write lab camera captures into Imaging or CellCounts"
            )));
        }
    };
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
        core.import_capture_for_studio(&staging, captured, label.as_deref(), target_studio)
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
) -> Result<VideoExportCapabilities> {
    let _caller = resolve_webview_caller(&webview, &state.core)?;
    state.native.video_probe().await
}

#[command]
pub(crate) async fn video_export_start<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    mut request: VideoExportStartRequest,
) -> Result<VideoExportSession> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    request.studio_slug = enforce_studio_import_slug(&caller, request.studio_slug)?;
    let owner = match caller {
        CallerIdentity::Hub => None,
        CallerIdentity::Studio(slug) => Some(slug),
    };
    let caps = state.native.video_probe().await?;
    crate::video::validate_request(&request)?;
    if !caps.supports(request.format) {
        return Err(Error::VideoExport(format!(
            "{:?} encoding is not available on this device (see video_export_probe)",
            request.format
        )));
    }
    let session = state.core.start_video_with_owner(request, owner)?;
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

fn verify_video_session_owner(
    caller: &CallerIdentity,
    session_owner: Option<&str>,
) -> Result<()> {
    if let CallerIdentity::Studio(slug) = caller {
        if session_owner != Some(slug.as_str()) {
            return Err(Error::PermissionDenied(format!(
                "studio {slug:?} does not own this video export session"
            )));
        }
    }
    Ok(())
}

#[command]
pub(crate) async fn video_export_push_frame<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
    frame_index: u32,
    rgba_base64: String,
) -> Result<()> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let expected = {
        let videos = state.core.videos();
        let session = videos.get(&session_id)?;
        verify_video_session_owner(&caller, session.owner.as_deref())?;
        session.frame_len()
    };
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
) -> Result<VideoExportFinishResult> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let session = {
        let mut videos = state.core.videos();
        let existing = videos.get(&session_id)?;
        verify_video_session_owner(&caller, existing.owner.as_deref())?;
        videos.take_for_finish(&session_id)?
    };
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    session_id: String,
) -> Result<()> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let session = {
        let mut videos = state.core.videos();
        if let Ok(existing) = videos.get(&session_id) {
            verify_video_session_owner(&caller, existing.owner.as_deref())?;
        }
        videos.take_for_cancel(&session_id)
    };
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
    if let CallerIdentity::Studio(caller) = resolve_webview_caller(&webview, &state.core)? {
        if !input.from_studio.eq_ignore_ascii_case(&caller) {
            return Err(Error::PermissionDenied(format!(
                "studio {caller:?} cannot spoof handoff from {:?}",
                input.from_studio
            )));
        }
    }
    let core = state.core.clone();
    let payload = blocking(move || handoff::create(core.vault(), input)).await?;
    let ev = PlatformCore::handoff_event(&payload);
    // Target ONLY the Hub shell (`main`) and the intended destination studio window (`studio-<to>`),
    // never broadcasting handoff UUIDs or paths to unrelated open studio windows.
    let _ = app.emit_to("main", "osi:handoff-received", ev.clone());
    let dest_label = format!("studio-{}", payload.to_studio);
    let _ = app.emit_to(&dest_label, "osi:handoff-received", ev);
    Ok(payload)
}

#[command]
pub(crate) async fn consume_handoff<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    handoff_id: String,
) -> Result<ConsumedHandoff> {
    let expected_consumer = match resolve_webview_caller(&webview, &state.core)? {
        CallerIdentity::Hub => None,
        CallerIdentity::Studio(slug) => Some(slug),
    };
    let core = state.core.clone();
    blocking(move || {
        let (payload, bytes) =
            handoff::consume_for_caller(core.vault(), &handoff_id, expected_consumer.as_deref())?;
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    to_studio: Option<String>,
) -> Result<Vec<HandoffPayload>> {
    let caller = resolve_webview_caller(&webview, &state.core)?;
    let core = state.core.clone();
    blocking(move || enforce_studio_list_handoffs(&caller, core.vault(), to_studio.as_deref()))
        .await
}

// ---------------------------------------------------------------------------------------------
// Haptics & on-demand resources
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn trigger_haptic<R: Runtime>(
    _app: AppHandle<R>,
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    style: Option<HapticStyle>,
) -> Result<()> {
    let _caller = resolve_webview_caller(&webview, &state.core)?;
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
    webview: Webview<R>,
    state: State<'_, OsiPlatform<R>>,
    tag: String,
) -> Result<OdrPackResult> {
    let _caller = resolve_webview_caller(&webview, &state.core)?;
    validate_odr_tag(&tag)?;
    let allow_download = !state.core.strict_offline();
    state.native.ensure_odr_pack(&tag, allow_download).await
}

// ---------------------------------------------------------------------------------------------
// osi-live-v2 Apple Pencil Companion & AR Bench Capture Pre-Flight
// ---------------------------------------------------------------------------------------------

#[command]
pub(crate) async fn live_v2_sign_envelope<R: Runtime>(
    _app: AppHandle<R>,
    _state: State<'_, OsiPlatform<R>>,
    input: live_v2::SignOsiEnvelopeInput,
    secret: String,
) -> Result<live_v2::OsiSignedEnvelopeV2> {
    live_v2::sign_osi_envelope(input, secret.as_bytes())
}

#[command]
pub(crate) async fn live_v2_verify_envelope<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    envelope: live_v2::OsiSignedEnvelopeV2,
    secret: String,
    options: Option<live_v2::VerifyOsiEnvelopeOptions>,
) -> Result<live_v2::VerifiedOsiEnvelopeResult> {
    let strict_offline = state.core.strict_offline();
    let opts = options.unwrap_or_default();
    let mut guard = state.core.live_v2_replay();
    live_v2::verify_osi_envelope(&envelope, secret.as_bytes(), &opts, Some(&mut guard), strict_offline)
}

#[command]
pub(crate) async fn create_ios_pairing_challenge<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    input: Option<live_v2::CreateIosPairingChallengeInput>,
) -> Result<live_v2::CreatedIosPairingChallenge> {
    let strict_offline = state.core.strict_offline();
    live_v2::create_ios_pairing_challenge(input.unwrap_or_default(), strict_offline)
}

#[command]
pub(crate) async fn verify_ios_pairing_ack<R: Runtime>(
    _app: AppHandle<R>,
    state: State<'_, OsiPlatform<R>>,
    challenge: live_v2::IosQrPairingChallengeV2,
    ack: live_v2::IosQrPairingAckV2,
    now_ms: Option<i64>,
) -> Result<live_v2::VerifiedIosPairingSession> {
    let strict_offline = state.core.strict_offline();
    live_v2::verify_ios_pairing_ack(&challenge, &ack, now_ms, strict_offline)
}

#[command]
pub(crate) async fn validate_pencil_stroke_batch<R: Runtime>(
    _app: AppHandle<R>,
    _state: State<'_, OsiPlatform<R>>,
    input: live_v2::PencilStrokeBatchInput,
) -> Result<live_v2::PencilStrokeBatchResult> {
    live_v2::validate_and_batch_pencil_strokes(input)
}

#[command]
pub(crate) async fn rectify_quad_homography_params<R: Runtime>(
    _app: AppHandle<R>,
    _state: State<'_, OsiPlatform<R>>,
    input: live_v2::QuadHomographyInput,
) -> Result<live_v2::QuadHomographyResult> {
    live_v2::rectify_quad_homography_params(input)
}

#[command]
pub(crate) async fn evaluate_capture_glare_and_scale<R: Runtime>(
    _app: AppHandle<R>,
    _state: State<'_, OsiPlatform<R>>,
    input: live_v2::CapturePreflightInput,
) -> Result<live_v2::CapturePreflightResult> {
    live_v2::evaluate_capture_glare_and_scale(input)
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
    fn caller_identity_is_fail_closed_and_defeats_replacestate_and_encoding_bypasses() {
        // Canonical Hub routes
        assert_eq!(
            classify_caller_url("tauri://localhost").unwrap(),
            CallerIdentity::Hub
        );
        assert_eq!(
            classify_caller_url("tauri://localhost/").unwrap(),
            CallerIdentity::Hub
        );
        assert_eq!(
            classify_caller_url("tauri://localhost/index.html").unwrap(),
            CallerIdentity::Hub
        );
        assert_eq!(
            classify_caller_url("http://localhost:5180/index.html").unwrap(),
            CallerIdentity::Hub
        );

        // Canonical & disguised studio routes MUST classify as Studio (NEVER Hub)
        for (url, expected_slug) in [
            (
                "tauri://localhost/studios/flowcyto/index.html?file=a.fcs",
                "flowcyto",
            ),
            ("osiapp://sigcurve/index.html", "sigcurve"),
            ("OSIAPP://SigCurve/index.html", "sigcurve"),
            ("http://osiapp.sigcurve.localhost/index.html", "sigcurve"),
            ("tauri://localhost/Studios/pstash/index.html", "pstash"),
            ("tauri://localhost/%73tudios/pstash/index.html", "pstash"),
            ("tauri://localhost//studios/pstash/index.html", "pstash"),
        ] {
            assert_eq!(
                classify_caller_url(url).unwrap(),
                CallerIdentity::Studio(expected_slug.into()),
                "failed on {url}"
            );
        }

        // Foreign origins (including public https://app.openscienceinfra.com & bare osiapp.<slug>),
        // arbitrary ports, userinfo `@`, dot segments, double-encoding, and `about:blank` MUST fail closed
        for bad in [
            "",
            "about:blank",
            "https://evil.example/index.html",
            "https://app.openscienceinfra.com/index.html",
            "https://app.openscienceinfra.com/studios/CytoCount/",
            "https://osiapp.hub/index.html",
            "http://osiapp.sigcurve/index.html",
            "http://localhost:9999/index.html",
            "http://localhost:80@evil.com/index.html",
            "http://127.0.0.1:80@evil.com/",
            "http://localhost:99999/index.html",
            "tauri://localhost/./studios/pstash/index.html",
            "tauri://localhost/studios/pstash/../index.html",
            "tauri://localhost/%2573tudios/pstash/index.html",
            "tauri://localhost/studios/hub/index.html",
            "file:///etc/passwd",
        ] {
            assert!(
                classify_caller_url(bad).is_err(),
                "expected fail-closed rejection for {bad}"
            );
        }

        // iOS `history.replaceState(null, '', '/index.html')` cannot escape latched top-level studio
        assert_eq!(
            resolve_caller_identity("main", "tauri://localhost/index.html", Some("pstash"))
                .unwrap(),
            CallerIdentity::Studio("pstash".into())
        );
        // Desktop `studio-pstash` window rewriting URL to `/index.html` is rejected
        assert!(
            resolve_caller_identity("studio-pstash", "tauri://localhost/index.html", None).is_err()
        );
    }

    #[test]
    fn studio_isolation_enforced_across_vault_handoffs_and_reviews() {
        let dir = tempfile::tempdir().unwrap();
        let core = PlatformCore::new(
            dir.path().join("OSI-Vault"),
            dir.path().join("settings.json"),
        )
        .unwrap();
        let pstash_file = core
            .vault()
            .write_bytes("pstash", "pUC19.dna", b"DNA")
            .unwrap();
        let clinical_file = core
            .vault()
            .write_bytes("pixelogy", "patient_01.svs", b"SVS-PHI")
            .unwrap();

        let pstash_caller = CallerIdentity::Studio("pstash".into());
        let figsmith_caller = CallerIdentity::Studio("figsmith".into());
        let hub_caller = CallerIdentity::Hub;

        // 1. Vault list isolation
        assert_eq!(
            enforce_studio_vault_list(&pstash_caller, None).unwrap(),
            Some("pstash".into())
        );
        assert!(enforce_studio_vault_list(&pstash_caller, Some("pixelogy")).is_err());

        // 2. Vault read isolation
        let resolved_own = core.vault().resolve_existing(&pstash_file.path).unwrap();
        let resolved_clin = core.vault().resolve_existing(&clinical_file.path).unwrap();
        assert!(enforce_studio_vault_read(&pstash_caller, core.vault(), &resolved_own).is_ok());
        assert!(enforce_studio_vault_read(&pstash_caller, core.vault(), &resolved_clin).is_err());
        assert!(enforce_studio_vault_read(&hub_caller, core.vault(), &resolved_clin).is_ok());

        // 3. Vault write & Reviews isolation (Hub can write Reviews, studios cannot!)
        assert!(enforce_studio_vault_write(&hub_caller, "reviews").is_ok());
        assert!(core
            .vault()
            .write_bytes("reviews", "a1/review.json", b"{\"decision\":\"approved\"}")
            .is_ok());
        assert!(enforce_studio_vault_write(&pstash_caller, "reviews").is_err());
        assert!(enforce_studio_vault_write(&pstash_caller, "handoff").is_err());
        assert!(enforce_studio_vault_write(&pstash_caller, "pixelogy").is_err());
        assert!(enforce_studio_vault_write(&pstash_caller, "pstash").is_ok());

        // 4. Handoff list & consume isolation
        let ho = handoff::create(
            core.vault(),
            CreateHandoffInput {
                from_studio: "pstash".into(),
                to_studio: "figsmith".into(),
                mime_type: "image/svg+xml".into(),
                label: "map".into(),
                file_name: "map.svg".into(),
                bytes_base64: B64.encode(b"<svg/>"),
                metadata: None,
                payload_contract: None,
                clean_sha256: None,
                source_sha256: None,
                source_uri: None,
                source_rev: None,
                app_version: None,
                recipe_sha256: None,
                raw_input_sha256s: None,
                run_id: None,
                design_ref: None,
                calibration: None,
                style_contract: None,
                attached_files: None,
            },
        )
        .unwrap();

        let sigcurve_caller = CallerIdentity::Studio("sigcurve".into());
        assert!(enforce_studio_list_handoffs(&sigcurve_caller, core.vault(), None)
            .unwrap()
            .is_empty());
        assert!(
            enforce_studio_list_handoffs(&sigcurve_caller, core.vault(), Some("figsmith")).is_err()
        );
        assert_eq!(
            enforce_studio_list_handoffs(&figsmith_caller, core.vault(), None)
                .unwrap()
                .len(),
            1
        );
        // Unrelated studio cannot steal/consume FigSmith's handoff
        assert!(handoff::consume_for_caller(
            core.vault(),
            &ho.handoff_id,
            Some("sigcurve")
        )
        .is_err());
        // Neither sender nor recipient studio can bypass `consume_handoff` via raw `vault_read_bytes`
        // on `Handoff/<uuid>/payload/*`!
        let resolved_raw_payload = core.vault().resolve_existing(&ho.file_path).unwrap();
        assert!(
            enforce_studio_vault_read(&pstash_caller, core.vault(), &resolved_raw_payload).is_err()
        );
        assert!(
            enforce_studio_vault_read(&figsmith_caller, core.vault(), &resolved_raw_payload)
                .is_err()
        );

        // Clinical WSI file in `Handoff/Imports` cannot be read by non-`pixelogy` studios
        let imports_dir = core.vault().folder_dir(HANDOFF_FOLDER).join(UNROUTED_IMPORTS);
        std::fs::create_dir_all(&imports_dir).unwrap();
        let unrouted_clin = imports_dir.join("slide_mrn.scn");
        std::fs::write(&unrouted_clin, b"CLINICAL-SCN").unwrap();
        assert!(enforce_studio_vault_read(&pstash_caller, core.vault(), &unrouted_clin).is_err());
        assert!(enforce_studio_vault_read(
            &CallerIdentity::Studio("pixelogy".into()),
            core.vault(),
            &unrouted_clin
        )
        .is_ok());

        // Intended recipient consumes cleanly and gets sanitized SVG
        let (_, consumed_bytes) =
            handoff::consume_for_caller(core.vault(), &ho.handoff_id, Some("figsmith")).unwrap();
        assert_eq!(
            consumed_bytes,
            crate::svg_firewall::sanitize_svg(b"<svg/>")
                .unwrap()
                .clean
                .as_bytes()
        );
    }
}
