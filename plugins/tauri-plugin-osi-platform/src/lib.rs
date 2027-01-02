//! `tauri-plugin-osi-platform`: the shared native iOS/iPadOS capability surface
//! (`plugin:osi-platform|*`) of the Open Science Infra host, per `STUDIO_CONTRACT.md` section 4.
//!
//! ```rust,ignore
//! tauri::Builder::default()
//!     .plugin(tauri_plugin_osi_platform::init())
//! ```
//!
//! Layout:
//! * [`vault`], [`handoff`], [`settings`], [`video`], [`platform`]: platform-independent Rust that
//!   runs identically on iOS and desktop (and is what the unit tests exercise).
//! * `mobile` (iOS only): forwards native work to the Swift package in `ios/`.
//! * `desktop` (every other target): honest fallbacks for desktop preview and tests.

use std::{path::PathBuf, sync::Arc};

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub mod error;
pub mod handoff;
pub mod live_v2;
pub mod models;
pub mod native;
pub mod platform;
pub mod settings;
pub mod svg_firewall;
pub mod vault;
pub mod video;

mod commands;
#[cfg(not(target_os = "ios"))]
mod desktop;
#[cfg(target_os = "ios")]
mod mobile;

#[cfg(not(target_os = "ios"))]
use desktop::Native;
#[cfg(target_os = "ios")]
use mobile::Native;

pub use commands::{classify_caller_url, resolve_caller_identity, CallerIdentity};
pub use error::{Error, Result};
pub use models::*;

/// Environment variable that overrides the vault location on non-iOS targets (dev/testing).
pub const VAULT_ROOT_ENV: &str = "OSI_VAULT_ROOT";

/// Host callback invoked synchronously after `set_strict_offline` persists the new policy.
pub type StrictOfflineHook<R> = Arc<dyn Fn(&tauri::AppHandle<R>, bool) + Send + Sync>;

/// Managed plugin state.
pub struct OsiPlatform<R: Runtime> {
    core: Arc<platform::PlatformCore>,
    native: Native<R>,
    on_strict_offline_changed: Option<StrictOfflineHook<R>>,
}

impl<R: Runtime> OsiPlatform<R> {
    /// Absolute OSI Vault root, for the host to inject as `window.__OSI_HOST__.vaultRoot`.
    pub fn vault_root(&self) -> PathBuf {
        self.core.vault().root().to_path_buf()
    }

    /// Current strict-offline flag, for the host and other plugins to gate network access.
    pub fn strict_offline(&self) -> bool {
        self.core.strict_offline()
    }

    pub fn core(&self) -> &platform::PlatformCore {
        &self.core
    }
}

/// Access the plugin state from any `Manager` (`app.osi_platform().vault_root()`).
pub trait OsiPlatformExt<R: Runtime> {
    fn osi_platform(&self) -> &OsiPlatform<R>;
}

impl<R: Runtime, T: Manager<R>> OsiPlatformExt<R> for T {
    fn osi_platform(&self) -> &OsiPlatform<R> {
        self.state::<OsiPlatform<R>>().inner()
    }
}

/// Desktop/test override of the vault root (`OSI_VAULT_ROOT`); never consulted on iOS.
fn vault_root_override() -> Option<PathBuf> {
    #[cfg(not(target_os = "ios"))]
    {
        std::env::var_os(VAULT_ROOT_ENV)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(target_os = "ios")]
    {
        None
    }
}

/// Settings live in the app config dir, or inside `<OSI_VAULT_ROOT>/.osi/` when the vault is
/// overridden, so dev and test runs never touch the user's real settings.
fn resolve_settings_path<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf> {
    let dir = match vault_root_override() {
        Some(root) => root.join(".osi"),
        None => app.path().app_config_dir()?,
    };
    Ok(dir.join(settings::SETTINGS_FILE_NAME))
}

/// Where the vault lives: `<Application Support>/OSI-Vault` on iOS (kept out of USB-shared
/// `Documents/` so clinical slides and `Reviews/` are never exposed over Finder/iTunes File Sharing),
/// `$OSI_VAULT_ROOT` or `~/OSI-Vault` on desktop (matching `osi-store` and `tauri-plugin-osi`,
/// falling back to `<app_data_dir>/OSI-Vault` only when `HOME` is unset).
fn resolve_vault_root<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf> {
    #[cfg(target_os = "ios")]
    {
        let app_support = app.path().app_data_dir().or_else(|_| {
            std::env::var_os("HOME")
                .map(|home| PathBuf::from(home).join("Library").join("Application Support"))
                .ok_or(tauri::Error::UnknownPath)
        })?;
        Ok(app_support.join(vault::VAULT_DIR_NAME))
    }
    #[cfg(not(target_os = "ios"))]
    {
        if let Some(root) = vault_root_override() {
            return Ok(root);
        }
        let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        if let Some(home) = std::env::var_os(home_var).filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(home).join(vault::VAULT_DIR_NAME));
        }
        Ok(app.path().app_data_dir()?.join(vault::VAULT_DIR_NAME))
    }
}

fn build_plugin<R: Runtime>(hook: Option<StrictOfflineHook<R>>) -> TauriPlugin<R> {
    Builder::new("osi-platform")
        .invoke_handler(tauri::generate_handler![
            commands::get_system_info,
            commands::set_strict_offline,
            commands::pick_files,
            commands::pick_folder,
            commands::save_or_share_file,
            commands::vault_list,
            commands::vault_read_bytes,
            commands::vault_write_bytes,
            commands::write_clipboard_multi_uti,
            commands::capture_lab_image,
            commands::video_export_probe,
            commands::video_export_start,
            commands::video_export_push_frame,
            commands::video_export_finish,
            commands::video_export_cancel,
            commands::create_handoff,
            commands::consume_handoff,
            commands::list_handoffs,
            commands::trigger_haptic,
            commands::ensure_odr_pack,
            commands::live_v2_sign_envelope,
            commands::live_v2_verify_envelope,
            commands::create_ios_pairing_challenge,
            commands::verify_ios_pairing_ack,
            commands::validate_pencil_stroke_batch,
            commands::rectify_quad_homography_params,
            commands::evaluate_capture_glare_and_scale,
        ])
        .setup(move |app, _api| {
            let vault_root = resolve_vault_root(app)?;
            let settings_path = resolve_settings_path(app)?;
            let core = Arc::new(platform::PlatformCore::new(&vault_root, settings_path)?);
            core.clear_stale_scratch();
            core.sweep_share_files();
            #[cfg(target_os = "ios")]
            let native = mobile::init(app, _api)?;
            #[cfg(not(target_os = "ios"))]
            let native = desktop::init(app)?;
            app.manage(OsiPlatform {
                core,
                native,
                on_strict_offline_changed: hook.clone(),
            });
            Ok(())
        })
        .build()
}

/// Builds the plugin. All commands are namespaced by Tauri as `plugin:osi-platform|<name>`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    build_plugin(None)
}

/// Builds the plugin with a synchronous host hook invoked whenever `set_strict_offline` succeeds.
pub fn init_with_strict_offline_hook<R: Runtime>(hook: StrictOfflineHook<R>) -> TauriPlugin<R> {
    build_plugin(Some(hook))
}

#[cfg(test)]
mod contract_tests;
