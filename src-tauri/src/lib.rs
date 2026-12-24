//! Unified Tauri v2 iOS & iPadOS host for Open Science Infra.
//!
//! Architecture:
//! - Mounts `tauri-plugin-osi-platform` (shared Files/iCloud, Share Sheet, multi-UTI UIPasteboard,
//!   16-bit lab camera capture, AVAssetWriter hardware MP4/GIF/WebP export, Apple Pencil, haptics,
//!   Jetsam memory guard, and ODR loader).
//! - Mounts each enabled studio plugin (`plugin:<slug>|*`) with zero command name collisions.
//! - Injects `window.__OSI_HOST__` before page scripts so every studio switches seamlessly into
//!   unified mobile mode while preserving standalone desktop builds unchanged.

use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "ios"))]
use std::sync::Arc;
use std::sync::Mutex;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[cfg(not(target_os = "ios"))]
pub mod desktop;
mod generated_routing;

#[derive(Default)]
pub(crate) struct PendingOpenFiles(pub(crate) Mutex<Vec<OpenFileEventPayload>>);

pub(crate) fn is_hub_caller(label: &str, url: &str) -> bool {
    #[cfg(not(target_os = "ios"))]
    {
        matches!(
            osi_supervisor::Caller::identify(label, url),
            Ok(osi_supervisor::Caller::Hub)
        )
    }
    #[cfg(target_os = "ios")]
    {
        if label != "main" {
            return false;
        }
        let Some((scheme, rest)) = url.split_once("://") else {
            return false;
        };
        let rest = rest.split(['?', '#']).next().unwrap_or_default();
        let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
        let scheme = scheme.to_ascii_lowercase();
        let host = host.to_ascii_lowercase();
        let ok_origin = matches!(
            (scheme.as_str(), host.as_str()),
            ("tauri", "localhost") | ("http" | "https", "tauri.localhost")
        ) || (scheme == "http"
            && (host == "localhost"
                || host == "127.0.0.1"
                || host.starts_with("localhost:")
                || host.starts_with("127.0.0.1:")));
        if !ok_origin {
            return false;
        }
        let trimmed = path.trim_matches('/');
        trimmed.is_empty() || trimmed.eq_ignore_ascii_case("index.html")
    }
}

pub(crate) fn drain_pending_open_files_for_caller<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    pending: &PendingOpenFiles,
) -> std::result::Result<Vec<OpenFileEventPayload>, String> {
    let caller_url = webview.url().map(|u| u.to_string()).unwrap_or_default();
    if !is_hub_caller(webview.label(), &caller_url) {
        return Err("forbidden: hub-only command".to_owned());
    }
    Ok(pending
        .0
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default())
}

#[tauri::command]
fn osi_host_drain_pending_open_files<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, PendingOpenFiles>,
) -> std::result::Result<Vec<OpenFileEventPayload>, String> {
    drain_pending_open_files_for_caller(&webview, state.inner())
}

/// Extension-to-studio router generated 1:1 from `studios.lock.json` via `sync-studios.mjs`.
pub fn route_extension_to_studio(ext: &str) -> Option<&'static str> {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if clean.is_empty() {
        return None;
    }
    generated_routing::CANONICAL_EXTENSION_ROUTES
        .iter()
        .find(|(e, _)| *e == clean.as_str())
        .map(|(_, studio)| *studio)
}

/// Custom URL scheme router (`pstash://`, `flowcyto://`, `pixelogy://`, `cytocount://`, etc.)
/// generated 1:1 from `studios.lock.json`.
pub fn route_url_scheme_to_studio(scheme: &str) -> Option<&'static str> {
    let clean = scheme.trim().to_ascii_lowercase();
    generated_routing::CANONICAL_URL_SCHEMES
        .iter()
        .find(|(s, _)| *s == clean.as_str())
        .map(|(_, studio)| *studio)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileEventPayload {
    pub path: String,
    pub extension: String,
    pub target_studio: Option<String>,
}

