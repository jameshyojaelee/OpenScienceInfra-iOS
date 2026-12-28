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
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[cfg(not(target_os = "ios"))]
pub mod desktop;
mod generated_routing;

pub(crate) const MAX_PENDING_OPEN_FILES: usize = 256;
pub(crate) const MAX_OPENED_URL_LEN: usize = 4096;

/// Per-process secret token authorizing ONLY the Rust host (via `window.eval`) to toggle the
/// closure-private `osiStrictOfflineLocked` guard inside the `main` WebView without exposing
/// any mutable toggle to page scripts.
pub(crate) struct StrictOfflineControlToken(pub(crate) String);

impl Default for StrictOfflineControlToken {
    fn default() -> Self {
        Self::generate()
    }
}

impl StrictOfflineControlToken {
    pub(crate) fn generate() -> Self {
        let mut bytes = [0u8; 16];
        #[cfg(unix)]
        let filled = std::fs::File::open("/dev/urandom")
            .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes))
            .is_ok();
        #[cfg(not(unix))]
        let filled = false;
        if !filled {
            use std::collections::hash_map::RandomState;
            use std::hash::{BuildHasher, Hasher};
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            for chunk in bytes.chunks_mut(8) {
                let mut h = RandomState::new().build_hasher();
                h.write_u128(now);
                h.write_u32(std::process::id());
                let v = h.finish().to_le_bytes();
                chunk.copy_from_slice(&v[..chunk.len()]);
            }
        }
        let mut hex = String::with_capacity(32);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{b:02x}");
        }
        Self(hex)
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Default)]
pub(crate) struct PendingOpenFiles(pub(crate) Mutex<Vec<OpenFileEventPayload>>);

impl PendingOpenFiles {
    pub(crate) fn push_bounded(&self, ev: OpenFileEventPayload) {
        if let Ok(mut q) = self.0.lock() {
            if q.len() >= MAX_PENDING_OPEN_FILES {
                let excess = q.len() + 1 - MAX_PENDING_OPEN_FILES;
                q.drain(0..excess);
            }
            q.push(ev);
        }
    }
}

pub(crate) fn is_hub_caller_with_latch(
    label: &str,
    url: &str,
    latched_main_studio: Option<&str>,
) -> bool {
    if latched_main_studio.is_some() {
        return false;
    }
    #[cfg(not(target_os = "ios"))]
    {
        matches!(
            osi_supervisor::Caller::identify(label, url),
            Ok(osi_supervisor::Caller::Hub)
        ) && matches!(
            tauri_plugin_osi_platform::resolve_caller_identity(label, url, None),
            Ok(tauri_plugin_osi_platform::CallerIdentity::Hub)
        )
    }
    #[cfg(target_os = "ios")]
    {
        matches!(
            tauri_plugin_osi_platform::resolve_caller_identity(label, url, None),
            Ok(tauri_plugin_osi_platform::CallerIdentity::Hub)
        )
    }
}

#[allow(dead_code)]
pub(crate) fn is_hub_caller(label: &str, url: &str) -> bool {
    is_hub_caller_with_latch(label, url, None)
}

pub(crate) const IOS_TRANSITION_LATCH: &str = "__transition__";
pub(crate) const IOS_UNTRUSTED_LATCH: &str = "__untrusted__";

/// Provisional `on_navigation` latch transition for iOS `"main"`:
/// - Never clears an active studio latch to `None` before the Hub document finishes loading
///   (defeating `location.href = "/index.html"; window.stop()` / HTTP 204 provisional-abort races).
/// - Latches `Studio(slug)` immediately when leaving Hub (`None`), and enters a fail-closed
///   `__transition__` sentinel on cross-studio navigations until `PageLoadEvent::Finished`.
#[allow(dead_code)]
pub(crate) fn next_ios_latch_on_navigation(
    current_latch: Option<&str>,
    target: &tauri_plugin_osi_platform::CallerIdentity,
) -> Option<String> {
    use tauri_plugin_osi_platform::CallerIdentity;
    match target {
        CallerIdentity::Hub => current_latch.map(str::to_owned),
        CallerIdentity::Studio(slug) => match current_latch {
            None => Some(slug.clone()),
            Some(cur) if cur == slug => Some(slug.clone()),
            Some(_) => Some(IOS_TRANSITION_LATCH.to_owned()),
        },
    }
}

