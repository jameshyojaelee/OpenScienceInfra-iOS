//! Desktop-only (`#[cfg(not(target_os = "ios"))]`) OSI v2 host wiring:
//! - Resolves the desktop `HubConfig` for `tauri-plugin-osi-store` (which mounts `plugin:osi-store|*`
//!   and registers the `osiapp://` custom URI scheme handler backed by `DynamicStore` and
//!   `OsiAppProtocolHandler` with strict path containment and per-studio CSP headers).
//! - Generates the generalized desktop `window.__OSI_HOST__` v2 initialization script for the Hub
//!   shell (`platform: "macos" | "linux" | "windows"` and `capabilities`).
//! - Launches isolated per-studio desktop WebView windows from `WindowIsolationPolicy`
//!   (`withGlobalTauri: false`, dedicated profile dir `~/.osi/profiles/<slug>`, WKWebView/WebView2
//!   profile isolation, least-privilege dynamic `StudioCapability`, and top-level navigation fence).

use osi_core::{ErrorCode, OsiError, Result};
use osi_supervisor::store::{HostPlatform, Navigation, WindowIsolationPolicy, window_label_for};
use osi_supervisor::{Caller, HubBackend, HubConfig, default_osi_home};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::utils::acl::capability::Capability;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview, WebviewUrl, WebviewWindowBuilder};

#[derive(Debug, Clone, Default)]
pub struct StudioLaunchOptions {
    pub file_path: Option<String>,
    pub handoff_id: Option<String>,
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchedWindowMeta {
    pub app_id: String,
    pub version: String,
    pub strict_offline: bool,
    pub bundled: bool,
}

/// Tracks the security policy (`strict_offline`, bundle source, version) under which each open
/// `studio-*` window was launched so drift triggers immediate invalidation and recreation.
#[derive(Default)]
pub struct LaunchedStudioWindows(Mutex<HashMap<String, LaunchedWindowMeta>>);

impl LaunchedStudioWindows {
    pub fn record(&self, label: &str, meta: LaunchedWindowMeta) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(label.to_owned(), meta);
    }

    pub fn get(&self, label: &str) -> Option<LaunchedWindowMeta> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .cloned()
    }

    pub fn remove(&self, label: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchedStudioWindow {
    pub app_id: String,
    pub version: String,
    pub label: String,
    pub url: String,
    pub profile_dir: String,
    pub with_global_tauri: bool,
    pub strict_offline: bool,
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HubNavigationEvent {
    kind: &'static str,
    from_studio: String,
    url: String,
}

/// Closes/destroys every open `studio-*` window so no studio retains a stale online CSP or
/// outdated isolation policy after `strict_offline` changes.
pub fn close_all_studio_windows<R: Runtime>(app: &AppHandle<R>) -> usize {
    let labels: Vec<String> = app
        .webview_windows()
        .into_keys()
        .filter(|label| label.starts_with("studio-"))
        .collect();
    let mut closed = 0usize;
    for label in labels {
        if let Some(win) = app.get_webview_window(&label) {
            if win.destroy().is_err() {
                let _ = win.close();
            }
            closed += 1;
        }
        if let Some(tracker) = app.try_state::<LaunchedStudioWindows>() {
            tracker.remove(&label);
        }
    }
    closed
}

/// Desktop synchronization hook invoked synchronously whenever `plugin:osi-platform|set_strict_offline`
/// persists a new Strict Offline Mode value:
/// 1. Writes canonical `<vault>/.osi/privacy.yaml` on the shared `HubBackend` vault root.
/// 2. Synchronizes & refreshes `tauri-plugin-osi`'s live policy state.
/// 3. Kills all active non-local ACP sessions and locks cloud threads read-only in `AgentManager`.
/// 4. Locks or unlocks the `main` Hub WebView egress wrapper using the host-only control token.
/// 5. Closes all open `studio-*` windows so no studio keeps a stale CSP.
pub fn sync_strict_offline_change<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    if let Some(hub) = app.try_state::<HubBackend>() {
        let _ = tauri_plugin_osi::write_vault_privacy_policy(hub.vault_root(), enabled);
    }
    if let Some(osi) = app.try_state::<tauri_plugin_osi::OsiPlugin<R>>() {
        let _ = osi.sync_strict_offline(enabled);
    }
    if let Some(agent) = app.try_state::<osi_agent::AgentManager>() {
        let _ = agent.on_strict_offline_changed(enabled);
    }
    if let Some(main_win) = app.get_webview_window(osi_supervisor::HUB_WINDOW) {
        let token = app
            .try_state::<crate::StrictOfflineControlToken>()
            .map(|t| t.as_str().to_owned())
            .unwrap_or_default();
        if enabled {
            let script = if token.is_empty() {
                crate::STRICT_OFFLINE_EGRESS_LOCK_SCRIPT.to_owned()
            } else {
                crate::strict_offline_egress_lock_script(&token)
            };
            let _ = main_win.eval(&script);
        } else if !token.is_empty() {
            let _ = main_win.eval(&crate::strict_offline_egress_sync_script(&token, false));
        }
    }
    close_all_studio_windows(app);
}

fn escape_js_json(raw: &str) -> String {
    raw.replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn valid_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok()
}

/// Top-level `on_navigation` guard for the desktop Hub `main` window.
///
/// Refuses navigating `main` to `/studios/*` (in any spelling/encoding), any `osiapp://` or
/// `http(s)://osiapp.*` URL, or any foreign origin so no studio can ever run inside `main`.
pub fn allow_main_window_navigation(url: &str) -> bool {
    matches!(
        Caller::identify(osi_supervisor::HUB_WINDOW, url),
        Ok(Caller::Hub)
    )
}

/// Top-level `on_navigation` guard for isolated desktop studio windows (`studio-<slug>`).
///
/// Restricts `http://osiapp.<slug>.localhost` allowance to `#[cfg(target_os = "windows")]` ONLY
/// (never `http://osiapp.<slug>/` on macOS or Linux).
pub fn classify_studio_navigation(app_id: &str, bundled: bool, url: &str) -> Navigation {
    if url
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace() || b == b'\\')
    {
        return Navigation::Deny;
    }
    let Some((raw_scheme, rest)) = url.split_once("://") else {
        return Navigation::Deny;
    };
    let rest_no_qf = rest.split(['?', '#']).next().unwrap_or_default();
    let (raw_host, raw_path) = rest_no_qf.split_once('/').unwrap_or((rest_no_qf, ""));
    if raw_host.contains('@') {
        return Navigation::Deny;
    }
    let scheme = raw_scheme.to_ascii_lowercase();
    let host = raw_host.to_ascii_lowercase();
    let app_slug = app_id.to_ascii_lowercase();

    if scheme == "osiapp" {
        if host == "hub" {
            return Navigation::HubRequest;
        }
        if !bundled && host == app_slug {
            return Navigation::Allow;
        }
        return Navigation::Deny;
    }

    #[cfg(target_os = "windows")]
    if matches!(scheme.as_str(), "http" | "https") {
        if host == "osiapp.hub.localhost" {
            return Navigation::HubRequest;
        }
        if !bundled && host == format!("osiapp.{app_slug}.localhost") {
            return Navigation::Allow;
        }
    }

    if bundled {
        if host.starts_with("osiapp.") {
            return Navigation::Deny;
        }
        let is_local_app_origin = match scheme.as_str() {
            "tauri" => host == "localhost",
            "http" => {
                host == "localhost"
                    || host == "127.0.0.1"
                    || host.strip_prefix("localhost:").is_some_and(valid_port)
                    || host.strip_prefix("127.0.0.1:").is_some_and(valid_port)
                    || (cfg!(target_os = "windows") && host == "tauri.localhost")
            }
            "https" => cfg!(target_os = "windows") && host == "tauri.localhost",
            _ => false,
        };
        if is_local_app_origin
            && !raw_path.is_empty()
            && osi_core::caller::classify_caller_url(url)
                .ok()
                .flatten()
                .as_deref()
                == Some(app_slug.as_str())
        {
            return Navigation::Allow;
        }
    }

    Navigation::Deny
}

