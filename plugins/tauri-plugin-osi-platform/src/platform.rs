//! Platform-independent state and orchestration shared by the desktop and iOS backends.
//! Everything that touches the vault happens here, in Rust, on every platform; the native
//! layer only stages files into hidden vault directories that this module validates.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, RwLock},
};

use crate::{
    error::{Error, Result},
    models::{
        HandoffPayload, LabImageCaptureResult, PickedFile, VideoExportFinishResult,
        VideoExportStartRequest,
    },
    native::{CapturedImage, StagedItem},
    settings::SettingsStore,
    vault::{
        atomic_write, folder_for_extension, move_to_unique, picked_file, sanitize_file_name,
        split_extension, studio_folder, Vault, HANDOFF_FOLDER, PACKAGE_MARKER,
    },
    video::{VideoRegistry, VideoSession},
};

/// Where `pick_files` puts files no studio folder claims by extension.
pub const UNROUTED_IMPORTS: &str = "Imports";

pub struct PlatformCore {
    vault: Vault,
    settings: Mutex<SettingsStore>,
    videos: Mutex<VideoRegistry>,
    /// Host-tracked studio slug currently mounted in `"main"` via top-level navigation (iOS).
    /// Prevents `window.history.replaceState(null, '', '/index.html')` from escalating to Hub.
    latched_main_studio: RwLock<Option<String>>,
    live_v2_replay: Mutex<crate::live_v2::OsiReplayGuard>,
}

impl PlatformCore {
    pub fn new(vault_root: impl AsRef<Path>, settings_path: impl Into<PathBuf>) -> Result<Self> {
        Ok(Self {
            vault: Vault::open(vault_root)?,
            settings: Mutex::new(SettingsStore::load(settings_path)),
            videos: Mutex::new(VideoRegistry::default()),
            latched_main_studio: RwLock::new(None),
            live_v2_replay: Mutex::new(crate::live_v2::OsiReplayGuard::default()),
        })
    }

    pub fn latched_main_studio(&self) -> Option<String> {
        self.latched_main_studio
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_latched_main_studio(&self, studio: Option<String>) {
        *self
            .latched_main_studio
            .write()
            .unwrap_or_else(|e| e.into_inner()) = studio;
    }

    pub fn vault(&self) -> &Vault {
        &self.vault
    }

    pub fn strict_offline(&self) -> bool {
        if let Some(from_vault) =
            crate::settings::read_vault_privacy_strict_offline(self.vault.root())
        {
            return from_vault;
        }
        self.settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get()
            .strict_offline
    }

    pub fn set_strict_offline(&self, enabled: bool) -> Result<bool> {
        crate::settings::write_vault_privacy_strict_offline(self.vault.root(), enabled)?;
        self.settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_strict_offline(enabled)
    }

    pub fn videos(&self) -> std::sync::MutexGuard<'_, VideoRegistry> {
        self.videos.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn live_v2_replay(&self) -> std::sync::MutexGuard<'_, crate::live_v2::OsiReplayGuard> {
        self.live_v2_replay.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Destination folder for an import: explicit studio first, then the extension table,
    /// then `Handoff/Imports`.
    pub fn import_dir(&self, studio_slug: Option<&str>, name: &str) -> Result<PathBuf> {
        if let Some(slug) = studio_slug.filter(|s| !s.trim().is_empty()) {
            let folder = crate::vault::studio_folder_path(slug)?;
            return Ok(self.vault.folder_dir(&folder));
        }
        let ext = split_extension(name).1;
        Ok(match folder_for_extension(ext) {
            Some(folder) => self.vault.folder_dir(folder),
            None => self.vault.folder_dir(HANDOFF_FOLDER).join(UNROUTED_IMPORTS),
        })
    }

    /// Moves items a native picker copied into `staging_dir` to their vault folders without
    /// overwriting anything, then removes the staging directory. Items whose path is not
    /// inside `staging_dir` or that contain symlinks/special files are rejected.
    pub fn import_staged(
        &self,
        staging_dir: &Path,
        items: Vec<StagedItem>,
        studio_slug: Option<&str>,
        mark_packages: bool,
    ) -> Result<Vec<PickedFile>> {
        fn reject_symlinks_recursive(path: &Path) -> Result<()> {
            let meta = fs::symlink_metadata(path)?;
            if meta.file_type().is_symlink() {
                return Err(Error::PathTraversal(format!(
                    "staged import {} contains a symbolic link",
                    path.display()
                )));
            }
            if meta.is_dir() {
                for entry in fs::read_dir(path)? {
                    let entry = entry?;
                    reject_symlinks_recursive(&entry.path())?;
                }
            } else if !meta.is_file() {
                return Err(Error::InvalidPath(format!(
                    "staged import {} is not a regular file or directory",
                    path.display()
                )));
            }
            Ok(())
        }

        let result = (|| {
            let staging = staging_dir.canonicalize()?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let source = PathBuf::from(&item.path);
                self.vault.ensure_within(&staging, &source)?;
                if !source.exists() {
                    return Err(Error::NotFound(item.path));
                }
                reject_symlinks_recursive(&source)?;
                let name = sanitize_file_name(&item.name, "import");
                let dest_dir = self.import_dir(studio_slug, &name)?;
                fs::create_dir_all(&dest_dir)?;
                if mark_packages && item.is_directory {
                    atomic_write(&source.join(PACKAGE_MARKER), b"")?;
                }
                let final_path = move_to_unique(&source, &dest_dir, &name)?;
                out.push(picked_file(&final_path));
            }
            Ok(out)
        })();
        let _ = fs::remove_dir_all(staging_dir);
        result
    }