/// Initialization script injected before every page in the iOS/iPadOS WKWebView so any mounted
/// studio detects `window.__OSI_HOST__` synchronously at module evaluation time.
#[cfg(target_os = "ios")]
const OSI_HOST_INIT_SCRIPT: &str = r##"
(function () {
  if (window.__OSI_HOST__) return;
  var path = window.location.pathname || "/";
  var match = path.match(/\/studios\/([a-z0-9_-]+)\//i);
  var slug = match ? match[1].toLowerCase() : "hub";
  var params = new URLSearchParams(window.location.search || "");
  var isPad = /iPad/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  window.__OSI_HOST__ = Object.freeze({
    schemaVersion: 1,
    hostVersion: "0.1.0",
    platform: isPad ? "ipados" : "ios",
    studioSlug: slug,
    vaultRoot: "OSI-Vault",
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    applePencilConnected: isPad,
    pendingOpenFile: params.get("file"),
    pendingHandoffId: params.get("handoff"),
    pendingRunId: params.get("run"),
    returnToHub: function () {
      document.documentElement.style.transition = "opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "0";
      setTimeout(function () { window.location.href = "/index.html"; }, 120);
    },
    openStudio: async function (targetSlug, options) {
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set("handoff", options.handoffId);
      if (options && options.filePath) qs.set("file", options.filePath);
      if (options && options.runId) qs.set("run", options.runId);
      var suffix = qs.toString() ? ("?" + qs.toString()) : "";
      document.documentElement.style.transition = "opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "0";
      setTimeout(function () {
        window.location.href = "/studios/" + encodeURIComponent(targetSlug) + "/index.html" + suffix;
      }, 120);
    }
  });
  document.documentElement.classList.add("osi-mobile-host");
  document.documentElement.dataset.osiStudio = slug;
  // Eliminate WKWebView white flash and smoothly reveal each page at 120Hz.
  document.documentElement.style.backgroundColor = "#050608";
  if (slug !== "hub") {
    document.documentElement.style.opacity = "0";
    requestAnimationFrame(function () {
      document.documentElement.style.transition = "opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "1";
    });
  }
})();
"##;

pub(crate) fn enabled_studios() -> Vec<&'static str> {
    let mut studios = Vec::new();
    #[cfg(feature = "studio-pstash")]
    studios.push("pstash");
    #[cfg(feature = "studio-flowcyto")]
    studios.push("flowcyto");
    #[cfg(feature = "studio-pixelogy")]
    studios.push("pixelogy");
    // CytoCount is a zero-Rust static web studio bundled in every build.
    studios.push("cytocount");
    #[cfg(feature = "studio-bondsmith")]
    studios.push("bondsmith");
    #[cfg(feature = "studio-sigcurve")]
    studios.push("sigcurve");
    #[cfg(feature = "studio-figsmith")]
    studios.push("figsmith");
    studios
}

#[tauri::command]
fn osi_host_enabled_studios() -> Vec<&'static str> {
    enabled_studios()
}