/// Locate the OpenScienceInfra workspace root containing `packs/` for desktop `HubBackend`.
pub fn resolve_desktop_repo_root() -> PathBuf {
    if let Some(env_root) = std::env::var_os("OSI_REPO_ROOT").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(env_root);
        if p.join("packs").is_dir() {
            return p;
        }
    }

    // Sibling repo layout in development checkouts: `<workspace>/OpenScienceInfra`.
    let dev_sibling = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../OpenScienceInfra");
    if dev_sibling.join("packs").is_dir() {
        return dev_sibling.canonicalize().unwrap_or(dev_sibling);
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(6) {
            if ancestor.join("packs").is_dir() && ancestor.join("schemas").is_dir() {
                return ancestor.to_path_buf();
            }
            let sibling = ancestor.join("OpenScienceInfra");
            if sibling.join("packs").is_dir() {
                return sibling;
            }
        }
    }

    default_osi_home().unwrap_or_else(|_| PathBuf::from("."))
}

/// Build the default desktop `HubConfig` for `tauri-plugin-osi-store`.
pub fn default_hub_config() -> Result<HubConfig> {
    let repo_root = resolve_desktop_repo_root();
    let cli_command = std::env::var_os("OSI_CLI_COMMAND")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    tauri_plugin_osi_store::default_config(repo_root, cli_command)
}

/// Build the default desktop `AgentConfig` for `tauri-plugin-osi-agent`.
pub fn default_agent_config() -> Result<osi_agent::AgentConfig> {
    let repo_root = resolve_desktop_repo_root();
    let cli_command = std::env::var_os("OSI_CLI_COMMAND")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    tauri_plugin_osi_agent::default_config(repo_root, cli_command)
}

/// Generalized `window.__OSI_HOST__` v2 initialization script for the desktop Hub `main` window.
pub fn hub_init_script(strict_offline: bool) -> String {
    hub_init_script_with_token(strict_offline, "__OSI_STRICT_OFFLINE_TOKEN__")
}

/// Generalized `window.__OSI_HOST__` v2 initialization script bound to a per-process host control token
/// so toggling `strict_offline` off on desktop cleanly unlocks `main`'s egress wrapper without restart.
pub fn hub_init_script_with_token(strict_offline: bool, control_token: &str) -> String {
    let platform = HostPlatform::current();
    let platform_str = match platform {
        HostPlatform::Macos => "macos",
        HostPlatform::Windows => "windows",
        HostPlatform::Linux => "linux",
        HostPlatform::Ios => "ios",
        HostPlatform::Ipados => "ipados",
    };
    let native_sidecars = matches!(platform, HostPlatform::Macos | HostPlatform::Linux);
    let capabilities = json!({
        "isolatedWindow": true,
        "nativeSidecars": native_sidecars,
        "uvPython": true,
        "r2LazyBundles": false,
        "strictOfflineEnforced": strict_offline,
        "customProtocol": "osiapp",
    });
    let host_version = env!("CARGO_PKG_VERSION");
    let capabilities_json = escape_js_json(
        &serde_json::to_string(&capabilities).unwrap_or_else(|_| "{}".to_owned()),
    );
    let offline_lock = if strict_offline {
        crate::strict_offline_egress_lock_script(control_token)
    } else {
        String::new()
    };

    format!(
        r##"{offline_lock}(function () {{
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
  var params = new URLSearchParams(window.location.search || "");
  var capabilities = Object.freeze({capabilities_json});
  var resolveBinaryUrl = function (relativePath) {{
    var parts = String(relativePath).split("/");
    if (parts.some(function (p) {{ return p === "" || p.startsWith(".") || /[\\:?#%\u0000-\u001f]/.test(p); }})) {{
      throw new TypeError("resolveBinaryUrl expects a plain path inside the studio bundle");
    }}
    var cleanPath = parts.map(encodeURIComponent).join("/");
    if (slug === "hub") {{
      return new URL("/" + cleanPath, window.location.href).href;
    }}
    return "osiapp://" + encodeURIComponent(slug) + "/" + cleanPath;
  }};
  window.__OSI_HOST__ = Object.freeze({{
    schemaVersion: 2,
    hostVersion: "{host_version}",
    platform: "{platform_str}",
    studioSlug: slug,
    vaultRoot: "OSI-Vault",
    safeAreaInsets: {{ top: 0, right: 0, bottom: 0, left: 0 }},
    applePencilConnected: false,
    capabilities: capabilities,
    resolveBinaryUrl: resolveBinaryUrl,
    pendingOpenFile: params.get("file"),
    pendingHandoffId: params.get("handoff"),
    pendingRunId: params.get("run"),
    returnToHub: function () {{
      window.location.href = "/index.html";
    }},
    openStudio: async function (targetSlug, options) {{
      var invoke = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
        || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
      if (!invoke || slug !== "hub") {{
        throw new Error("Desktop studio launcher requires the Hub window");
      }}
      var args = {{ slug: String(targetSlug), appId: String(targetSlug) }};
      if (options && options.handoffId) args.handoffId = String(options.handoffId);
      if (options && options.filePath) args.filePath = String(options.filePath);
      if (options && options.runId) args.runId = String(options.runId);
      await invoke("osi_host_open_studio_window", args);
    }}
  }});
  document.documentElement.classList.add("osi-desktop-host");
  document.documentElement.dataset.osiStudio = slug;
  document.documentElement.style.backgroundColor = "#050608";
}})();
"##
    )
}

const STRIP_GLOBAL_TAURI_SCRIPT: &str = "(() => {\n\
  try { delete window.__TAURI__; } catch (_) {}\n\
  try { delete window.__TAURI_IIFE__; } catch (_) {}\n\
  for (const key of ['__TAURI__', '__TAURI_IIFE__']) {\n\
    try {\n\
      Object.defineProperty(window, key, {\n\
        value: undefined,\n\
        configurable: false,\n\
        writable: false\n\
      });\n\
    } catch (_) {}\n\
  }\n\
})();\n";

/// Build the studio WebView initialization script from a `WindowIsolationPolicy`, enforcing
/// `withGlobalTauri: false` even when the Hub shell enables global Tauri for legacy event listeners.
pub fn studio_initialization_script(policy: &WindowIsolationPolicy) -> String {
    let mut script = String::new();
    if !policy.with_global_tauri {
        script.push_str(STRIP_GLOBAL_TAURI_SCRIPT);
    }
    script.push_str(&policy.initialization_script);
    script
}