/// Committed `PageLoadEvent::Finished` latch transition for iOS `"main"`:
/// Only clears to `None` once the committed document URL is verified as `CallerIdentity::Hub`.
#[allow(dead_code)]
pub(crate) fn next_ios_latch_on_page_load_finished(committed_url: &str) -> Option<String> {
    use tauri_plugin_osi_platform::{classify_caller_url, CallerIdentity};
    match classify_caller_url(committed_url) {
        Ok(CallerIdentity::Hub) => None,
        Ok(CallerIdentity::Studio(slug)) => Some(slug),
        Err(_) => Some(IOS_UNTRUSTED_LATCH.to_owned()),
    }
}

pub(crate) fn drain_pending_open_files_for_caller<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    pending: &PendingOpenFiles,
) -> std::result::Result<Vec<OpenFileEventPayload>, String> {
    let caller_url = webview.url().map(|u| u.to_string()).unwrap_or_default();
    let latched = webview
        .app_handle()
        .try_state::<tauri_plugin_osi_platform::OsiPlatform<R>>()
        .and_then(|p| p.core().latched_main_studio());
    if !is_hub_caller_with_latch(webview.label(), &caller_url, latched.as_deref()) {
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

/// Extension-to-studio router combining `studios.lock.json` (`generated_routing.rs`) with
/// the canonical Vault extension map (`vault::folder_for_extension`) so every Vault-accepted
/// scientific format (`xls`, `pdb`, `cif`, `smi`, `pdf`, `eps`, `gff3`, `sbol`, `mnova`, `txt`, etc.)
/// routes 1:1 to its owning studio.
pub fn route_extension_to_studio(ext: &str) -> Option<&'static str> {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if clean.is_empty() {
        return None;
    }
    if let Some((_, studio)) = generated_routing::CANONICAL_EXTENSION_ROUTES
        .iter()
        .find(|(e, _)| *e == clean.as_str())
    {
        return Some(*studio);
    }
    match tauri_plugin_osi_platform::vault::folder_for_extension(&clean)? {
        "Plasmids" => Some("pstash"),
        "Cytometry" => Some("flowcyto"),
        "Imaging" => Some("pixelogy"),
        "CellCounts" => Some("cytocount"),
        "Chemistry" => Some("bondsmith"),
        "Stats" => Some("sigcurve"),
        "Figures" => Some("figsmith"),
        _ => None,
    }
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

pub(crate) const STRICT_OFFLINE_EGRESS_LOCK_SCRIPT: &str = r##"(function () {
  var CONTROL_TOKEN = "__OSI_STRICT_OFFLINE_TOKEN__";
  var CSP_CONTENT = "connect-src 'self' ipc: http://ipc.localhost tauri://localhost https://tauri.localhost osiapp: http://osiapp.localhost https://osiapp.localhost bioimg: http://bioimg.localhost https://bioimg.localhost figasset: http://figasset.localhost https://figasset.localhost; form-action 'none'; frame-src osiwidget: http://osiwidget.localhost https://osiwidget.localhost";
  var osiStrictOfflineLocked = true;
  function ensureStrictOfflineCspMeta() {
    try {
      if (!osiStrictOfflineLocked) return true;
      if (typeof document === "undefined" || !document) return false;
      if (document.querySelector && document.querySelector('meta[data-osi-strict-offline="1"]')) return true;
      var target = document.head || document.getElementsByTagName("head")[0] || null;
      if (!target) return false;
      var m = document.createElement("meta");
      m.setAttribute("http-equiv", "Content-Security-Policy");
      m.setAttribute("data-osi-strict-offline", "1");
      m.setAttribute("content", CSP_CONTENT);
      target.insertBefore(m, target.firstChild);
      return true;
    } catch (_) {
      return false;
    }
  }
  function removeStrictOfflineCspMeta() {
    try {
      if (typeof document === "undefined" || !document || !document.querySelectorAll) return;
      var nodes = document.querySelectorAll('meta[data-osi-strict-offline="1"]');
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i] && nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
      }
    } catch (_) {}
  }
  function scheduleStrictOfflineCspMeta() {
    if (!ensureStrictOfflineCspMeta() && typeof document !== "undefined" && document) {
      try {
        document.addEventListener("DOMContentLoaded", ensureStrictOfflineCspMeta, { once: true });
        window.addEventListener("load", ensureStrictOfflineCspMeta, { once: true });
        if (typeof MutationObserver === "function") {
          var obs = new MutationObserver(function () {
            if (ensureStrictOfflineCspMeta()) {
              try { obs.disconnect(); } catch (_) {}
            }
          });
          obs.observe(document.documentElement || document, { childList: true, subtree: true });
        }
      } catch (_) {}
    }
  }
  if (window.__OSI_STRICT_OFFLINE_LOCKED__) {
    if (typeof window.__OSI_SYNC_STRICT_OFFLINE__ === "function" && CONTROL_TOKEN !== "__OSI_STRICT_OFFLINE_TOKEN__") {
      window.__OSI_SYNC_STRICT_OFFLINE__(CONTROL_TOKEN, true);
    } else {
      scheduleStrictOfflineCspMeta();
    }
    return;
  }
  Object.defineProperty(window, "__OSI_STRICT_OFFLINE_LOCKED__", { value: true, configurable: false, writable: false });
  scheduleStrictOfflineCspMeta();
  if (CONTROL_TOKEN !== "__OSI_STRICT_OFFLINE_TOKEN__") {
    var syncStrictOffline = function (token, enabled) {
      if (token !== CONTROL_TOKEN) return false;
      osiStrictOfflineLocked = Boolean(enabled);
      if (osiStrictOfflineLocked) {
        scheduleStrictOfflineCspMeta();
      } else {
        removeStrictOfflineCspMeta();
      }
      return true;
    };
    try {
      Object.defineProperty(window, "__OSI_SYNC_STRICT_OFFLINE__", {
        value: syncStrictOffline,
        configurable: false,
        writable: false,
        enumerable: false
      });
    } catch (_) {}
  }
  function isAllowedOfflineUrl(raw) {
    try {
      var u = new URL(String(raw), window.location.href);
      var p = u.protocol.toLowerCase();
      var h = u.hostname.toLowerCase();
      if (p === "ws:" || p === "wss:") {
        return h === "ipc.localhost" || h === "tauri.localhost";
      }
      if (u.origin === window.location.origin) return true;
      if (p === "ipc:" || p === "tauri:" || p === "osiapp:" || p === "osiwidget:" || p === "bioimg:" || p === "figasset:" || p === "blob:" || p === "data:") return true;
      if ((p === "http:" || p === "https:") && (h === "ipc.localhost" || h === "tauri.localhost" || h === "bioimg.localhost" || h === "figasset.localhost" || h === "osiapp.localhost" || h === "osiwidget.localhost" || /^osiapp\.[a-z0-9-]+\.localhost$/.test(h))) return true;
      return false;
    } catch (_) {
      return false;
    }
  }
  var origFetch = window.fetch;
  if (typeof origFetch === "function") {
    var lockedFetch = function (input, init) {
      if (osiStrictOfflineLocked) {
        var url = (typeof input === "string" || input instanceof URL) ? String(input) : (input && input.url ? input.url : "");
        if (!isAllowedOfflineUrl(url)) {
          return Promise.reject(new TypeError("Strict Offline Mode blocked external network request"));
        }
      }
      return origFetch.call(this, input, init);
    };
    try { Object.defineProperty(window, "fetch", { value: lockedFetch, configurable: false, writable: false }); } catch (_) { window.fetch = lockedFetch; }
  }
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
    var origOpen = XMLHttpRequest.prototype.open;
    var lockedOpen = function (method, url) {
      if (osiStrictOfflineLocked && !isAllowedOfflineUrl(url)) {
        throw new Error("Strict Offline Mode blocked external XMLHttpRequest");
      }
      return origOpen.apply(this, arguments);
    };
    try { Object.defineProperty(XMLHttpRequest.prototype, "open", { value: lockedOpen, configurable: false, writable: false }); } catch (_) { XMLHttpRequest.prototype.open = lockedOpen; }
  }
  if (typeof navigator !== "undefined") {
    var origBeacon = typeof navigator.sendBeacon === "function" ? navigator.sendBeacon : null;
    var lockedBeacon = function (url, data) {
      if (osiStrictOfflineLocked) return false;
      return origBeacon ? origBeacon.call(this, url, data) : false;
    };
    try {
      if (typeof Navigator !== "undefined" && Navigator.prototype) {
        Object.defineProperty(Navigator.prototype, "sendBeacon", { value: lockedBeacon, configurable: false, writable: false });
      }
    } catch (_) {}
    try { Object.defineProperty(navigator, "sendBeacon", { value: lockedBeacon, configurable: false, writable: false }); } catch (_) {}
  }
  if (typeof window.WebSocket === "function") {
    var OrigWebSocket = window.WebSocket;
    var LockedWebSocket = function (url, protocols) {
      if (osiStrictOfflineLocked && !isAllowedOfflineUrl(url)) {
        throw new DOMException("Strict Offline Mode blocked external WebSocket", "SecurityError");
      }
      return arguments.length > 1 ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
    };
    LockedWebSocket.prototype = OrigWebSocket.prototype;
    LockedWebSocket.CONNECTING = OrigWebSocket.CONNECTING;
    LockedWebSocket.OPEN = OrigWebSocket.OPEN;
    LockedWebSocket.CLOSING = OrigWebSocket.CLOSING;
    LockedWebSocket.CLOSED = OrigWebSocket.CLOSED;
    try { Object.defineProperty(window, "WebSocket", { value: LockedWebSocket, configurable: false, writable: false }); } catch (_) { window.WebSocket = LockedWebSocket; }
  }
  if (typeof window.EventSource === "function") {
    var OrigEventSource = window.EventSource;
    var LockedEventSource = function (url, eventSourceInitDict) {
      if (osiStrictOfflineLocked && !isAllowedOfflineUrl(url)) {
        throw new DOMException("Strict Offline Mode blocked external EventSource", "SecurityError");
      }
      return arguments.length > 1 ? new OrigEventSource(url, eventSourceInitDict) : new OrigEventSource(url);
    };
    LockedEventSource.prototype = OrigEventSource.prototype;
    try { Object.defineProperty(window, "EventSource", { value: LockedEventSource, configurable: false, writable: false }); } catch (_) { window.EventSource = LockedEventSource; }
  }
})();
"##;

