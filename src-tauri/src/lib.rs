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
use std::sync::Mutex;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[derive(Default)]
struct PendingOpenFiles(Mutex<Vec<OpenFileEventPayload>>);

#[tauri::command]
fn osi_host_drain_pending_open_files(state: State<'_, PendingOpenFiles>) -> Vec<OpenFileEventPayload> {
    state
        .0
        .lock()
        .map(|mut q| std::mem::take(&mut *q))
        .unwrap_or_default()
}

/// Extension-to-studio router aligned with `studios.lock.json`.
pub fn route_extension_to_studio(ext: &str) -> Option<&'static str> {
    match ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "pstash" | "dna" | "rna" | "prot" | "ftrs" | "gb" | "gbk" | "genbank" | "ape" | "fa"
        | "fasta" | "fna" | "faa" | "fastq" | "fq" | "ab1" | "abi" | "scf" | "ztr" | "gff"
        | "gff3" | "xdna" | "embl" | "sbol" => Some("pstash"),

        "fcs" | "wsp" | "flowcyto" => Some("flowcyto"),

        "tif" | "tiff" | "ome" | "czi" | "nd2" | "lif" | "svs" | "qptiff" | "dcm" | "nii"
        | "dng" => Some("pixelogy"),

        "chem" | "chemz" | "mol" | "sdf" | "cdxml" | "cdx" | "jdx" | "dx" | "fid" => {
            Some("bondsmith")
        }

        "sigcurve" | "pzfx" | "prism" | "csv" | "tsv" | "xlsx" => Some("sigcurve"),

        "figsmith" | "figsmithz" | "svg" => Some("figsmith"),

        _ => None,
    }
}

/// Custom URL scheme router (`pstash://`, `flowcyto://`, `pixelogy://`, etc.).
pub fn route_url_scheme_to_studio(scheme: &str) -> Option<&'static str> {
    match scheme.to_ascii_lowercase().as_str() {
        "pstash" => Some("pstash"),
        "flowcyto" => Some("flowcyto"),
        "pixelogy" => Some("pixelogy"),
        "bondsmith" => Some("bondsmith"),
        "sigcurve" => Some("sigcurve"),
        "figsmith" => Some("figsmith"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileEventPayload {
    pub path: String,
    pub extension: String,
    pub target_studio: Option<String>,
}

/// Initialization script injected before every page in the WKWebView so any mounted
/// studio detects `window.__OSI_HOST__` synchronously at module evaluation time.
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
    returnToHub: function () {
      document.documentElement.style.transition = "opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "0";
      setTimeout(function () { window.location.href = "/index.html"; }, 120);
    },
    openStudio: async function (targetSlug, options) {
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set("handoff", options.handoffId);
      if (options && options.filePath) qs.set("file", options.filePath);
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

#[tauri::command]
fn osi_host_enabled_studios() -> Vec<&'static str> {
    let mut studios = Vec::new();
    #[cfg(feature = "studio-pstash")]
    studios.push("pstash");
    #[cfg(feature = "studio-flowcyto")]
    studios.push("flowcyto");
    #[cfg(feature = "studio-pixelogy")]
    studios.push("pixelogy");
    #[cfg(feature = "studio-bondsmith")]
    studios.push("bondsmith");
    #[cfg(feature = "studio-sigcurve")]
    studios.push("sigcurve");
    #[cfg(feature = "studio-figsmith")]
    studios.push("figsmith");
    studios
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(PendingOpenFiles::default())
        .plugin(tauri_plugin_osi_platform::init())
        .invoke_handler(tauri::generate_handler![
            osi_host_enabled_studios,
            osi_host_drain_pending_open_files
        ]);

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
            // Create main window programmatically with `initialization_script` so
            // `window.__OSI_HOST__` is guaranteed to exist BEFORE any studio script runs.
            if app.get_webview_window("main").is_none() {
                let mut wb = WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::App("index.html".into()),
                )
                .initialization_script(OSI_HOST_INIT_SCRIPT);
                #[cfg(not(mobile))]
                {
                    wb = wb.title("Open Science Infra").inner_size(1194.0, 834.0);
                }
                wb.build()?;
            } else if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval(OSI_HOST_INIT_SCRIPT);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Open Science Infra iOS application");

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
                    let _ = app_handle.emit("osi:open-file", ev);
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
    fn routes_all_six_studio_extensions() {
        assert_eq!(route_extension_to_studio("dna"), Some("pstash"));
        assert_eq!(route_extension_to_studio(".AB1"), Some("pstash"));
        assert_eq!(route_extension_to_studio("fcs"), Some("flowcyto"));
        assert_eq!(route_extension_to_studio("wsp"), Some("flowcyto"));
        assert_eq!(route_extension_to_studio("tiff"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("czi"), Some("pixelogy"));
        assert_eq!(route_extension_to_studio("chemz"), Some("bondsmith"));
        assert_eq!(route_extension_to_studio("jdx"), Some("bondsmith"));
        assert_eq!(route_extension_to_studio("pzfx"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("prism"), Some("sigcurve"));
        assert_eq!(route_extension_to_studio("figsmith"), Some("figsmith"));
        assert_eq!(route_extension_to_studio("svg"), Some("figsmith"));
        assert_eq!(route_extension_to_studio("unknown"), None);
    }

    #[test]
    fn routes_custom_url_schemes() {
        assert_eq!(route_url_scheme_to_studio("pstash"), Some("pstash"));
        assert_eq!(route_url_scheme_to_studio("FlowCyto"), Some("flowcyto"));
        assert_eq!(route_url_scheme_to_studio("pixelogy"), Some("pixelogy"));
        assert_eq!(route_url_scheme_to_studio("bondsmith"), Some("bondsmith"));
        assert_eq!(route_url_scheme_to_studio("sigcurve"), Some("sigcurve"));
        assert_eq!(route_url_scheme_to_studio("figsmith"), Some("figsmith"));
    }
}