fn bundled_studio_initialization_script(
    slug: &str,
    platform: HostPlatform,
    strict_offline: bool,
    options: &StudioLaunchOptions,
) -> String {
    let platform_str = match platform {
        HostPlatform::Macos => "macos",
        HostPlatform::Windows => "windows",
        HostPlatform::Linux => "linux",
        HostPlatform::Ios => "ios",
        HostPlatform::Ipados => "ipados",
    };
    let native_sidecars = matches!(platform, HostPlatform::Macos | HostPlatform::Linux);
    let host_json = escape_js_json(
        &serde_json::to_string(&json!({
            "schemaVersion": 2,
            "hostVersion": env!("CARGO_PKG_VERSION"),
            "platform": platform_str,
            "studioSlug": slug,
            "vaultRoot": "OSI-Vault",
            "safeAreaInsets": { "top": 0, "right": 0, "bottom": 0, "left": 0 },
            "applePencilConnected": false,
            "pendingOpenFile": options.file_path,
            "pendingHandoffId": options.handoff_id,
            "pendingRunId": options.run_id,
        }))
        .unwrap_or_else(|_| "{}".to_owned()),
    );
    let capabilities_json = escape_js_json(
        &serde_json::to_string(&json!({
            "isolatedWindow": true,
            "nativeSidecars": native_sidecars,
            "uvPython": true,
            "r2LazyBundles": false,
            "strictOfflineEnforced": strict_offline,
            "customProtocol": "tauri",
        }))
        .unwrap_or_else(|_| "{}".to_owned()),
    );
    let asset_base_json = escape_js_json(
        &serde_json::to_string(&format!("/studios/{slug}/"))
            .unwrap_or_else(|_| "\"/\"".to_owned()),
    );
    let offline_lock = if strict_offline {
        crate::STRICT_OFFLINE_EGRESS_LOCK_SCRIPT
    } else {
        ""
    };

    format!(
        "{STRIP_GLOBAL_TAURI_SCRIPT}{offline_lock}(() => {{\n\
  if (window.__OSI_HOST__) return;\n\
  const host = {host_json};\n\
  const assetBase = {asset_base_json};\n\
  host.capabilities = Object.freeze({capabilities_json});\n\
  host.resolveBinaryUrl = (relativePath) => {{\n\
    const parts = String(relativePath).split('/');\n\
    if (parts.some((p) => p === '' || p.startsWith('.') || /[\\\\:?#%\\u0000-\\u001f]/.test(p))) {{\n\
      throw new TypeError('resolveBinaryUrl expects a plain path inside the studio bundle');\n\
    }}\n\
    return new URL(assetBase + parts.map(encodeURIComponent).join('/'), window.location.href).href;\n\
  }};\n\
  host.returnToHub = () => {{ window.location.assign('osiapp://hub/return'); }};\n\
  host.openStudio = (targetSlug, opts = {{}}) => {{\n\
    const query = new URLSearchParams({{ slug: String(targetSlug) }});\n\
    for (const key of ['handoffId', 'filePath', 'runId']) {{\n\
      if (opts[key] != null) query.set(key, String(opts[key]));\n\
    }}\n\
    window.location.assign('osiapp://hub/open?' + query);\n\
  }};\n\
  Object.defineProperty(window, '__OSI_HOST__', {{ value: Object.freeze(host), enumerable: true }});\n\
  document.documentElement.classList.add('osi-desktop-host');\n\
  document.documentElement.dataset.osiStudio = host.studioSlug;\n\
}})();\n"
    )
}

fn validate_studio_slug(raw: &str) -> Result<String> {
    let slug = raw.trim().to_ascii_lowercase();
    let valid = !slug.is_empty()
        && slug.len() <= 64
        && slug != "hub"
        && !slug.starts_with('-')
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !valid {
        return Err(OsiError::invalid("Invalid studio slug"));
    }
    Ok(slug)
}

