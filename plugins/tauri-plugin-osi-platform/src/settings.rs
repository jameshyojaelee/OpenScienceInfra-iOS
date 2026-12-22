//! Global platform settings shared by every studio (currently the strict-offline switch),
//! persisted as JSON with atomic replacement.

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{error::Result, vault::atomic_write};

pub const SETTINGS_FILE_NAME: &str = "osi-platform.settings.json";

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
    /// Loads settings from `path`. A missing or unreadable/corrupt file yields defaults
    /// (strict offline off) rather than failing app start-up; the next save repairs it.
    pub fn load(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let current = fs::read(&path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<Settings>(&raw).ok())
            .unwrap_or_default();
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
    fn corrupt_or_partial_files_fall_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(&path, b"{not json").unwrap();
        assert!(!SettingsStore::load(&path).get().strict_offline);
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
}