    /// Names a capture written by the camera into `staging_dir` and moves it to `Imaging/`.
    pub fn import_capture(
        &self,
        staging_dir: &Path,
        capture: CapturedImage,
        label: Option<&str>,
    ) -> Result<LabImageCaptureResult> {
        self.import_capture_for_studio(staging_dir, capture, label, "pixelogy")
    }

    /// Names a capture written by the camera into `staging_dir` and moves it into the target
    /// studio's vault folder (`Imaging/` for `pixelogy`/Hub, `CellCounts/` for `cytocount`).
    pub fn import_capture_for_studio(
        &self,
        staging_dir: &Path,
        capture: CapturedImage,
        label: Option<&str>,
        target_studio: &str,
    ) -> Result<LabImageCaptureResult> {
        let result = (|| {
            let staging = staging_dir.canonicalize()?;
            let source = PathBuf::from(&capture.path);
            self.vault.ensure_within(&staging, &source)?;
            let ext = match capture.format.as_str() {
                "dng" | "tiff" | "png" => capture.format.as_str(),
                other => {
                    return Err(Error::InvalidArgument(format!(
                        "unexpected capture format {other}"
                    )))
                }
            };
            let stamp = crate::handoff::now_iso().replace(':', "-");
            let stem = label
                .map(|l| sanitize_file_name(l, "lab-image"))
                .unwrap_or_else(|| format!("lab-image-{stamp}"));
            let name = format!("{stem}.{ext}");
            let dir = self.vault.folder_dir(studio_folder(target_studio)?);
            let final_path = move_to_unique(&source, &dir, &name)?;
            let file = picked_file(&final_path);
            Ok(LabImageCaptureResult {
                path: file.path,
                name: file.name,
                width: capture.width,
                height: capture.height,
                bit_depth: capture.bit_depth,
                format: capture.format.clone(),
                sha256: capture.sha256.clone(),
            })
        })();
        let _ = fs::remove_dir_all(staging_dir);
        result
    }

    /// Registers a video export: picks the output folder and the hidden partial file the
    /// encoder writes to.
    pub fn start_video(&self, request: VideoExportStartRequest) -> Result<VideoSession> {
        self.start_video_with_owner(request, None)
    }

    /// Registers a video export bound to an optional studio owner (`None` = Hub).
    pub fn start_video_with_owner(
        &self,
        request: VideoExportStartRequest,
        owner: Option<String>,
    ) -> Result<VideoSession> {
        let folder = crate::vault::studio_folder_path(
            request.studio_slug.as_deref().unwrap_or("figsmith"),
        )?;
        let output_dir = self.vault.folder_dir(&folder);
        fs::create_dir_all(&output_dir)?;
        let partial_dir = self.vault.root().join(".osi").join("exports");
        fs::create_dir_all(&partial_dir)?;
        let mut videos = self.videos();
        let mut session = videos.start_with_owner(request, PathBuf::new(), output_dir, owner)?;
        session.partial_path = partial_dir.join(format!(
            "{}.partial.{}",
            session.id,
            session.request.format.extension()
        ));
        videos.set_partial_path(&session.id, session.partial_path.clone());
        Ok(session)
    }

    /// Moves a finished encoder output to `<folder>/<suggestedName>.<ext>` (never overwriting).
    pub fn publish_video(&self, session: &VideoSession) -> Result<VideoExportFinishResult> {
        let ext = session.request.format.extension();
        let base = sanitize_file_name(&session.request.suggested_name, "export");
        let (stem, given_ext) = split_extension(&base);
        let stem = if given_ext.eq_ignore_ascii_case(ext) {
            stem
        } else {
            base.as_str()
        };
        let name = format!("{stem}.{ext}");
        let final_path = move_to_unique(&session.partial_path, &session.output_dir, &name)?;
        Ok(VideoExportFinishResult {
            size_bytes: fs::metadata(&final_path)?.len(),
            path: final_path.to_string_lossy().into_owned(),
            duration_sec: session.duration_sec(),
        })
    }