fn is_bundled_desktop_studio(slug: &str) -> bool {
    crate::enabled_studios()
        .iter()
        .any(|s| s.eq_ignore_ascii_case(slug))
        || crate::generated_routing::CANONICAL_STUDIO_FOLDERS
            .iter()
            .any(|(s, _)| s.eq_ignore_ascii_case(slug))
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_query_suffix(options: &StudioLaunchOptions) -> String {
    let mut pairs = Vec::new();
    if let Some(h) = options.handoff_id.as_deref().filter(|s| !s.is_empty()) {
        pairs.push(format!("handoff={}", encode_query_component(h)));
    }
    if let Some(f) = options.file_path.as_deref().filter(|s| !s.is_empty()) {
        pairs.push(format!("file={}", encode_query_component(f)));
    }
    if let Some(r) = options.run_id.as_deref().filter(|s| !s.is_empty()) {
        pairs.push(format!("run={}", encode_query_component(r)));
    }
    if pairs.is_empty() {
        String::new()
    } else {
        format!("?{}", pairs.join("&"))
    }
}

fn profile_identifier_for(slug: &str) -> Result<[u8; 16]> {
    let digest = osi_core::canonical::canonical_sha256(&json!(["osi.profile/1", slug]))?;
    let bytes = digest.as_bytes();
    let mut id = [0u8; 16];
    for (i, slot) in id.iter_mut().enumerate() {
        let hi = (bytes[i * 2] as char)
            .to_digit(16)
            .ok_or_else(|| OsiError::invalid("Invalid profile identifier"))?;
        let lo = (bytes[i * 2 + 1] as char)
            .to_digit(16)
            .ok_or_else(|| OsiError::invalid("Invalid profile identifier"))?;
        *slot = ((hi << 4) | lo) as u8;
    }
    Ok(id)
}

fn bundled_studio_capability(slug: &str) -> serde_json::Value {
    let label = window_label_for(slug);
    let mut permissions: Vec<String> = vec![
        "core:default".to_owned(),
        "core:event:allow-listen".to_owned(),
        "core:event:allow-unlisten".to_owned(),
        "osi-platform:default".to_owned(),
    ];
    let has_plugin = match slug {
        "pstash" => cfg!(feature = "studio-pstash"),
        "flowcyto" => cfg!(feature = "studio-flowcyto"),
        "pixelogy" => cfg!(feature = "studio-pixelogy"),
        "bondsmith" => cfg!(feature = "studio-bondsmith"),
        "sigcurve" => cfg!(feature = "studio-sigcurve"),
        "figsmith" => cfg!(feature = "studio-figsmith"),
        _ => false,
    };
    if has_plugin {
        permissions.push(format!("{slug}:default"));
    }
    json!({
        "identifier": format!("{label}-bundled"),
        "description": "Least-privilege capability for isolated bundled desktop studio window (never grants Hub store, offline toggle, or host queue commands)",
        "windows": [label],
        "permissions": permissions,
    })
}

fn ensure_private_profile_dir(path: &Path) -> Result<()> {
    // Reject symlinks on `~/.osi/profiles/<slug>`, `~/.osi/profiles`, and `~/.osi` before creating
    // directories (bounded to 3 levels so OS root symlinks like macOS `/var -> /private/var` on
    // TempDirs are unaffected).
    let mut check = Some(path);
    for _ in 0..3 {
        let Some(cur) = check else { break };
        if let Ok(meta) = fs::symlink_metadata(cur) {
            if meta.file_type().is_symlink() {
                return Err(OsiError::new(
                    ErrorCode::PathTraversal,
                    "Studio profile directory or ancestor must not be a symlink",
                ));
            }
        }
        check = cur.parent();
    }
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Core launcher used by `osi_host_open_studio_window` and desktop integration tests.
/// Derives caller identity strictly from the `Webview` handle (never from JS arguments) so only
/// the Hub (`main`) window can spawn isolated studio windows.
pub fn open_isolated_studio_window<R: Runtime>(
    app: &AppHandle<R>,
    caller_webview: &Webview<R>,
    hub: &HubBackend,
    app_id: &str,
) -> Result<LaunchedStudioWindow> {
    open_isolated_studio_window_with_options(
        app,
        caller_webview,
        hub,
        app_id,
        &StudioLaunchOptions::default(),
    )
}

/// Launches either a dynamically installed studio (`~/.osi/apps/<slug>/` via `osiapp://<slug>/`)
/// or a bundled desktop studio (`studios/<slug>/index.html`) inside an isolated `studio-<slug>`
/// window (NEVER inside `main`). If an existing `studio-<slug>` window's `strict_offline` policy
/// or bundle version drifted from the current policy, it is closed and recreated cleanly.
pub fn open_isolated_studio_window_with_options<R: Runtime>(
    app: &AppHandle<R>,
    caller_webview: &Webview<R>,
    hub: &HubBackend,
    app_id: &str,
    options: &StudioLaunchOptions,
) -> Result<LaunchedStudioWindow> {
    let caller_url = caller_webview.url().map(String::from).unwrap_or_default();
    let caller = Caller::identify(caller_webview.label(), &caller_url)?;
    caller.require_hub()?;
    let slug = validate_studio_slug(app_id)?;

    if app.try_state::<LaunchedStudioWindows>().is_none() {
        app.manage(LaunchedStudioWindows::default());
    }

    enum StudioTarget {
        Installed(WindowIsolationPolicy),
        Bundled {
            slug: String,
            label: String,
            profile_dir: PathBuf,
            data_store_identifier: [u8; 16],
            strict_offline: bool,
        },
    }

    let target = match hub.window_isolation_policy(&caller, &slug) {
        Ok(policy) => {
            if policy.with_global_tauri {
                return Err(OsiError::new(
                    ErrorCode::PrivacyDenied,
                    "Isolated studio windows must disable withGlobalTauri",
                ));
            }
            StudioTarget::Installed(policy)
        }
        Err(e) if e.code == ErrorCode::NotFound && is_bundled_desktop_studio(&slug) => {
            StudioTarget::Bundled {
                label: window_label_for(&slug),
                profile_dir: hub.osi_home().join("profiles").join(&slug),
                data_store_identifier: profile_identifier_for(&slug)?,
                strict_offline: hub.is_strict_offline(),
                slug,
            }
        }
        Err(e) => return Err(e),
    };

    let (
        target_app_id,
        target_version,
        target_label,
        target_url_string,
        target_webview_url,
        target_profile_dir,
        target_data_store_id,
        target_strict_offline,
        target_bundled,
        target_cap_value,
        target_init_script,
    ) = match target {
        StudioTarget::Installed(policy) => {
            let query = build_query_suffix(options);
            let url_with_query = format!("{}{query}", policy.url);
            let parsed_url = url_with_query
                .parse()
                .map_err(|_| OsiError::invalid("Invalid studio osiapp:// URL"))?;
            let init_script = studio_initialization_script(&policy);
            let mut cap_value = policy.capability.to_tauri_capability();
            if let Some(perms) = cap_value
                .get_mut("permissions")
                .and_then(serde_json::Value::as_array_mut)
            {
                for base_perm in [
                    "core:default",
                    "core:event:allow-listen",
                    "core:event:allow-unlisten",
                    "osi-platform:default",
                ] {
                    if !perms.iter().any(|p| p.as_str() == Some(base_perm)) {
                        perms.push(json!(base_perm));
                    }
                }
            }
            (
                policy.app_id,
                policy.version,
                policy.label,
                policy.url,
                WebviewUrl::External(parsed_url),
                policy.profile_dir,
                policy.data_store_identifier,
                policy.strict_offline,
                false,
                cap_value,
                init_script,
            )
        }
        StudioTarget::Bundled {
            slug,
            label,
            profile_dir,
            data_store_identifier,
            strict_offline,
        } => {
            let query = build_query_suffix(options);
            let rel_path = format!("studios/{slug}/index.html{query}");
            let display_url = format!("tauri://localhost/{rel_path}");
            let init_script =
                bundled_studio_initialization_script(&slug, hub.platform(), strict_offline, options);
            let cap_value = bundled_studio_capability(&slug);
            (
                slug,
                "bundled".to_owned(),
                label,
                display_url,
                WebviewUrl::App(PathBuf::from(rel_path)),
                profile_dir,
                data_store_identifier,
                strict_offline,
                true,
                cap_value,
                init_script,
            )
        }
    };

    let expected_meta = LaunchedWindowMeta {
        app_id: target_app_id.clone(),
        version: target_version.clone(),
        strict_offline: target_strict_offline,
        bundled: target_bundled,
    };

    if let Some(existing) = app.get_webview_window(&target_label) {
        let tracked = app
            .try_state::<LaunchedStudioWindows>()
            .and_then(|t| t.get(&target_label));
        if tracked.as_ref() == Some(&expected_meta) {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            if options.file_path.is_some()
                || options.handoff_id.is_some()
                || options.run_id.is_some()
            {
                let _ = app.emit_to(
                    &target_label,
                    "osi:open-context",
                    json!({
                        "filePath": options.file_path,
                        "handoffId": options.handoff_id,
                        "runId": options.run_id,
                    }),
                );
            }
            return Ok(LaunchedStudioWindow {
                app_id: target_app_id,
                version: target_version,
                label: target_label,
                url: target_url_string,
                profile_dir: target_profile_dir.to_string_lossy().into_owned(),
                with_global_tauri: false,
                strict_offline: target_strict_offline,
                reused: true,
            });
        }
        // Policy drifted (e.g. strict_offline changed) or window metadata is unknown: destroy and
        // evict from the tracker so the studio NEVER retains a stale CSP or capability set.
        if existing.destroy().is_err() {
            let _ = existing.close();
        }
        if let Some(tracker) = app.try_state::<LaunchedStudioWindows>() {
            tracker.remove(&target_label);
        }

        // On real desktop runtimes, `destroy()` completes asynchronously on the main event loop;
        // wait briefly off-main-thread for the label to be released so we can recreate immediately.
        #[cfg(not(test))]
        for _ in 0..20 {
            if app.get_webview_window(&target_label).is_none() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        if app.get_webview_window(&target_label).is_some() {
            return Err(OsiError::new(
                ErrorCode::StrictOfflineBlocked,
                "Studio window was invalidated after privacy policy change; reopen to apply the new policy",
            ));
        }
    }

    ensure_private_profile_dir(&target_profile_dir)?;

    // Validate and register the studio's least-privilege runtime capability before creating its window.
    let _: Capability = serde_json::from_value(target_cap_value.clone())
        .map_err(|_| OsiError::invalid("Invalid studio capability specification"))?;
    let cap_json = serde_json::to_string(&target_cap_value)?;
    app.add_capability(cap_json).map_err(|_| {
        OsiError::new(
            ErrorCode::SubprocessError,
            "Failed to attach isolated studio capability",
        )
    })?;

    let nav_app_id = target_app_id.clone();
    let app_for_nav = app.clone();

    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(app, &target_label, target_webview_url)
        .title(format!("{target_app_id} — Open Science Infra"))
        .inner_size(1280.0, 860.0)
        .initialization_script(&target_init_script)
        .on_navigation(move |url| {
            match classify_studio_navigation(&nav_app_id, target_bundled, url.as_str()) {
                Navigation::Allow => true,
                Navigation::HubRequest => {
                    let kind = if url.path() == "/return" {
                        "return"
                    } else {
                        "open"
                    };
                    if let Some(hub_win) =
                        app_for_nav.get_webview_window(osi_supervisor::HUB_WINDOW)
                    {
                        let _ = hub_win.unminimize();
                        let _ = hub_win.set_focus();
                    }
                    let _ = app_for_nav.emit_to(
                        osi_supervisor::HUB_WINDOW,
                        "osi:hub-navigation",
                        HubNavigationEvent {
                            kind,
                            from_studio: nav_app_id.clone(),
                            url: url.to_string(),
                        },
                    );
                    false
                }
                Navigation::Deny => false,
            }
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder.profile_identifier(target_data_store_id);
    }
    #[cfg(target_os = "windows")]
    {
        builder = builder
            .data_directory(target_profile_dir.clone())
            .profile_identifier(target_data_store_id);
    }
    #[cfg(target_os = "linux")]
    {
        builder = builder.data_directory(target_profile_dir.clone());
    }

    builder.build().map_err(|_| {
        OsiError::new(
            ErrorCode::SubprocessError,
            "Failed to create isolated studio window",
        )
    })?;

    if let Some(tracker) = app.try_state::<LaunchedStudioWindows>() {
        tracker.record(&target_label, expected_meta);
    }

    Ok(LaunchedStudioWindow {
        app_id: target_app_id,
        version: target_version,
        label: target_label,
        url: target_url_string,
        profile_dir: target_profile_dir.to_string_lossy().into_owned(),
        with_global_tauri: false,
        strict_offline: target_strict_offline,
        reused: false,
    })
}

/// Hub-only desktop command to launch an isolated per-studio WebView window using
/// `WindowIsolationPolicy` (`osiapp://<slug>/index.html` for installed studios or
/// `studios/<slug>/index.html` in `studio-<slug>` for bundled studios, dedicated profile dir,
/// `withGlobalTauri: false`, and `window.__OSI_HOST__` v2).
#[tauri::command(async)]
pub fn osi_host_open_studio_window<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    hub: State<'_, HubBackend>,
    app_id: Option<String>,
    slug: Option<String>,
    file_path: Option<String>,
    handoff_id: Option<String>,
    run_id: Option<String>,
) -> Result<LaunchedStudioWindow> {
    let resolved = match (slug, app_id) {
        (Some(s), Some(a)) if !s.eq_ignore_ascii_case(&a) => {
            return Err(OsiError::invalid("Conflicting slug and appId arguments"));
        }
        (Some(s), _) | (None, Some(s)) => s,
        (None, None) => {
            return Err(OsiError::new(
                ErrorCode::MissingRequiredArgument,
                "Studio slug is required",
            ));
        }
    };
    let options = StudioLaunchOptions {
        file_path,
        handoff_id,
        run_id,
    };
    open_isolated_studio_window_with_options(&app, &webview, hub.inner(), &resolved, &options)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use osi_core::canonical::{canonical_json, sha256_hex};
    use osi_supervisor::installer::current_platform_key;
    use osi_supervisor::{PackagePaths, store::window_label_for};
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use tauri::test::{MockRuntime, mock_builder};
    use tempfile::TempDir;

    const INDEX_HTML: &str = "<!doctype html><html><body>studio-isolated-ok</body></html>";

    fn build_tar(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut archive = tar::Builder::new(Vec::new());
        for (name, bytes) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            archive.append_data(&mut header, *name, *bytes).unwrap();
        }
        archive.into_inner().unwrap()
    }

    fn seed_signed_studio(
        osi_home: &Path,
        slug: &str,
        version: &str,
        network_allowlist: Vec<&str>,
    ) {
        let signing_key = SigningKey::from_bytes(&[7u8; 32]);
        let verifying_key = signing_key.verifying_key().to_bytes();

        let manifest = json!({
            "schemaVersion": "osi-app.v2",
            "id": slug,
            "name": format!("Studio {slug}"),
            "version": version,
            "tier": "A",
            "discipline": "analysis",
            "engineOwner": slug,
            "runtime": "web-wasm",
            "entrypoint": { "command": "index.html", "args": [] },
            "consumes": [{ "type": "text/csv", "requires": [] }],
            "produces": ["osi.panel.svg/1"],
            "capabilities": [{
                "id": format!("{slug}.analyze"),
                "tool": "analyze",
                "description": "Analyze data",
                "effect": "compute",
                "batchMode": "single",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {}
                }
            }],
            "permissions": {
                "vaultRead": ["Stats/**"],
                "vaultWrite": ["Handoff/**"],
                "networkAllowlist": network_allowlist,
                "subprocess": false
            },
            "privacyFloor": "summary_only",
            "supportedExtensions": ["csv"]
        });
        let tools = json!({
            "schemaVersion": "osi-schemas.v1",
            "appId": slug,
            "allowlistOnly": true,
            "capabilities": {
                "analyze": {
                    "inputSchema": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {}
                    }
                }
            }
        });

        let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        let tools_bytes = serde_json::to_vec_pretty(&tools).unwrap();
        let bundle_bytes = build_tar(&[
            ("index.html", INDEX_HTML.as_bytes()),
            ("osi-app.json", &manifest_bytes),
            ("schemas.json", &tools_bytes),
        ]);

        let platform = current_platform_key();
        let apps = json!([{
            "id": slug,
            "version": version,
            "tier": "A",
            "discipline": "analysis",
            "engineOwner": slug,
            "runtime": "web-wasm",
            "description": format!("Studio {slug}"),
            "tags": [],
            "minHostVersion": "0.1.0",
            "platforms": {
                platform: {
                    "url": format!("https://bundles.openscienceinfra.com/{slug}/{version}/{platform}.tar"),
                    "sha256": sha256_hex(&bundle_bytes),
                    "sizeBytes": bundle_bytes.len()
                }
            },
            "manifestSha256": sha256_hex(&manifest_bytes),
            "toolManifestSha256": sha256_hex(&tools_bytes),
            "revoked": false
        }]);
        let expires = "2099-01-01T00:00:00Z";
        let targets_bytes = canonical_json(&json!({
            "targetsVersion": 1,
            "expiresIso": expires,
            "apps": apps
        }))
        .unwrap()
        .into_bytes();
        let sig_hex = hex::encode(signing_key.sign(&targets_bytes).to_bytes());
        let registry = json!({
            "schemaVersion": "registry.v2",
            "generatedAtIso": "2026-12-23T00:00:00Z",
            "signing": {
                "targetsVersion": 1,
                "expiresIso": expires,
                "signatures": [{ "keyId": "dev-k1", "sigHex": sig_hex }]
            },
            "apps": apps
        });

        let mut trusted: BTreeMap<String, [u8; 32]> = BTreeMap::new();
        trusted.insert("dev-k1".into(), verifying_key);

        fs::create_dir_all(osi_home).unwrap();
        fs::write(
            osi_home.join("registry.v2.json"),
            serde_json::to_vec_pretty(&registry).unwrap(),
        )
        .unwrap();
        fs::write(
            osi_home.join("trusted_keys.json"),
            serde_json::to_vec_pretty(&trusted).unwrap(),
        )
        .unwrap();
        let cache_dir = osi_home.join("cache").join(slug).join(version);
        fs::create_dir_all(&cache_dir).unwrap();
        fs::write(cache_dir.join("bundle.bin"), &bundle_bytes).unwrap();
        fs::write(cache_dir.join("osi-app.json"), &manifest_bytes).unwrap();
        fs::write(cache_dir.join("schemas.json"), &tools_bytes).unwrap();
    }

    fn build_test_app(tmp: &TempDir, strict_offline: bool) -> tauri::App<MockRuntime> {
        let osi_home = tmp.path().join(".osi");
        let vault_root = tmp.path().join("OSI-Vault");
        fs::create_dir_all(vault_root.join(".osi")).unwrap();
        let tier_str = if strict_offline {
            "strict_offline"
        } else {
            "summary_only"
        };
        fs::write(
            vault_root.join(".osi").join("privacy.yaml"),
            format!("tier: {tier_str}\n"),
        )
        .unwrap();

        let config = HubConfig {
            osi_home,
            vault_root: vault_root.clone(),
            repo_root: resolve_desktop_repo_root(),
            platform: HostPlatform::current(),
            packages: PackagePaths::default(),
            cli_command: None,
            client_home: Some(tmp.path().join("home")),
        };

        let osi_plugin = tauri_plugin_osi::OsiPlugin::<MockRuntime>::new(&vault_root).unwrap();

        mock_builder()
            .manage(crate::PendingOpenFiles::default())
            .manage(LaunchedStudioWindows::default())
            .manage(osi_plugin)
            .plugin(tauri_plugin_osi_store::init(config))
            .build(crate::app_context())
            .unwrap()
    }

    fn make_webview(app: &tauri::App<MockRuntime>, label: &str, url: &str) -> Webview<MockRuntime> {
        let win = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url.parse().unwrap()))
            .build()
            .unwrap();
        AsRef::<Webview<MockRuntime>>::as_ref(&win).clone()
    }

    #[test]
    fn desktop_osiapp_protocol_enforces_containment_window_binding_and_csp() {
        let tmp = TempDir::new().unwrap();
        let osi_home = tmp.path().join(".osi");
        seed_signed_studio(&osi_home, "sigcurve", "0.3.2", vec!["api.notion.com"]);

        let app = build_test_app(&tmp, false);
        let hub = app.state::<HubBackend>();
        hub.install_verified(&Caller::Hub, "sigcurve", None, None)
            .unwrap();

        // 1. Valid request from matching studio window serves bundle bytes + strict CSP headers.
        let ok = hub.serve("GET", "osiapp://sigcurve/index.html", "studio-sigcurve");
        assert_eq!(ok.status, 200);
        assert_eq!(ok.body, INDEX_HTML.as_bytes());
        assert_eq!(ok.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(
            ok.header("cross-origin-resource-policy"),
            Some("same-origin")
        );
        let csp = ok.header("content-security-policy").unwrap();
        assert!(csp.contains("default-src 'self' osiapp: blob: data:"), "{csp}");
        assert!(csp.contains("https://api.notion.com"), "{csp}");

        // 2. Path traversal and private installer metadata are blocked with fail-closed CSP.
        for bad_uri in [
            "osiapp://sigcurve/../outside.txt",
            "osiapp://sigcurve/%2e%2e/outside.txt",
            "osiapp://sigcurve/install.receipt.json",
            "osiapp://sigcurve/bundle.bin",
        ] {
            let denied = hub.serve("GET", bad_uri, "studio-sigcurve");
            assert_eq!(denied.status, 403, "{bad_uri}");
            assert_eq!(
                denied.header("content-security-policy"),
                Some("default-src 'none'")
            );
        }

        // 3. Cross-studio window access is blocked.
        let cross = hub.serve("GET", "osiapp://sigcurve/index.html", "studio-flowcyto");
        assert_eq!(cross.status, 403);

        // 4. Strict offline mode forces `connect-src 'none'`.
        fs::write(
            tmp.path().join("OSI-Vault/.osi/privacy.yaml"),
            "tier: strict_offline\n",
        )
        .unwrap();
        let offline = hub.serve("GET", "osiapp://sigcurve/index.html", "studio-sigcurve");
        assert_eq!(offline.status, 200);
        assert!(
            offline
                .header("content-security-policy")
                .unwrap()
                .contains("connect-src 'none'")
        );
    }

    #[test]
    fn desktop_isolated_studio_window_launcher_enforces_hub_only_and_isolation_policy() {
        let tmp = TempDir::new().unwrap();
        let osi_home = tmp.path().join(".osi");
        seed_signed_studio(&osi_home, "sigcurve", "0.3.2", vec![]);

        let app = build_test_app(&tmp, true);
        let hub = app.state::<HubBackend>();
        hub.install_verified(&Caller::Hub, "sigcurve", None, None)
            .unwrap();

        let main_wv = make_webview(&app, "main", "tauri://localhost/index.html");

        // Launch isolated studio window from Hub `main` window.
        let launched = open_isolated_studio_window(app.handle(), &main_wv, &hub, "sigcurve")
            .expect("Hub must be able to launch installed studio window");
        assert_eq!(launched.app_id, "sigcurve");
        assert_eq!(launched.version, "0.3.2");
        assert_eq!(launched.label, window_label_for("sigcurve"));
        assert_eq!(launched.url, "osiapp://sigcurve/index.html");
        assert!(!launched.with_global_tauri);
        assert!(launched.strict_offline);
        assert!(!launched.reused);
        assert!(
            Path::new(&launched.profile_dir).is_dir(),
            "dedicated profile dir ~/.osi/profiles/sigcurve must be created"
        );
        assert!(launched.profile_dir.ends_with("profiles/sigcurve"));
        assert!(app.get_webview_window("studio-sigcurve").is_some());

        // Second launch focuses and reuses the existing studio window.
        let reused = open_isolated_studio_window(app.handle(), &main_wv, &hub, "sigcurve")
            .expect("re-launching open studio should reuse window");
        assert!(reused.reused);

        // Studio window itself MUST NOT be able to spawn or inspect another studio window.
        let studio_win = app.get_webview_window("studio-sigcurve").unwrap();
        let studio_wv: &Webview<MockRuntime> = studio_win.as_ref();
        let denied = open_isolated_studio_window(app.handle(), studio_wv, &hub, "sigcurve")
            .expect_err("studio window must be refused by Caller::require_hub");
        assert_eq!(denied.code, ErrorCode::PrivacyDenied);

        // Verify initialization script embeds v2 host context + strips window.__TAURI__.
        let policy = hub
            .window_isolation_policy(&Caller::Hub, "sigcurve")
            .unwrap();
        let init = studio_initialization_script(&policy);
        assert!(init.contains("delete window.__TAURI__"));
        assert!(init.contains("\"schemaVersion\":2"));
        assert!(init.contains("\"customProtocol\":\"osiapp\""));
        assert!(init.contains("\"isolatedWindow\":true"));
        let expected_platform = match HostPlatform::current() {
            HostPlatform::Macos => "\"platform\":\"macos\"",
            HostPlatform::Windows => "\"platform\":\"windows\"",
            HostPlatform::Linux => "\"platform\":\"linux\"",
            HostPlatform::Ios => "\"platform\":\"ios\"",
            HostPlatform::Ipados => "\"platform\":\"ipados\"",
        };
        assert!(init.contains(expected_platform), "{init}");
    }

    #[test]
    fn desktop_hub_init_script_declares_v2_platform_and_capabilities() {
        let script = hub_init_script(true);
        assert!(script.contains("schemaVersion: 2"));
        assert!(script.contains("\"isolatedWindow\":true"));
        assert!(script.contains("\"customProtocol\":\"osiapp\""));
        assert!(script.contains("\"strictOfflineEnforced\":true"));
        assert!(script.contains("osi_host_open_studio_window"));
        assert!(
            !script.contains("/studios/\" + encodeURIComponent"),
            "desktop Hub init script must never fall back to navigating main to /studios/*"
        );
    }

    #[test]
    fn capabilities_restrict_osi_store_and_osi_default_to_hub_window_only() {
        let cap_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let hub_desktop: Value =
            serde_json::from_slice(&fs::read(cap_dir.join("hub.json")).unwrap()).unwrap();
        let hub_ios: Value =
            serde_json::from_slice(&fs::read(cap_dir.join("hub-ios.json")).unwrap()).unwrap();
        let default_cap: Value =
            serde_json::from_slice(&fs::read(cap_dir.join("default.json")).unwrap()).unwrap();

        assert_eq!(hub_desktop["windows"], json!(["main"]));
        assert_eq!(
            hub_desktop["platforms"],
            json!(["macOS", "windows", "linux"])
        );
        let hub_perms: Vec<&str> = hub_desktop["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(hub_perms.contains(&"osi-platform:hub"));
        assert!(hub_perms.contains(&"osi-store:default"));
        assert!(hub_perms.contains(&"osi:default"));
        assert!(hub_perms.contains(&"allow-osi-host-drain-pending-open-files"));
        assert!(hub_perms.contains(&"allow-osi-host-open-studio-window"));

        assert_eq!(hub_ios["windows"], json!(["main"]));
        assert_eq!(hub_ios["platforms"], json!(["iOS"]));
        let hub_ios_perms: Vec<&str> = hub_ios["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(hub_ios_perms.contains(&"osi-platform:hub"));
        assert!(hub_ios_perms.contains(&"allow-osi-host-drain-pending-open-files"));

        // `default.json` must be desktop-only, NEVER grant Hub privileges OR native studio plugins to desktop `main`.
        assert_eq!(default_cap["windows"], json!(["main"]));
        assert_eq!(
            default_cap["platforms"],
            json!(["macOS", "windows", "linux"])
        );
        let default_perms: Vec<&str> = default_cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for forbidden in [
            "osi-platform:hub",
            "osi-store:default",
            "osi:default",
            "allow-osi-host-drain-pending-open-files",
            "allow-osi-host-open-studio-window",
            "pstash:default",
            "flowcyto:default",
            "pixelogy:default",
            "bondsmith:default",
            "sigcurve:default",
            "figsmith:default",
        ] {
            assert!(
                !default_perms.contains(&forbidden),
                "desktop default capability must not grant {forbidden}"
            );
        }
        // iOS studio plugins live exclusively in `studios-ios.json` with `platforms: ["iOS"]` and no missing mobile-schema.json
        let studios_ios: Value = serde_json::from_slice(
            &fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/studios-ios.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(studios_ios["platforms"], json!(["iOS"]));
        assert!(studios_ios.get("$schema").is_none());
        assert!(hub_ios.get("$schema").is_none());

        // Verify `tauri.conf.json` enforces `withGlobalTauri: false`, strict CSP, macOS fileAssociations & Info.plist, and PrivacyInfo.xcprivacy.
        let tauri_conf: Value = serde_json::from_slice(
            &fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(tauri_conf["app"]["withGlobalTauri"], json!(false));
        let static_csp = tauri_conf["app"]["security"]["csp"].as_str().unwrap();
        assert!(static_csp.contains("form-action 'none'"));
        assert!(static_csp.contains("frame-src osiwidget: http://osiwidget.localhost https://osiwidget.localhost"));
        assert!(static_csp.contains("osiapp:"));
        assert!(tauri_conf["bundle"]["fileAssociations"].as_array().is_some_and(|a| a.len() >= 6));
        assert_eq!(tauri_conf["bundle"]["macOS"]["infoPlist"], json!("macos/Info.plist"));
        assert_eq!(
            tauri_conf["bundle"]["macOS"]["files"]["Resources/PrivacyInfo.xcprivacy"],
            json!("PrivacyInfo.xcprivacy")
        );
        for forbidden_host in [
            "api.openai.com",
            "api.anthropic.com",
            "generativelanguage.googleapis.com",
            "api.notion.com",
            "eutils.ncbi.nlm.nih.gov",
        ] {
            assert!(
                !static_csp.contains(forbidden_host),
                "static tauri.conf.json CSP must not allow external host {forbidden_host}: {static_csp}"
            );
        }
    }

    #[test]
    fn studio_window_cannot_drain_pending_open_files_and_queue_stays_intact() {
        let tmp = TempDir::new().unwrap();
        let app = build_test_app(&tmp, false);
        let pending = app.state::<crate::PendingOpenFiles>();
        pending.0.lock().unwrap().push(crate::OpenFileEventPayload {
            path: "/Users/clinician/JaneDoe_MRN0012345.svs".into(),
            extension: "svs".into(),
            target_studio: Some("pixelogy".into()),
        });

        // 1. Isolated studio window (`studio-sigcurve`) is refused and must NOT drain the queue.
        let studio_wv = make_webview(&app, "studio-sigcurve", "osiapp://sigcurve/index.html");
        let err = crate::drain_pending_open_files_for_caller(&studio_wv, &pending)
            .expect_err("studio-sigcurve must not drain pending open files");
        assert_eq!(err, "forbidden: hub-only command");
        assert_eq!(pending.0.lock().unwrap().len(), 1);

        // 2. Spoofed studio window whose URL was rewritten to /index.html via replaceState is also refused.
        let spoofed_wv = make_webview(&app, "studio-flowcyto", "tauri://localhost/index.html");
        let err2 = crate::drain_pending_open_files_for_caller(&spoofed_wv, &pending)
            .expect_err("spoofed studio window must not drain pending open files");
        assert_eq!(err2, "forbidden: hub-only command");
        assert_eq!(pending.0.lock().unwrap().len(), 1);

        // 3. Only Hub (`main` at Hub URL) can drain the queue.
        let main_wv = make_webview(&app, "main", "tauri://localhost/index.html");
        let drained = crate::drain_pending_open_files_for_caller(&main_wv, &pending)
            .expect("Hub main window must be allowed to drain pending open files");
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].path, "/Users/clinician/JaneDoe_MRN0012345.svs");
        assert!(pending.0.lock().unwrap().is_empty());

        // Loop 11 P1-2: `osi_host_enabled_studios` also enforces Hub-only caller identity.
        assert_eq!(
            crate::enabled_studios_for_caller(&studio_wv).unwrap_err(),
            "forbidden: hub-only command"
        );
        assert_eq!(
            crate::enabled_studios_for_caller(&spoofed_wv).unwrap_err(),
            "forbidden: hub-only command"
        );
        assert!(crate::enabled_studios_for_caller(&main_wv)
            .expect("Hub main window may read enabled studios")
            .contains(&"cytocount"));
    }

    #[test]
    fn strict_offline_toggle_syncs_store_and_osi_policy_and_invalidates_stale_studio_window() {
        let tmp = TempDir::new().unwrap();
        let osi_home = tmp.path().join(".osi");
        seed_signed_studio(&osi_home, "sigcurve", "0.3.2", vec!["api.notion.com"]);

        let app = build_test_app(&tmp, false);
        let hub = app.state::<HubBackend>();
        let osi = app.state::<tauri_plugin_osi::OsiPlugin<MockRuntime>>();
        hub.install_verified(&Caller::Hub, "sigcurve", None, None)
            .unwrap();

        let main_wv = make_webview(&app, "main", "tauri://localhost/index.html");

        // 1. Open studio while strict_offline is OFF.
        let first = open_isolated_studio_window(app.handle(), &main_wv, &hub, "sigcurve").unwrap();
        assert!(!first.strict_offline);
        assert!(!first.reused);
        assert!(!hub.is_strict_offline());
        assert_eq!(osi.privacy_tier(), osi_core::privacy::PrivacyTier::SummaryOnly);

        // Same policy -> window is reused.
        let second = open_isolated_studio_window(app.handle(), &main_wv, &hub, "sigcurve").unwrap();
        assert!(second.reused);

        // 2. Policy drifts to strict_offline on disk -> reusing stale window is REFUSED,
        // the stale window is destroyed/evicted from the tracker, and never reused.
        tauri_plugin_osi::write_vault_privacy_policy(hub.vault_root(), true).unwrap();
        assert!(hub.is_strict_offline());
        assert_eq!(
            osi.privacy_tier(),
            osi_core::privacy::PrivacyTier::StrictOffline
        );
        match open_isolated_studio_window(app.handle(), &main_wv, &hub, "sigcurve") {
            Ok(recreated) => {
                assert!(recreated.strict_offline);
                assert!(
                    !recreated.reused,
                    "window opened under strict_offline=false must NOT be reused after turning strict_offline ON"
                );
            }
            Err(err) => {
                // In MockRuntime (no event loop dispatching WindowEvent::Destroyed), teardown
                // keeps the label reserved; the launcher MUST refuse reuse and evict metadata.
                assert_eq!(err.code, ErrorCode::StrictOfflineBlocked);
                assert!(
                    app.state::<LaunchedStudioWindows>()
                        .get("studio-sigcurve")
                        .is_none(),
                    "stale window metadata must be evicted after invalidation"
                );
            }
        }

        // 3. `sync_strict_offline_change` writes canonical privacy.yaml, updates Hub + OsiPlugin
        // live, and closes/evicts open studio-* windows immediately.
        let tmp2 = TempDir::new().unwrap();
        let osi_home2 = tmp2.path().join(".osi");
        seed_signed_studio(&osi_home2, "sigcurve", "0.3.2", vec!["api.notion.com"]);
        let app2 = build_test_app(&tmp2, false);
        let hub2 = app2.state::<HubBackend>();
        let osi2 = app2.state::<tauri_plugin_osi::OsiPlugin<MockRuntime>>();
        hub2.install_verified(&Caller::Hub, "sigcurve", None, None)
            .unwrap();
        let main_wv2 = make_webview(&app2, "main", "tauri://localhost/index.html");
        let opened = open_isolated_studio_window(app2.handle(), &main_wv2, &hub2, "sigcurve").unwrap();
        assert!(!opened.strict_offline);
        assert!(
            app2.state::<LaunchedStudioWindows>()
                .get("studio-sigcurve")
                .is_some()
        );

        sync_strict_offline_change(app2.handle(), true);
        assert!(hub2.is_strict_offline());
        assert_eq!(
            osi2.privacy_tier(),
            osi_core::privacy::PrivacyTier::StrictOffline
        );
        assert_eq!(
            fs::read_to_string(hub2.vault_root().join(".osi/privacy.yaml")).unwrap(),
            "tier: strict_offline\n"
        );
        assert!(
            app2.state::<LaunchedStudioWindows>()
                .get("studio-sigcurve")
                .is_none(),
            "enabling strict_offline must invalidate and close open studio-* windows"
        );
        // Attempting to reuse the invalidated window MUST NOT return `reused: true`.
        let after_toggle = open_isolated_studio_window(app2.handle(), &main_wv2, &hub2, "sigcurve");
        assert!(
            matches!(after_toggle, Err(ref e) if e.code == ErrorCode::StrictOfflineBlocked)
                || matches!(after_toggle, Ok(ref w) if !w.reused && w.strict_offline),
            "invalidated studio window must never be reused: {after_toggle:?}"
        );
    }

    #[test]
    fn bundled_desktop_studio_launches_in_isolated_studio_window_never_main() {
        let tmp = TempDir::new().unwrap();
        let app = build_test_app(&tmp, false);
        let hub = app.state::<HubBackend>();
        let main_wv = make_webview(&app, "main", "tauri://localhost/index.html");

        // `pstash` is not installed in ~/.osi/apps/ here, so launcher opens it as a bundled
        // desktop studio inside its own isolated `studio-pstash` window.
        let launched = open_isolated_studio_window_with_options(
            app.handle(),
            &main_wv,
            &hub,
            "pstash",
            &StudioLaunchOptions {
                file_path: Some("OSI-Vault/Plasmids/pUC19.dna".into()),
                ..Default::default()
            },
        )
        .expect("Hub must launch bundled studio in an isolated window");

        assert_eq!(launched.app_id, "pstash");
        assert_eq!(launched.version, "bundled");
        assert_eq!(launched.label, "studio-pstash");
        assert!(!launched.with_global_tauri);
        assert!(!launched.reused);
        assert!(app.get_webview_window("studio-pstash").is_some());
        assert!(Path::new(&launched.profile_dir).is_dir());

        // The isolated bundled studio window cannot launch another studio.
        let studio_win = app.get_webview_window("studio-pstash").unwrap();
        let studio_wv: &Webview<MockRuntime> = studio_win.as_ref();
        let denied = open_isolated_studio_window(app.handle(), studio_wv, &hub, "sigcurve")
            .expect_err("bundled studio window must not be allowed to launch studios");
        assert_eq!(denied.code, ErrorCode::PrivacyDenied);
    }

    #[test]
    fn main_window_refuses_studios_navigation_and_http_osiapp_is_refused_on_macos_linux() {
        // Hub `main` window allows only Hub shell routes.
        for ok_url in [
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "http://localhost:5180/",
            "http://127.0.0.1:5180/index.html",
        ] {
            assert!(
                allow_main_window_navigation(ok_url),
                "expected Hub main to allow {ok_url}"
            );
        }

        // Hub `main` window MUST refuse any `/studios/*` route, `osiapp://`, `http://osiapp.*`, or external site.
        for bad_url in [
            "tauri://localhost/studios/sigcurve/index.html",
            "tauri://localhost/studios/pstash/",
            "tauri://localhost/Studios/sigcurve/index.html",
            "tauri://localhost/%73tudios/sigcurve/index.html",
            "tauri://localhost//studios/sigcurve/index.html",
            "http://localhost:5180/studios/sigcurve/index.html",
            "osiapp://sigcurve/index.html",
            "http://osiapp.foo/",
            "http://osiapp.foo.localhost/",
            "https://example.org/",
        ] {
            assert!(
                !allow_main_window_navigation(bad_url),
                "expected Hub main to refuse {bad_url}"
            );
        }

        // Studio navigation fence: `osiapp://<slug>/` allowed, `osiapp://hub/` routed to Hub.
        assert_eq!(
            classify_studio_navigation("foo", false, "osiapp://foo/index.html"),
            Navigation::Allow
        );
        assert_eq!(
            classify_studio_navigation("foo", false, "osiapp://hub/return"),
            Navigation::HubRequest
        );
        assert_eq!(
            classify_studio_navigation("foo", false, "osiapp://bar/index.html"),
            Navigation::Deny
        );

        // Bundled studio stays strictly inside `/studios/<slug>/` and cannot navigate to Hub `/index.html`.
        assert_eq!(
            classify_studio_navigation("pstash", true, "tauri://localhost/studios/pstash/index.html"),
            Navigation::Allow
        );
        assert_eq!(
            classify_studio_navigation("pstash", true, "tauri://localhost/index.html"),
            Navigation::Deny
        );
        assert_eq!(
            classify_studio_navigation("pstash", true, "tauri://localhost/studios/sigcurve/index.html"),
            Navigation::Deny
        );

        // `http://osiapp.foo/` is NEVER allowed on macOS/Linux (and `http://osiapp.foo.localhost/`
        // is restricted strictly to Windows WebView2).
        #[cfg(not(target_os = "windows"))]
        for rejected in [
            "http://osiapp.foo/",
            "http://osiapp.foo/index.html",
            "http://osiapp.foo.localhost/",
            "http://osiapp.foo.localhost/index.html",
            "http://osiapp.hub/return",
            "http://osiapp.hub.localhost/return",
        ] {
            assert_eq!(
                classify_studio_navigation("foo", false, rejected),
                Navigation::Deny,
                "macOS/Linux must reject {rejected}"
            );
            assert_eq!(
                classify_studio_navigation("foo", true, rejected),
                Navigation::Deny,
                "macOS/Linux bundled studio must reject {rejected}"
            );
        }
    }
}
