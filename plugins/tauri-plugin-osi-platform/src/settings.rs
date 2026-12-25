//! Global platform settings shared by every studio (currently the strict-offline switch),
//! persisted as JSON with atomic replacement.

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{error::{Error, Result}, vault::atomic_write};

pub const SETTINGS_FILE_NAME: &str = "osi-platform.settings.json";
pub const VAULT_PRIVACY_POLICY_REL: &str = ".osi/privacy.yaml";

/// Reads the canonical `<vault>/.osi/privacy.yaml` policy if present.
///
/// Returns `None` when the file does not exist yet. When present, any symlink, unreadable file,
/// or malformed/unknown policy fails closed (`Some(true)` = strict offline) to match
/// `osi_core::privacy::PrivacyShield::from_policy`.
pub fn read_vault_privacy_strict_offline(vault_root: &Path) -> Option<bool> {
    if let Some(env_policy) = std::env::var_os("OSI_PRIVACY_POLICY").filter(|v| !v.is_empty()) {
        return Some(read_privacy_policy_file(Path::new(&env_policy)).unwrap_or(true));
    }
    let osi_dir = vault_root.join(".osi");
    if let Ok(meta) = fs::symlink_metadata(&osi_dir) {
        if meta.file_type().is_symlink() {
            return Some(true);
        }
    }
    let path = osi_dir.join("privacy.yaml");
    read_privacy_policy_file(&path)
}

fn read_privacy_policy_file(path: &Path) -> Option<bool> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some(true),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Some(true);
    }
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return Some(true),
    };
    let lines: Vec<&str> = raw
        .lines()
        .map(|l| l.split('#').next().unwrap_or("").trim())
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() != 1 {
        return Some(true);
    }
    let Some((key, value)) = lines[0].split_once(':') else {
        return Some(true);
    };
    if key.trim() != "tier" {
        return Some(true);
    }
    let tier = value.trim().trim_matches(|c| c == '"' || c == '\'');
    match tier {
        "summary_only" | "open_local_default" => Some(false),
        "strict_offline" => Some(true),
        _ => Some(true),
    }
}

/// Atomically writes the canonical `<vault>/.osi/privacy.yaml` policy, rejecting symlinks so
/// writes remain strictly confined inside the vault.
pub fn write_vault_privacy_strict_offline(vault_root: &Path, enabled: bool) -> Result<()> {
    if !enabled {
        if let Some(env_policy) = std::env::var_os("OSI_PRIVACY_POLICY").filter(|v| !v.is_empty()) {
            if read_privacy_policy_file(Path::new(&env_policy)).unwrap_or(true) {
                return Err(Error::PermissionDenied(
                    "OSI_PRIVACY_POLICY pins strict_offline mode and cannot be relaxed at runtime"
                        .into(),
                ));
            }
        }
    }
    let osi_dir = vault_root.join(".osi");
    if let Ok(meta) = fs::symlink_metadata(&osi_dir) {
        if meta.file_type().is_symlink() {
            return Err(Error::PathTraversal(
                "vault .osi directory must not be a symlink".into(),
            ));
        }
    }
    fs::create_dir_all(&osi_dir)?;
    let path = osi_dir.join("privacy.yaml");
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err(Error::PathTraversal(
                "vault privacy.yaml must not be a symlink".into(),
            ));
        }
    }
    let body = if enabled {
        "tier: strict_offline\n"
    } else {
        "tier: summary_only\n"
    };
    atomic_write(&path, body.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub strict_offline: bool,
}

#[derive(Debug)]
pub struct SettingsStore {
    path: PathBuf,
    current: Settings,
}

impl SettingsStore {
    /// Loads settings from `path`. A missing file defaults to `strict_offline = false` on clean
    /// install; a symlink, unreadable file, or corrupt JSON fails closed (`strict_offline = true`).
    pub fn load(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let current = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => fs::read(&path)
                .ok()
                .and_then(|raw| serde_json::from_slice::<Settings>(&raw).ok())
                .unwrap_or(Settings {
                    strict_offline: true,
                }),
            _ => Settings {
                strict_offline: true,
            },
        };
        Self { path, current }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self) -> &Settings {
        &self.current
    }

    pub fn set_strict_offline(&mut self, enabled: bool) -> Result<bool> {
        let mut next = self.current.clone();
        next.strict_offline = enabled;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        atomic_write(&self.path, serde_json::to_string_pretty(&next)?.as_bytes())?;
        self.current = next;
        Ok(enabled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_offline_defaults_off_and_persists_across_reloads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config/nested").join(SETTINGS_FILE_NAME);
        let mut store = SettingsStore::load(&path);
        assert!(!store.get().strict_offline);
        assert!(store.set_strict_offline(true).unwrap());
        assert!(
            SettingsStore::load(&path).get().strict_offline,
            "must survive a restart"
        );
        store.set_strict_offline(false).unwrap();
        assert!(!SettingsStore::load(&path).get().strict_offline);
        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"strictOffline\": false"));
    }

    #[test]
    fn corrupt_or_partial_files_fail_closed_while_empty_json_defaults_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(&path, b"{not json").unwrap();
        assert!(
            SettingsStore::load(&path).get().strict_offline,
            "corrupt settings JSON must fail closed to strict_offline = true"
        );
        fs::write(&path, b"{}").unwrap();
        assert!(!SettingsStore::load(&path).get().strict_offline);
        fs::write(&path, br#"{"strictOffline":true,"futureKey":1}"#).unwrap();
        assert!(SettingsStore::load(&path).get().strict_offline);
        // a failed save leaves the in-memory value unchanged
        let mut store = SettingsStore::load(dir.path().join("file-as-dir"));
        fs::create_dir_all(dir.path().join("file-as-dir")).unwrap();
        assert!(store.set_strict_offline(true).is_err());
        assert!(!store.get().strict_offline);
    }

    #[test]
    fn vault_privacy_yaml_round_trip_and_fail_closed_parsing() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("OSI-Vault");
        assert_eq!(read_vault_privacy_strict_offline(&vault), None);

        write_vault_privacy_strict_offline(&vault, true).unwrap();
        assert_eq!(read_vault_privacy_strict_offline(&vault), Some(true));
        assert_eq!(
            fs::read_to_string(vault.join(".osi/privacy.yaml")).unwrap(),
            "tier: strict_offline\n"
        );

        write_vault_privacy_strict_offline(&vault, false).unwrap();
        assert_eq!(read_vault_privacy_strict_offline(&vault), Some(false));
        assert_eq!(
            fs::read_to_string(vault.join(".osi/privacy.yaml")).unwrap(),
            "tier: summary_only\n"
        );

        // Malformed or extra keys fail closed to strict_offline = true
        for bad in ["", "tier: [broken", "tier: relaxed\n", "tier: summary_only\nextra: 1\n"] {
            fs::write(vault.join(".osi/privacy.yaml"), bad).unwrap();
            assert_eq!(
                read_vault_privacy_strict_offline(&vault),
                Some(true),
                "expected fail-closed for {bad:?}"
            );
        }
    }
}