    pub fn discard_video(&self, session: &VideoSession) {
        let _ = fs::remove_file(&session.partial_path);
    }

    /// Writes a share-sheet file to a fresh hidden directory, keeping the readable file name
    /// (the share sheet shows it to the user and to the receiving app).
    pub fn prepare_share_file(&self, suggested_name: &str, bytes: &[u8]) -> Result<PathBuf> {
        let dir = self.vault.scratch_dir("share")?;
        let path = dir.join(sanitize_file_name(suggested_name, "export.bin"));
        atomic_write(&path, bytes)?;
        Ok(path)
    }

    /// Startup cleanup: no export, pick or capture can be in flight when the app starts, so
    /// anything left in those scratch areas (e.g. after the app was killed mid-export, including
    /// multi-GB GIF/WebP frame spools) is garbage.
    pub fn clear_stale_scratch(&self) {
        for purpose in ["exports", "pick", "capture"] {
            let _ = fs::remove_dir_all(self.vault.root().join(".osi").join(purpose));
        }
    }

    /// Removes share directories older than one hour (the share sheet may still be reading the
    /// newest ones).
    pub fn sweep_share_files(&self) {
        let root = self.vault.root().join(".osi").join("share");
        let Ok(entries) = fs::read_dir(&root) else {
            return;
        };
        let cutoff = std::time::Duration::from_secs(3600);
        for entry in entries.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > cutoff);
            if old {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    pub fn handoff_event(payload: &HandoffPayload) -> serde_json::Value {
        let rel_path = format!(
            "OSI-Vault/{HANDOFF_FOLDER}/{}/payload/{}",
            payload.handoff_id, payload.file_name
        );
        serde_json::json!({
            "handoffId": payload.handoff_id,
            "fromStudio": payload.from_studio,
            "toStudio": payload.to_studio,
            "mimeType": payload.mime_type,
            "filePath": rel_path,
            "label": payload.label,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::VideoFormat;

    fn core() -> (tempfile::TempDir, PlatformCore) {
        let dir = tempfile::tempdir().unwrap();
        let core = PlatformCore::new(
            dir.path().join("Documents/OSI-Vault"),
            dir.path().join("config/osi-platform.settings.json"),
        )
        .unwrap();
        (dir, core)
    }

    fn stage(dir: &Path, name: &str, bytes: &[u8]) -> StagedItem {
        let sub = dir.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&sub).unwrap();
        let p = sub.join(name);
        fs::write(&p, bytes).unwrap();
        StagedItem {
            path: p.to_string_lossy().into_owned(),
            name: name.into(),
            is_directory: false,
        }
    }

    #[test]
    fn strict_offline_round_trip_through_core() {
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("cfg.json");
        let core = PlatformCore::new(dir.path().join("v"), &settings).unwrap();
        assert!(!core.strict_offline());
        core.set_strict_offline(true).unwrap();
        let reopened = PlatformCore::new(dir.path().join("v"), &settings).unwrap();
        assert!(reopened.strict_offline());
    }

    #[test]
    fn import_routes_by_studio_then_extension_and_never_overwrites() {
        let (_d, core) = core();
        let staging = core.vault().scratch_dir("pick").unwrap();
        let items = vec![
            stage(&staging, "pUC19.gb", b"a"),
            stage(&staging, "pUC19.gb", b"b"),
            stage(&staging, "sample.fcs", b"c"),
            stage(&staging, "mystery.xyz123", b"d"),
        ];
        let out = core.import_staged(&staging, items, None, false).unwrap();
        let rel: Vec<_> = out
            .iter()
            .map(|f| {
                Path::new(&f.path)
                    .strip_prefix(core.vault().root())
                    .unwrap()
                    .to_owned()
            })
            .collect();
        assert_eq!(
            rel,
            vec![
                PathBuf::from("Plasmids/pUC19.gb"),
                PathBuf::from("Plasmids/pUC19 (1).gb"),
                PathBuf::from("Cytometry/sample.fcs"),
                PathBuf::from("Handoff/Imports/mystery.xyz123"),
            ]
        );
        assert!(!staging.exists(), "staging is cleaned up");

        let staging = core.vault().scratch_dir("pick").unwrap();
        let out = core
            .import_staged(
                &staging,
                vec![stage(&staging, "x.csv", b"e")],
                Some("figsmith"),
                false,
            )
            .unwrap();
        assert!(Path::new(&out[0].path).starts_with(core.vault().root().join("Figures")));
    }

    #[test]
    fn import_rejects_items_outside_staging() {
        let (d, core) = core();
        let staging = core.vault().scratch_dir("pick").unwrap();
        fs::write(d.path().join("elsewhere.gb"), b"x").unwrap();
        let rogue = StagedItem {
            path: d.path().join("elsewhere.gb").to_string_lossy().into_owned(),
            name: "elsewhere.gb".into(),
            is_directory: false,
        };
        assert!(matches!(
            core.import_staged(&staging, vec![rogue], None, false),
            Err(Error::PathTraversal(_))
        ));
        assert!(
            d.path().join("elsewhere.gb").exists(),
            "outside file untouched"
        );
        assert!(!staging.exists());
    }

    #[test]
    fn folder_import_is_marked_as_package() {
        let (_d, core) = core();
        let staging = core.vault().scratch_dir("pick").unwrap();
        let folder = staging.join("abc").join("10");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("fid"), b"1234").unwrap();
        let item = StagedItem {
            path: folder.to_string_lossy().into_owned(),
            name: "10".into(),
            is_directory: true,
        };
        let out = core
            .import_staged(&staging, vec![item], Some("bondsmith"), true)
            .unwrap();
        assert_eq!(out[0].name, "10");
        assert_eq!(out[0].size_bytes, 4);
        let listed = core.vault().list(Some("bondsmith")).unwrap();
        assert_eq!(listed.len(), 1, "package listed as one item: {listed:?}");
    }

    #[test]
    fn capture_is_named_and_moved_to_imaging() {
        let (_d, core) = core();
        let staging = core.vault().scratch_dir("capture").unwrap();
        let raw = staging.join("cap.dng");
        fs::write(&raw, b"DNG").unwrap();
        let cap = CapturedImage {
            path: raw.to_string_lossy().into_owned(),
            width: 4032,
            height: 3024,
            bit_depth: 12,
            format: "dng".into(),
            sha256: "ab".repeat(32),
        };
        let res = core
            .import_capture(&staging, cap, Some("gel 1/lane 3"))
            .unwrap();
        assert_eq!(res.name, "gel 1_lane 3.dng");
        assert!(Path::new(&res.path).starts_with(core.vault().root().join("Imaging")));
        assert_eq!(res.bit_depth, 12);
        assert!(!staging.exists());
    }

    #[test]
    fn video_partial_is_hidden_and_published_with_extension() {
        let (_d, core) = core();
        let session = core
            .start_video(VideoExportStartRequest {
                width: 2,
                height: 2,
                fps: 4.0,
                format: VideoFormat::Mp4,
                suggested_name: "timelapse.mp4".into(),
                total_frames: None,
                studio_slug: Some("pixelogy".into()),
            })
            .unwrap();
        assert!(session
            .partial_path
            .starts_with(core.vault().root().join(".osi/exports")));
        assert_eq!(
            core.videos().get(&session.id).unwrap().partial_path,
            session.partial_path
        );
        core.videos().accept_frame(&session.id, 0, 16).unwrap();
        core.videos().accept_frame(&session.id, 1, 16).unwrap();
        let session = core.videos().take_for_finish(&session.id).unwrap();
        fs::write(&session.partial_path, b"mp4 bytes").unwrap();
        let res = core.publish_video(&session).unwrap();
        assert!(res.path.ends_with("Imaging/timelapse.mp4"), "{}", res.path);
        assert_eq!(res.size_bytes, 9);
        assert!((res.duration_sec - 0.5).abs() < 1e-9);
        assert!(core.vault().list(Some("pixelogy")).unwrap().len() == 1);
    }

    #[test]
    fn stale_scratch_is_cleared_but_share_and_vault_files_are_kept() {
        let (_d, core) = core();
        let export = core
            .vault()
            .root()
            .join(".osi/exports/abc.partial.gif.rgba-spool");
        fs::create_dir_all(export.parent().unwrap()).unwrap();
        fs::write(&export, b"spool").unwrap();
        let pick = core.vault().scratch_dir("pick").unwrap();
        let capture = core.vault().scratch_dir("capture").unwrap();
        let share = core.prepare_share_file("a.csv", b"a").unwrap();
        let kept = core.vault().write_bytes("sigcurve", "a.csv", b"a").unwrap();
        core.clear_stale_scratch();
        assert!(!export.exists() && !pick.exists() && !capture.exists());
        assert!(share.exists() && Path::new(&kept.path).exists());
    }

    #[test]
    fn share_files_keep_their_name_inside_hidden_scratch() {
        let (_d, core) = core();
        let p = core.prepare_share_file("../Figure 1.pdf", b"%PDF").unwrap();
        assert_eq!(p.file_name().unwrap(), "_Figure 1.pdf");
        assert!(p.starts_with(core.vault().root().join(".osi/share")));
        assert!(
            core.vault().list(None).unwrap().is_empty(),
            "scratch is not listed"
        );
        core.sweep_share_files();
        assert!(p.exists(), "fresh share files survive the sweep");
    }
}