pub(crate) fn strict_offline_egress_lock_script(control_token: &str) -> String {
    STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.replace("__OSI_STRICT_OFFLINE_TOKEN__", control_token)
}

pub(crate) fn strict_offline_egress_sync_script(control_token: &str, enabled: bool) -> String {
    let flag = if enabled { "true" } else { "false" };
    let token_json = serde_json::to_string(control_token).unwrap_or_else(|_| "\"\"".to_owned());
    format!(
        "(function(){{if(typeof window.__OSI_SYNC_STRICT_OFFLINE__==='function'){{window.__OSI_SYNC_STRICT_OFFLINE__({token_json},{flag});}}}})();"
    )
}

/// Initialization script injected before every page in the iOS/iPadOS WKWebView so any mounted
/// studio detects `window.__OSI_HOST__` synchronously at module evaluation time.
#[cfg(target_os = "ios")]
fn ios_host_init_script(strict_offline: bool, control_token: &str) -> String {
    let lock_prefix = if strict_offline {
        strict_offline_egress_lock_script(control_token)
    } else {
        String::new()
    };
    let strict_lit = if strict_offline { "true" } else { "false" };
    format!(
        r##"{lock_prefix}(function () {{
  if (window.__OSI_HOST__) return;
  var rawPath = window.location.pathname || "/";
  var decodedPath = rawPath;
  try {{ decodedPath = decodeURIComponent(rawPath); }} catch (_) {{ decodedPath = "/__invalid__"; }}
  var segs = decodedPath.split("/").filter(Boolean);
  var slug = "untrusted";
  if (segs.length === 0 || (segs.length === 1 && segs[0].toLowerCase() === "index.html")) {{
    slug = "hub";
  }} else if (segs[0].toLowerCase() === "studios" && segs[1] && /^[a-z0-9][a-z0-9-]{{0,63}}$/i.test(segs[1]) && segs[1].toLowerCase() !== "hub" && segs.indexOf(".") === -1 && segs.indexOf("..") === -1) {{
    slug = segs[1].toLowerCase();
  }}
  if (slug !== "hub" && window.history) {{
    var deriveTargetSlug = function (rawP) {{
      if (typeof rawP !== "string" || rawP.indexOf("\\") !== -1) return "untrusted";
      var dec = "";
      try {{ dec = decodeURIComponent(rawP || "/"); }} catch (_) {{ return "untrusted"; }}
      if (!dec || dec.indexOf("\\") !== -1 || /[\u0000-\u001f\u007f]/.test(dec)) return "untrusted";
      var parts = dec.split("/").filter(Boolean);
      if (parts.indexOf(".") !== -1 || parts.indexOf("..") !== -1) return "untrusted";
      if (parts.length >= 2 && parts[0].toLowerCase() === "studios" && /^[a-z0-9][a-z0-9-]{{0,63}}$/i.test(parts[1]) && parts[1].toLowerCase() !== "hub") {{
        return parts[1].toLowerCase();
      }}
      return "untrusted";
    }};
    var guardHistory = function (orig) {{
      return function (state, title, url) {{
        if (url != null) {{
          var next = new URL(String(url), window.location.href);
          if (slug === "untrusted" || next.origin !== window.location.origin || deriveTargetSlug(next.pathname) !== slug) {{
            throw new DOMException("Studio cannot rewrite URL outside its studio scope", "SecurityError");
          }}
        }}
        return orig.apply(this, arguments);
      }};
    }};
    var proto = (typeof History !== "undefined" && History.prototype) ? History.prototype : null;
    if (proto && typeof proto.replaceState === "function") {{
      var lockedReplace = guardHistory(proto.replaceState);
      try {{ Object.defineProperty(proto, "replaceState", {{ value: lockedReplace, configurable: false, writable: false }}); }} catch (_) {{}}
      try {{ Object.defineProperty(window.history, "replaceState", {{ value: lockedReplace, configurable: false, writable: false }}); }} catch (_) {{}}
    }}
    if (proto && typeof proto.pushState === "function") {{
      var lockedPush = guardHistory(proto.pushState);
      try {{ Object.defineProperty(proto, "pushState", {{ value: lockedPush, configurable: false, writable: false }}); }} catch (_) {{}}
      try {{ Object.defineProperty(window.history, "pushState", {{ value: lockedPush, configurable: false, writable: false }}); }} catch (_) {{}}
    }}
  }}
  var params = new URLSearchParams(window.location.search || "");
  var isPad = /iPad/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  window.__OSI_HOST__ = Object.freeze({{
    schemaVersion: 1,
    hostVersion: "0.1.0",
    platform: isPad ? "ipados" : "ios",
    studioSlug: slug,
    vaultRoot: "OSI-Vault",
    safeAreaInsets: {{ top: 0, right: 0, bottom: 0, left: 0 }},
    applePencilConnected: isPad,
    capabilities: Object.freeze({{
      isolatedWindow: false,
      nativeSidecars: false,
      uvPython: false,
      r2LazyBundles: false,
      strictOfflineEnforced: {strict_lit},
      customProtocol: "tauri"
    }}),
    pendingOpenFile: params.get("file"),
    pendingHandoffId: params.get("handoff"),
    pendingRunId: params.get("run"),
    returnToHub: function () {{
      document.documentElement.style.transition = "opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "0";
      setTimeout(function () {{ window.location.href = "/index.html"; }}, 120);
    }},
    openStudio: async function (targetSlug, options) {{
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set("handoff", options.handoffId);
      if (options && options.filePath) qs.set("file", options.filePath);
      if (options && options.runId) qs.set("run", options.runId);
      var suffix = qs.toString() ? ("?" + qs.toString()) : "";
      document.documentElement.style.transition = "opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "0";
      setTimeout(function () {{
        window.location.href = "/studios/" + encodeURIComponent(targetSlug) + "/index.html" + suffix;
      }}, 120);
    }}
  }});
  document.documentElement.classList.add("osi-mobile-host");
  document.documentElement.dataset.osiStudio = slug;
  document.documentElement.style.backgroundColor = "#050608";
  if (slug !== "hub") {{
    document.documentElement.style.opacity = "0";
    requestAnimationFrame(function () {{
      document.documentElement.style.transition = "opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)";
      document.documentElement.style.opacity = "1";
    }});
  }}
}})();
"##
    )
}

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