pub(crate) fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default().manage(PendingOpenFiles::default());

    #[cfg(target_os = "ios")]
    {
        builder = builder
            .plugin(tauri_plugin_osi_platform::init())
            .invoke_handler(tauri::generate_handler![
                osi_host_enabled_studios,
                osi_host_drain_pending_open_files
            ]);
    }

    #[cfg(not(target_os = "ios"))]
    {
        let hub_config = desktop::default_hub_config()
            .expect("error while resolving Open Science Infra desktop HubConfig");
        builder = builder
            .manage(desktop::LaunchedStudioWindows::default())
            .plugin(tauri_plugin_osi_platform::init_with_strict_offline_hook(
                Arc::new(desktop::sync_strict_offline_change),
            ))
            .plugin(tauri_plugin_osi::init())
            // Registers `plugin:osi-store|*` AND the desktop `osiapp://` custom URI scheme
            // handler (`register_uri_scheme_protocol("osiapp", ...)`) backed by `DynamicStore`
            // and `OsiAppProtocolHandler` (strict path containment, window binding, and CSP).
            .plugin(tauri_plugin_osi_store::init(hub_config))
            .invoke_handler(tauri::generate_handler![
                osi_host_enabled_studios,
                osi_host_drain_pending_open_files,
                desktop::osi_host_open_studio_window
            ]);
    }

    #[cfg(feature = "studio-pstash")]
    {
        builder = builder.plugin(tauri_plugin_pstash::init());
    }
    #[cfg(feature = "studio-flowcyto")]
    {
        builder = builder.plugin(tauri_plugin_flowcyto::init());
    }
    #[cfg(feature = "studio-pixelogy")]
    {
        builder = tauri_plugin_pixelogy::register_protocol(
            builder.plugin(tauri_plugin_pixelogy::init()),
        );
    }
    #[cfg(feature = "studio-bondsmith")]
    {
        builder = builder.plugin(tauri_plugin_bondsmith::init());
    }
    #[cfg(feature = "studio-sigcurve")]
    {
        builder = builder.plugin(tauri_plugin_sigcurve::init());
    }
    #[cfg(feature = "studio-figsmith")]
    {
        builder = tauri_plugin_figsmith::register_protocol(
            builder.plugin(tauri_plugin_figsmith::init()),
        );
    }

    let app = builder
        .setup(|app| {
            #[cfg(target_os = "ios")]
            let init_script = OSI_HOST_INIT_SCRIPT.to_owned();
            #[cfg(not(target_os = "ios"))]
            let init_script = {
                use tauri_plugin_osi::OsiExt;
                use tauri_plugin_osi_platform::OsiPlatformExt;
                let vault_root = app.osi_platform().vault_root();
                if std::env::var_os("OSI_PRIVACY_POLICY")
                    .filter(|v| !v.is_empty())
                    .is_none()
                    && !vault_root.join(".osi").join("privacy.yaml").exists()
                {
                    let _ = tauri_plugin_osi_platform::settings::write_vault_privacy_strict_offline(
                        &vault_root,
                        app.osi_platform().strict_offline(),
                    );
                }
                let strict_offline =
                    app.osi().privacy_tier() == osi_core::privacy::PrivacyTier::StrictOffline;
                desktop::hub_init_script(strict_offline)
            };

            // Create main window programmatically with `initialization_script` so
            // `window.__OSI_HOST__` is guaranteed to exist BEFORE any studio script runs.
            if app.get_webview_window("main").is_none() {
                let mut wb = WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::App("index.html".into()),
                )
                .initialization_script(&init_script);
                #[cfg(not(target_os = "ios"))]
                {
                    wb = wb.on_navigation(|url| desktop::allow_main_window_navigation(url.as_str()));
                }
                #[cfg(not(mobile))]
                {
                    wb = wb.title("Open Science Infra").inner_size(1194.0, 834.0);
                }
                wb.build()?;
            } else if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval(&init_script);
            }
            Ok(())
        })
        .build(app_context())
        .expect("error while building Open Science Infra application");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = &event {
            for url in urls {
                let payload = if url.scheme() == "file" {
                    url.to_file_path().ok().map(|path| {
                        let ext = path
                            .extension()
                            .map(|e| e.to_string_lossy().to_ascii_lowercase())
                            .unwrap_or_default();
                        let target_studio = route_extension_to_studio(&ext).map(String::from);
                        OpenFileEventPayload {
                            path: path.to_string_lossy().into_owned(),
                            extension: ext,
                            target_studio,
                        }
                    })
                } else {
                    route_url_scheme_to_studio(url.scheme()).map(|target| OpenFileEventPayload {
                        path: url.to_string(),
                        extension: String::new(),
                        target_studio: Some(target.to_string()),
                    })
                };
                if let Some(ev) = payload {
                    if let Ok(mut q) = app_handle.state::<PendingOpenFiles>().0.lock() {
                        q.push(ev.clone());
                    }
                    let _ = app_handle.emit_to("main", "osi:open-file", ev);
                }
            }
        }
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_all_seven_studio_extensions_and_heic_csv() {
        assert_eq!(route_extension_to_studio("dna"), Some("pstash"));
        assert_eq!(route_extension_to_studio(".AB1"), Some("pstash"));
        assert_eq!(route_extension_to_studio("fcs"), Some("flowcyto"));
        assert_eq!(route_extension_to_studio("wsp"), Some("flowcyto"));
        assert_eq!(route_extension_to_studio("tiff"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("czi"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("HEIC"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("heif"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("chemz"), Some("bondsmith"));
        assert_eq!(route_extension_to_studio("jdx"), Some("bondsmith"));
        assert_eq!(route_extension_to_studio("pzfx"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("prism"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("csv"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("tsv"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("figsmith"), Some("figsmith"));
        assert_eq!(route_extension_to_studio("svg"), Some("figsmith"));
        assert_eq!(route_extension_to_studio("unknown"), None);
    }

    #[test]
    fn routes_custom_url_schemes_and_includes_cytocount() {
        assert_eq!(route_url_scheme_to_studio("pstash"), Some("pstash"));
        assert_eq!(route_url_scheme_to_studio("FlowCyto"), Some("flowcyto"));
        assert_eq!(route_url_scheme_to_studio("pixelogy"), Some("pixelogy"));
        assert_eq!(route_url_scheme_to_studio("cytocount"), Some("cytocount"));
        assert_eq!(route_url_scheme_to_studio("bondsmith"), Some("bondsmith"));
        assert_eq!(route_url_scheme_to_studio("sigcurve"), Some("sigcurve"));
        assert_eq!(route_url_scheme_to_studio("figsmith"), Some("figsmith"));
        assert!(osi_host_enabled_studios().contains(&"cytocount"));
        assert!(generated_routing::CANONICAL_STUDIO_FOLDERS
            .iter()
            .any(|(slug, folder)| *slug == "cytocount" && *folder == "CellCounts"));
    }
}