pub(crate) fn enabled_studios_for_caller<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
) -> std::result::Result<Vec<&'static str>, String> {
    let caller_url = webview.url().map(|u| u.to_string()).unwrap_or_default();
    let latched = webview
        .app_handle()
        .try_state::<tauri_plugin_osi_platform::OsiPlatform<R>>()
        .and_then(|p| p.core().latched_main_studio());
    if !is_hub_caller_with_latch(webview.label(), &caller_url, latched.as_deref()) {
        return Err("forbidden: hub-only command".to_owned());
    }
    Ok(enabled_studios())
}

#[tauri::command]
fn osi_host_enabled_studios<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
) -> std::result::Result<Vec<&'static str>, String> {
    enabled_studios_for_caller(&webview)
}

pub(crate) fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(PendingOpenFiles::default())
        .manage(StrictOfflineControlToken::generate());

    #[cfg(target_os = "ios")]
    {
        builder = builder
            .plugin(tauri_plugin_osi_platform::init_with_strict_offline_hook(
                Arc::new(|app, enabled| {
                    if let Some(win) = app.get_webview_window("main") {
                        let token = app
                            .try_state::<StrictOfflineControlToken>()
                            .map(|t| t.as_str().to_owned())
                            .unwrap_or_default();
                        if enabled {
                            let _ = win.eval(&strict_offline_egress_lock_script(&token));
                        } else if !token.is_empty() {
                            let _ = win.eval(&strict_offline_egress_sync_script(&token, false));
                        }
                    }
                }),
            ))
            .invoke_handler(tauri::generate_handler![
                osi_host_enabled_studios,
                osi_host_drain_pending_open_files
            ]);
    }

    #[cfg(not(target_os = "ios"))]
    {
        let hub_config = desktop::default_hub_config()
            .expect("error while resolving Open Science Infra desktop HubConfig");
        let agent_config = desktop::default_agent_config()
            .expect("error while resolving Open Science Infra desktop AgentConfig");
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
            // Registers Hub-only `plugin:osi-agent|*` AND the read-only `osiwidget://` protocol
            // serving compile-time bundled MCP-Apps widgets inside sandboxed iframes.
            .plugin(tauri_plugin_osi_agent::init(agent_config))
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
            {
                use tauri_plugin_osi_platform::OsiPlatformExt;
                let vault_root = app.osi_platform().vault_root();
                if std::env::var_os("OSI_PRIVACY_POLICY")
                    .filter(|v| !v.is_empty())
                    .is_none()
                    && !vault_root.join(".osi").join("privacy.yaml").exists()
                {
                    let _ =
                        tauri_plugin_osi_platform::settings::write_vault_privacy_strict_offline(
                            &vault_root,
                            app.osi_platform().strict_offline(),
                        );
                }
            }
            let control_token = app
                .state::<StrictOfflineControlToken>()
                .as_str()
                .to_owned();
            #[cfg(target_os = "ios")]
            let init_script = {
                use tauri_plugin_osi_platform::OsiPlatformExt;
                ios_host_init_script(app.osi_platform().strict_offline(), &control_token)
            };
            #[cfg(not(target_os = "ios"))]
            let init_script = {
                use tauri_plugin_osi::OsiExt;
                let strict_offline =
                    app.osi().privacy_tier() == osi_core::privacy::PrivacyTier::StrictOffline;
                desktop::hub_init_script_with_token(strict_offline, &control_token)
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
                #[cfg(target_os = "ios")]
                {
                    let app_for_nav = app.handle().clone();
                    let app_for_load = app.handle().clone();
                    wb = wb
                        .on_navigation(move |url| {
                            use tauri_plugin_osi_platform::{classify_caller_url, OsiPlatformExt};
                            match classify_caller_url(url.as_str()) {
                                Ok(target) => {
                                    let core = app_for_nav.osi_platform().core();
                                    let cur = core.latched_main_studio();
                                    let next =
                                        next_ios_latch_on_navigation(cur.as_deref(), &target);
                                    core.set_latched_main_studio(next);
                                    true
                                }
                                Err(_) => false,
                            }
                        })
                        .on_page_load(move |window, payload| {
                            use tauri_plugin_osi_platform::OsiPlatformExt;
                            let token = app_for_load
                                .try_state::<StrictOfflineControlToken>()
                                .map(|t| t.as_str().to_owned())
                                .unwrap_or_default();
                            if app_for_load.osi_platform().strict_offline() {
                                let _ = window.eval(&strict_offline_egress_lock_script(&token));
                            } else if !token.is_empty() {
                                let _ = window.eval(&strict_offline_egress_sync_script(&token, false));
                            }
                            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                                let committed = window
                                    .url()
                                    .map(|u| u.to_string())
                                    .unwrap_or_else(|_| payload.url().to_string());
                                let next = next_ios_latch_on_page_load_finished(&committed);
                                app_for_load
                                    .osi_platform()
                                    .core()
                                    .set_latched_main_studio(next);
                            }
                        });
                }
                #[cfg(not(target_os = "ios"))]
                {
                    let app_for_load = app.handle().clone();
                    wb = wb
                        .on_navigation(|url| desktop::allow_main_window_navigation(url.as_str()))
                        .on_page_load(move |window, _payload| {
                            use tauri_plugin_osi::OsiExt;
                            let token = app_for_load
                                .try_state::<StrictOfflineControlToken>()
                                .map(|t| t.as_str().to_owned())
                                .unwrap_or_default();
                            if app_for_load.osi().privacy_tier()
                                == osi_core::privacy::PrivacyTier::StrictOffline
                            {
                                let _ = window.eval(&strict_offline_egress_lock_script(&token));
                            } else if !token.is_empty() {
                                let _ = window.eval(&strict_offline_egress_sync_script(&token, false));
                            }
                        });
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
                let raw_url = url.as_str();
                if raw_url.len() > MAX_OPENED_URL_LEN
                    || raw_url.bytes().any(|b| b.is_ascii_control())
                {
                    continue;
                }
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
                    app_handle
                        .state::<PendingOpenFiles>()
                        .push_bounded(ev.clone());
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
        assert!(enabled_studios().contains(&"cytocount"));
        assert!(generated_routing::CANONICAL_STUDIO_FOLDERS
            .iter()
            .any(|(slug, folder)| *slug == "cytocount" && *folder == "CellCounts"));
    }

    #[test]
    fn ios_navigation_latch_defeats_provisional_abort_and_cross_studio_races() {
        use tauri_plugin_osi_platform::{resolve_caller_identity, CallerIdentity};

        // 1. Hub -> Studio("pstash") immediately latches "pstash".
        let latch = next_ios_latch_on_navigation(None, &CallerIdentity::Studio("pstash".into()));
        assert_eq!(latch.as_deref(), Some("pstash"));

        // 2. Provisional navigation to Hub (`/index.html`) followed by `window.stop()` MUST keep
        // `"pstash"` latched until `PageLoadEvent::Finished` actually commits the Hub URL!
        let during_hub_provisional =
            next_ios_latch_on_navigation(latch.as_deref(), &CallerIdentity::Hub);
        assert_eq!(during_hub_provisional.as_deref(), Some("pstash"));
        assert!(!is_hub_caller_with_latch(
            "main",
            "tauri://localhost/index.html",
            during_hub_provisional.as_deref()
        ));
        assert_eq!(
            resolve_caller_identity(
                "main",
                "tauri://localhost/index.html",
                during_hub_provisional.as_deref()
            )
            .unwrap(),
            CallerIdentity::Studio("pstash".into())
        );

        // 3. Provisional cross-studio navigation (`pstash` -> `pixelogy`) enters fail-closed
        // `__transition__` sentinel so neither studio can impersonate the other via `window.stop()`.
        let during_cross_studio = next_ios_latch_on_navigation(
            latch.as_deref(),
            &CallerIdentity::Studio("pixelogy".into()),
        );
        assert_eq!(during_cross_studio.as_deref(), Some(IOS_TRANSITION_LATCH));
        assert!(resolve_caller_identity(
            "main",
            "tauri://localhost/studios/pixelogy/index.html",
            during_cross_studio.as_deref()
        )
        .is_err());

        // 4. Only `PageLoadEvent::Finished` on the committed URL clears or updates the latch.
        assert_eq!(
            next_ios_latch_on_page_load_finished("tauri://localhost/studios/pixelogy/index.html")
                .as_deref(),
            Some("pixelogy")
        );
        assert_eq!(
            next_ios_latch_on_page_load_finished("tauri://localhost/index.html"),
            None
        );
        assert_eq!(
            next_ios_latch_on_page_load_finished("about:blank").as_deref(),
            Some(IOS_UNTRUSTED_LATCH)
        );
    }

    #[test]
    fn strict_offline_egress_lock_covers_head_null_websocket_eventsource_and_form_action() {
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("DOMContentLoaded"));
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("MutationObserver"));
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("form-action 'none'"));
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("frame-src osiwidget: http://osiwidget.localhost https://osiwidget.localhost"));
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("LockedWebSocket"));
        assert!(STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.contains("LockedEventSource"));
        assert!(
            STRICT_OFFLINE_EGRESS_LOCK_SCRIPT
                .contains("Object.defineProperty(XMLHttpRequest.prototype, \"open\"")
        );
        // P1-2: tokenized unlock script allows host to unlock main on desktop toggle without exposing an unauthenticated unlock
        let tok = StrictOfflineControlToken::generate();
        assert_eq!(tok.as_str().len(), 32);
        let lock_js = strict_offline_egress_lock_script(tok.as_str());
        assert!(lock_js.contains(tok.as_str()));
        assert!(!lock_js.contains("__OSI_STRICT_OFFLINE_TOKEN__"));
        let unlock_js = strict_offline_egress_sync_script(tok.as_str(), false);
        assert!(unlock_js.contains("__OSI_SYNC_STRICT_OFFLINE__"));
        assert!(unlock_js.contains(tok.as_str()));
        assert!(unlock_js.contains(",false)"));
    }

    #[test]
    fn loop11_p1_3_routes_all_vault_extensions_one_to_one() {
        let vault_only_cases = [
            ("xls", "sigcurve"),
            ("txt", "sigcurve"),
            ("sav", "sigcurve"),
            ("pdb", "bondsmith"),
            ("cif", "bondsmith"),
            ("mmcif", "bondsmith"),
            ("smi", "bondsmith"),
            ("smiles", "bondsmith"),
            ("mol2", "bondsmith"),
            ("xyz", "bondsmith"),
            ("ser", "bondsmith"),
            ("mnova", "bondsmith"),
            ("pdf", "figsmith"),
            ("eps", "figsmith"),
            ("ai", "figsmith"),
            ("rna", "pstash"),
            ("prot", "pstash"),
            ("genbank", "pstash"),
            ("fa", "pstash"),
            ("gff3", "pstash"),
            ("sbol", "pstash"),
            ("snapgene", "pstash"),
            ("ndpi", "pixelogy"),
            ("mrxs", "pixelogy"),
            ("ims", "pixelogy"),
            ("oif", "pixelogy"),
            ("bmp", "pixelogy"),
        ];
        for (ext, expected) in vault_only_cases {
            assert_eq!(
                route_extension_to_studio(ext),
                Some(expected),
                "expected Vault extension .{ext} to route to {expected}"
            );
        }
    }
}
