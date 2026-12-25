//! The shared OSI Vault: `<root>/{Plasmids,Cytometry,Imaging,CellCounts,Chemistry,Stats,Figures,Handoff}`.
//!
//! Every path that enters from the webview is checked here:
//! * names supplied by a studio are rejected (not rewritten) unless every component is a plain,
//!   visible file name (no `..`, `.`, absolute roots, backslashes, NUL/control characters or
//!   leading dots);
//! * the deepest existing ancestor is canonicalized and must stay inside the canonical vault
//!   root, which also defeats symlinks planted inside the vault;
//! * writes go to a hidden temp file in the destination directory, are fsynced and renamed into
//!   place, so readers never observe a partial file.

use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

use sha2::{Digest, Sha256};

use crate::{
    error::{Error, Result},
    models::PickedFile,
};

/// Name of the vault directory inside the app's Documents (iOS) or app-data (desktop) directory.
pub const VAULT_DIR_NAME: &str = "OSI-Vault";
pub const HANDOFF_FOLDER: &str = "Handoff";
pub const REVIEWS_FOLDER: &str = "Reviews";
const MAX_HASH_ON_LIST_BYTES: u64 = 64 * 1024 * 1024;
/// Marker written inside folders imported with `pick_folder` so `vault_list` reports them as a
/// single item (an OME-Zarr store or a Bruker NMR experiment) instead of their contents.
pub const PACKAGE_MARKER: &str = ".osi-package";
/// Largest payload `vault_read_bytes` returns over IPC.
pub const MAX_READ_BYTES: u64 = 512 * 1024 * 1024;
const MAX_COMPONENT_BYTES: usize = 255;
const MAX_LIST_DEPTH: usize = 8;
const MAX_LIST_ENTRIES: usize = 10_000;

/// Studio slug -> vault folder. Matches `studios.lock.json` and OSI v2 Vault layout.
pub const STUDIO_FOLDERS: &[(&str, &str)] = &[
    ("pstash", "Plasmids"),
    ("flowcyto", "Cytometry"),
    ("pixelogy", "Imaging"),
    ("cytocount", "CellCounts"),
    ("bondsmith", "Chemistry"),
    ("sigcurve", "Stats"),
    ("figsmith", "Figures"),
    ("handoff", HANDOFF_FOLDER),
];

/// Validates a dynamic App #8+ studio slug (`^[a-z0-9][a-z0-9-]{0,31}$`).
pub fn is_valid_studio_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 32
        && !slug.starts_with('-')
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Resolves a studio slug (`pstash`, `cytocount`) or a folder name (`Plasmids`, `CellCounts`,
/// any case) to its canonical vault folder.
pub fn studio_folder(slug_or_folder: &str) -> Result<&'static str> {
    let wanted = slug_or_folder.trim();
    STUDIO_FOLDERS
        .iter()
        .find(|(slug, folder)| {
            wanted.eq_ignore_ascii_case(slug) || wanted.eq_ignore_ascii_case(folder)
        })
        .map(|(_, folder)| *folder)
        .ok_or_else(|| Error::UnknownStudio(slug_or_folder.to_string()))
}

/// Resolves a canonical studio folder OR a dynamic `apps/<slug>` (`Apps/<slug>`) path for App #8+.
pub fn studio_folder_path(slug_or_folder: &str) -> Result<String> {
    if let Ok(known) = studio_folder(slug_or_folder) {
        return Ok(known.to_string());
    }
    let trimmed = slug_or_folder.trim();
    if trimmed.eq_ignore_ascii_case("reviews") {
        return Ok(REVIEWS_FOLDER.to_string());
    }
    if let Some(rest) = trimmed
        .strip_prefix("apps/")
        .or_else(|| trimmed.strip_prefix("Apps/"))
    {
        if is_valid_studio_slug(rest) {
            return Ok(format!("Apps/{rest}"));
        }
    }
    Err(Error::UnknownStudio(slug_or_folder.to_string()))
}

/// Routes an imported file to a studio folder by extension (used when `pick_files` is called
/// without a `studioSlug`). `None` means "no studio claims it": it goes to `Handoff/Imports`.
pub fn folder_for_extension(extension: &str) -> Option<&'static str> {
    let ext = extension.trim_start_matches('.').to_ascii_lowercase();
    let folder = match ext.as_str() {
        "pstash" | "dna" | "rna" | "prot" | "ftrs" | "gb" | "gbk" | "genbank" | "ape"
        | "fasta" | "fa" | "fna" | "faa" | "fastq" | "fq" | "ab1" | "abi" | "scf" | "ztr"
        | "gff" | "gff3" | "xdna" | "embl" | "sbd" | "sbol" | "snapgene" => "Plasmids",
        "fcs" | "lmd" | "wsp" | "flowcyto" | "acs" => "Cytometry",
        "tif" | "tiff" | "btf" | "ome" | "zarr" | "czi" | "nd2" | "lif" | "lsm" | "ims"
        | "oib" | "oif" | "oir" | "vsi" | "svs" | "scn" | "ndpi" | "mrxs" | "qptiff" | "dcm"
        | "nii" | "gel" | "dng" | "png" | "jpg" | "jpeg" | "heic" | "heif" | "bmp" | "gif"
        | "pixelogy" => "Imaging",
        "chem" | "chemz" | "mol" | "mol2" | "sdf" | "smi" | "smiles" | "pdb" | "cif" | "mmcif"
        | "xyz" | "cdx" | "cdxml" | "jdx" | "dx" | "jcamp" | "fid" | "ser" | "mnova"
        | "bondsmith" => "Chemistry",
        "csv" | "tsv" | "txt" | "xlsx" | "xls" | "pzfx" | "prism" | "sav" | "sigcurve" => "Stats",
        "svg" | "pdf" | "eps" | "ai" | "figsmith" | "figsmithz" => "Figures",
        _ => return None,
    };
    Some(folder)
}

/// Checks a studio-supplied vault-relative name such as `constructs/pUC19.gb`.
/// Rejects instead of rewriting, so a malicious name can never be "fixed up" into a valid one.
pub fn validate_relative_name(name: &str) -> Result<PathBuf> {
    let reject = |why: &str| Err(Error::InvalidPath(format!("{name:?}: {why}")));
    if name.is_empty() {
        return reject("empty name");
    }
    if name.chars().any(|c| c == '\0' || c.is_control()) {
        return reject("control characters are not allowed");
    }
    if name.contains('\\') {
        return reject("backslashes are not allowed");
    }
    if name.starts_with('/') {
        return reject("absolute paths are not allowed");
    }
    let mut out = PathBuf::new();
    for raw in name.split('/') {
        if raw.is_empty() {
            return reject("empty path component");
        }
        if raw == "." || raw == ".." {
            return reject("relative components are not allowed");
        }
        if raw.starts_with('.') {
            return reject("hidden names are reserved for the vault");
        }
        if raw.len() > MAX_COMPONENT_BYTES {
            return reject("path component is too long");
        }
        if raw.trim() != raw {
            return reject("leading or trailing whitespace");
        }
        out.push(raw);
    }
    // Belt and braces: the platform parser must agree that only normal components remain.
    if !out.components().all(|c| matches!(c, Component::Normal(_))) {
        return reject("only plain file names are allowed");
    }
    Ok(out)
}

/// Turns a free-form suggested name (share sheet, handoff, export) into one safe file name.
/// Unlike [`validate_relative_name`] this rewrites, because the caller does not choose a path.
pub fn sanitize_file_name(name: &str, fallback: &str) -> String {
    let mut cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '_' || c == '.') {
        cleaned = fallback.to_string();
    }
    truncate_preserving_extension(&cleaned, 180)
}

fn truncate_preserving_extension(name: &str, max_bytes: usize) -> String {
    if name.len() <= max_bytes {
        return name.to_string();
    }
    let (stem, ext) = split_extension(name);
    let ext_part = if ext.is_empty() || ext.len() > 16 {
        String::new()
    } else {
        format!(".{ext}")
    };
    let budget = max_bytes.saturating_sub(ext_part.len());
    let mut cut = budget.min(stem.len());
    while !stem.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}{}", &stem[..cut], ext_part)
}

/// `("figure.final", "svg")` for `figure.final.svg`; dotfiles have no extension.
pub fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < name.len() => (&name[..idx], &name[idx + 1..]),
        _ => (name, ""),
    }
}

fn is_hidden(name: &std::ffi::OsStr) -> bool {
    name.to_string_lossy().starts_with('.')
}

/// Writes `bytes` to `target` atomically: hidden temp file in the same directory (`0600` on Unix),
/// fsync, rename over the destination (refusing symlinks), then a best-effort fsync of the directory.
pub fn atomic_write(target: &Path, bytes: &[u8]) -> Result<()> {
    let dir = target
        .parent()
        .ok_or_else(|| Error::InvalidPath(format!("{} has no parent", target.display())))?;
    if let Ok(dir_meta) = fs::symlink_metadata(dir) {
        if dir_meta.file_type().is_symlink() {
            return Err(Error::PathTraversal(format!(
                "{} parent directory is a symbolic link",
                target.display()
            )));
        }
    }
    if let Ok(target_meta) = fs::symlink_metadata(target) {
        if target_meta.file_type().is_symlink() {
            return Err(Error::PathTraversal(format!(
                "{} is a symbolic link",
                target.display()
            )));
        }
    }
    let file_name = target
        .file_name()
        .ok_or_else(|| Error::InvalidPath(format!("{} has no file name", target.display())))?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        file_name.to_string_lossy(),
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| -> Result<()> {
        let mut opts = File::options();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if let Ok(target_meta) = fs::symlink_metadata(target) {
            if target_meta.file_type().is_symlink() {
                return Err(Error::PathTraversal(format!(
                    "{} is a symbolic link",
                    target.display()
                )));
            }
        }
        fs::rename(&tmp, target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    #[cfg(unix)]
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

/// Moves `source` to `dir/name`, or `dir/name (1).ext`, `dir/name (2).ext`... Never overwrites.
/// The name is reserved first with an exclusive create (`create_new` file or `create_dir`),
/// then `rename` replaces that empty placeholder atomically. No hard links are needed, so this
/// works inside the iOS sandbox. `source` and `dir` must be on the same volume (both live in
/// the vault).
pub fn move_to_unique(source: &Path, dir: &Path, name: &str) -> Result<PathBuf> {
    let (stem, ext) = split_extension(name);
    let is_dir = fs::symlink_metadata(source)?.is_dir();
    for attempt in 0..10_000u32 {
        let candidate_name = match (attempt, ext.is_empty()) {
            (0, _) => name.to_string(),
            (n, true) => format!("{stem} ({n})"),
            (n, false) => format!("{stem} ({n}).{ext}"),
        };
        let candidate = dir.join(&candidate_name);
        let reserved = if is_dir {
            fs::create_dir(&candidate)
        } else {
            File::options()
                .write(true)
                .create_new(true)
                .open(&candidate)
                .map(drop)
        };
        match reserved {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
        if let Err(e) = fs::rename(source, &candidate) {
            let _ = if is_dir {
                fs::remove_dir(&candidate)
            } else {
                fs::remove_file(&candidate)
            };
            return Err(e.into());
        }
        return Ok(candidate);
    }
    Err(Error::InvalidArgument(format!(
        "no free file name for {name}"
    )))
}

/// Recursive size of a file or directory (symlinks are not followed).
pub fn size_of(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.is_dir() {
        fs::read_dir(path)
            .map(|entries| entries.flatten().map(|e| size_of(&e.path())).sum())
            .unwrap_or(0)
    } else if meta.is_file() {
        meta.len()
    } else {
        0
    }
}

fn sha256_file_bounded(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_HASH_ON_LIST_BYTES {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Some(out)
}

pub fn picked_file(path: &Path) -> PickedFile {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = split_extension(&name).1.to_ascii_lowercase();
    PickedFile {
        path: path.to_string_lossy().into_owned(),
        size_bytes: size_of(path),
        sha256: sha256_file_bounded(path),
        name,
        extension,
    }
}

#[derive(Debug, Clone)]
pub struct Vault {
    /// Canonical absolute root (`.../OSI-Vault`).
    root: PathBuf,
}

impl Vault {
    /// Creates the vault layout under `root` if needed and canonicalizes the root, refusing symlinks.
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref();
        if let Ok(meta) = fs::symlink_metadata(root) {
            if meta.file_type().is_symlink() {
                return Err(Error::PathTraversal(format!(
                    "vault root {} must not be a symbolic link",
                    root.display()
                )));
            }
        }
        fs::create_dir_all(root)?;
        if fs::symlink_metadata(root)?.file_type().is_symlink() {
            return Err(Error::PathTraversal(format!(
                "vault root {} must not be a symbolic link",
                root.display()
            )));
        }
        let root = root.canonicalize()?;
        for (_, folder) in STUDIO_FOLDERS {
            let sub = root.join(folder);
            if let Ok(meta) = fs::symlink_metadata(&sub) {
                if meta.file_type().is_symlink() {
                    return Err(Error::PathTraversal(format!(
                        "vault folder {} must not be a symbolic link",
                        sub.display()
                    )));
                }
            }
            fs::create_dir_all(&sub)?;
        }
        for extra in [REVIEWS_FOLDER, "Apps"] {
            let sub = root.join(extra);
            if let Ok(meta) = fs::symlink_metadata(&sub) {
                if meta.file_type().is_symlink() {
                    return Err(Error::PathTraversal(format!(
                        "vault folder {} must not be a symbolic link",
                        sub.display()
                    )));
                }
            }
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn folder_dir(&self, folder: &str) -> PathBuf {
        self.root.join(folder)
    }

    /// Hidden scratch directory inside the vault (same volume, so `rename` is atomic).
    pub fn scratch_dir(&self, purpose: &str) -> Result<PathBuf> {
        let dir = self
            .root
            .join(".osi")
            .join(purpose)
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Ensures `candidate` (which may not exist yet) is inside `base`, rejecting symlinks at
    /// EVERY path component below `base` as well as at `candidate` itself.
    pub fn ensure_within(&self, base: &Path, candidate: &Path) -> Result<()> {
        if let Ok(base_meta) = fs::symlink_metadata(base) {
            if base_meta.file_type().is_symlink() {
                return Err(Error::PathTraversal(format!(
                    "{} is a symbolic link",
                    base.display()
                )));
            }
        }
        let canon_base = base.canonicalize()?;
        let mut existing = candidate.to_path_buf();
        while fs::symlink_metadata(&existing).is_err() {
            if !existing.pop() {
                return Err(Error::PathTraversal(candidate.display().to_string()));
            }
        }
        if fs::symlink_metadata(&existing)?.file_type().is_symlink() {
            return Err(Error::PathTraversal(format!(
                "{} is a symbolic link",
                existing.display()
            )));
        }
        let resolved = existing.canonicalize()?;
        if !resolved.starts_with(&canon_base) {
            return Err(Error::PathTraversal(candidate.display().to_string()));
        }
        // Walk from `base` down along `candidate` (when `candidate` starts with `base`) to ensure
        // no intermediate component inside `base` is an intra-vault symlink.
        if let Ok(rel) = candidate.strip_prefix(base).or_else(|_| candidate.strip_prefix(&canon_base)) {
            let mut cur = canon_base.clone();
            for comp in rel.components() {
                match comp {
                    Component::Normal(seg) => {
                        cur.push(seg);
                        if let Ok(meta) = fs::symlink_metadata(&cur) {
                            if meta.file_type().is_symlink() {
                                return Err(Error::PathTraversal(format!(
                                    "{} is a symbolic link",
                                    cur.display()
                                )));
                            }
                        }
                    }
                    _ => return Err(Error::PathTraversal(candidate.display().to_string())),
                }
            }
        }
        if let Ok(meta) = fs::symlink_metadata(candidate) {
            if meta.file_type().is_symlink() {
                return Err(Error::PathTraversal(format!(
                    "{} is a symbolic link",
                    candidate.display()
                )));
            }
        }
        Ok(())
    }

    /// Resolves a path given by a studio for reading: absolute paths must already be inside the
    /// vault, relative ones are joined to the root. Rejects any symlink component (including
    /// intra-vault symlinks crossing studio folders). The file must exist.
    pub fn resolve_existing(&self, path: &str) -> Result<PathBuf> {
        if path.is_empty() || path.contains('\0') {
            return Err(Error::InvalidPath(format!("{path:?}")));
        }
        let given = Path::new(path);
        let candidate = if given.is_absolute() {
            if given
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
            {
                return Err(Error::PathTraversal(path.to_string()));
            }
            // Reject any symlink component inside the vault along the unresolved path (handle OS
            // root aliases like `/var` -> `/private/var` on macOS by matching canonical root prefix).
            let comps: Vec<Component<'_>> = given.components().collect();
            let mut prefix = PathBuf::new();
            let mut root_idx = None;
            for (idx, comp) in comps.iter().enumerate() {
                prefix.push(comp.as_os_str());
                if prefix.canonicalize().ok().as_deref() == Some(self.root.as_path()) {
                    root_idx = Some(idx);
                    break;
                }
            }
            let Some(idx) = root_idx else {
                return Err(Error::PathTraversal(path.to_string()));
            };
            let mut cur = self.root.clone();
            for comp in &comps[idx + 1..] {
                let Component::Normal(seg) = comp else {
                    return Err(Error::PathTraversal(path.to_string()));
                };
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(m) if m.file_type().is_symlink() => {
                        return Err(Error::PathTraversal(format!(
                            "{} is a symbolic link",
                            cur.display()
                        )));
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        return Err(Error::NotFound(path.to_string()));
                    }
                    Err(e) => return Err(Error::Io(e)),
                }
            }
            cur
        } else {
            let rel = validate_relative_name(path)?;
            let mut cur = self.root.clone();
            for comp in rel.components() {
                let Component::Normal(seg) = comp else {
                    return Err(Error::PathTraversal(path.to_string()));
                };
                cur.push(seg);
                match fs::symlink_metadata(&cur) {
                    Ok(m) if m.file_type().is_symlink() => {
                        return Err(Error::PathTraversal(format!(
                            "{} is a symbolic link",
                            cur.display()
                        )));
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        return Err(Error::NotFound(path.to_string()));
                    }
                    Err(e) => return Err(Error::Io(e)),
                }
            }
            cur
        };
        let resolved = candidate.canonicalize().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Error::NotFound(path.to_string())
            } else {
                Error::Io(e)
            }
        })?;
        if !resolved.starts_with(&self.root) {
            return Err(Error::PathTraversal(path.to_string()));
        }
        // Hidden internals (.osi scratch, partial exports, temp files) are not readable.
        let rel = resolved.strip_prefix(&self.root).expect("checked above");
        if rel.components().any(|c| is_hidden(c.as_os_str())) {
            return Err(Error::PathTraversal(path.to_string()));
        }
        Ok(resolved)
    }

    /// Reads an already-resolved vault file through a single `O_NOFOLLOW | O_NONBLOCK` file
    /// descriptor with a hard `.take(max_bytes + 1)` byte cap (eliminating `stat`->`read` TOCTOU
    /// races, symlink swaps, and FIFO/ unbounded-file hangs).
    pub fn read_resolved_bounded(
        &self,
        resolved: &Path,
        display_path: &str,
        max_bytes: u64,
    ) -> Result<Vec<u8>> {
        if fs::symlink_metadata(resolved)?.file_type().is_symlink() {
            return Err(Error::PathTraversal(format!(
                "{} is a symbolic link",
                resolved.display()
            )));
        }
        let mut opts = File::options();
        opts.read(true);
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // O_NOFOLLOW (0x0100) | O_NONBLOCK (0x0004) on Darwin
            opts.custom_flags(0x0100 | 0x0004);
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // O_NOFOLLOW (0o400000) | O_NONBLOCK (0o4000) on Linux
            opts.custom_flags(0o400000 | 0o4000);
        }
        let file = opts.open(resolved)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(Error::InvalidPath(format!("{display_path} is not a file")));
        }
        if meta.len() > max_bytes {
            return Err(Error::TooLarge(format!(
                "{display_path} is {} bytes (limit {max_bytes})",
                meta.len()
            )));
        }
        let cap = usize::try_from(meta.len().min(max_bytes)).unwrap_or(0);
        let mut buf = Vec::with_capacity(cap);
        (&file).take(max_bytes.saturating_add(1)).read_to_end(&mut buf)?;
        if buf.len() as u64 > max_bytes {
            return Err(Error::TooLarge(format!(
                "{display_path} exceeds {max_bytes} bytes"
            )));
        }
        Ok(buf)
    }

    /// Reads a vault file (size-capped for IPC).
    pub fn read_bytes(&self, path: &str) -> Result<(PathBuf, Vec<u8>)> {
        let resolved = self.resolve_existing(path)?;
        let bytes = self.read_resolved_bounded(&resolved, path, MAX_READ_BYTES)?;
        Ok((resolved, bytes))
    }

    /// Validates `relative_name` and returns the absolute destination inside the studio folder,
    /// creating intermediate directories. Supports canonical folders and dynamic `Apps/<slug>`.
    pub fn resolve_for_write(&self, studio_slug: &str, relative_name: &str) -> Result<PathBuf> {
        let folder = studio_folder_path(studio_slug)?;
        let relative = validate_relative_name(relative_name)?;
        let base = self.folder_dir(&folder);
        // Verify `&base` (e.g. `OSI-Vault/Apps/<slug>` or `OSI-Vault/Reviews`) is strictly inside
        // `self.root` with zero symlinks BEFORE and AFTER creating directories.
        self.ensure_within(&self.root, &base)?;
        fs::create_dir_all(&base)?;
        self.ensure_within(&self.root, &base)?;
        let target = base.join(&relative);
        self.ensure_within(&self.root, &target)?;
        self.ensure_within(&base, &target)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        self.ensure_within(&self.root, &target)?;
        self.ensure_within(&base, &target)?;
        if target.is_dir() {
            return Err(Error::InvalidPath(format!(
                "{relative_name} is a directory"
            )));
        }
        Ok(target)
    }

    /// Writes an OSI v2 study design artifact (`samples.csv` or `design.json`) at the Vault root
    /// without colliding with hidden internals.
    pub fn write_design_file(&self, file_name: &str, bytes: &[u8]) -> Result<PickedFile> {
        if file_name != "samples.csv" && file_name != "design.json" {
            return Err(Error::InvalidPath(format!(
                "design file must be samples.csv or design.json, got {file_name:?}"
            )));
        }
        let target = self.root.join(file_name);
        self.ensure_within(&self.root, &target)?;
        atomic_write(&target, bytes)?;
        Ok(picked_file(&target))
    }

    /// `vault_write_bytes`: atomic write (replacing an existing file of the same name).
    pub fn write_bytes(
        &self,
        studio_slug: &str,
        relative_name: &str,
        bytes: &[u8],
    ) -> Result<PickedFile> {
        let target = self.resolve_for_write(studio_slug, relative_name)?;
        atomic_write(&target, bytes)?;
        Ok(picked_file(&target))
    }

    /// `vault_list`: one studio folder, or every folder when `studio_slug` is `None`.
    /// Hidden entries are skipped; directories containing [`PACKAGE_MARKER`] or whose name has an
    /// extension (`*.zarr`) are reported as one item.
    pub fn list(&self, studio_slug: Option<&str>) -> Result<Vec<PickedFile>> {
        let folders: Vec<String> = match studio_slug {
            Some(slug) if !slug.trim().is_empty() => vec![studio_folder_path(slug)?],
            _ => STUDIO_FOLDERS
                .iter()
                .map(|(_, f)| (*f).to_string())
                .collect(),
        };
        let mut out = Vec::new();
        for folder in folders {
            let dir = self.folder_dir(&folder);
            if dir.is_dir() {
                walk(&dir, 0, &mut out)?;
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }
}

fn is_package_dir(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    !split_extension(&name).1.is_empty() || path.join(PACKAGE_MARKER).exists()
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<PickedFile>) -> Result<()> {
    if depth > MAX_LIST_DEPTH {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        if out.len() >= MAX_LIST_ENTRIES {
            return Ok(());
        }
        let entry = entry?;
        if is_hidden(&entry.file_name()) {
            continue;
        }
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if is_package_dir(&path) {
                out.push(picked_file(&path));
            } else {
                walk(&path, depth + 1, out)?;
            }
        } else if file_type.is_file() {
            out.push(picked_file(&path));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path().join(VAULT_DIR_NAME)).unwrap();
        (dir, v)
    }

    #[test]
    fn open_creates_all_eight_folders() {
        let (_d, v) = vault();
        for folder in [
            "Plasmids",
            "Cytometry",
            "Imaging",
            "CellCounts",
            "Chemistry",
            "Stats",
            "Figures",
            "Handoff",
        ] {
            assert!(v.root().join(folder).is_dir(), "{folder} missing");
        }
    }

    #[test]
    fn studio_folder_maps_slugs_and_folder_names() {
        assert_eq!(studio_folder("pstash").unwrap(), "Plasmids");
        assert_eq!(studio_folder("flowcyto").unwrap(), "Cytometry");
        assert_eq!(studio_folder("pixelogy").unwrap(), "Imaging");
        assert_eq!(studio_folder("cytocount").unwrap(), "CellCounts");
        assert_eq!(studio_folder("CellCounts").unwrap(), "CellCounts");
        assert_eq!(studio_folder("bondsmith").unwrap(), "Chemistry");
        assert_eq!(studio_folder("sigcurve").unwrap(), "Stats");
        assert_eq!(studio_folder("figsmith").unwrap(), "Figures");
        assert_eq!(studio_folder("Handoff").unwrap(), "Handoff");
        assert_eq!(studio_folder("PLASMIDS").unwrap(), "Plasmids");
        assert_eq!(studio_folder_path("apps/elisalab").unwrap(), "Apps/elisalab");
        assert!(matches!(
            studio_folder("unknown"),
            Err(Error::UnknownStudio(_))
        ));
        assert!(matches!(
            studio_folder("../Plasmids"),
            Err(Error::UnknownStudio(_))
        ));
    }

    #[test]
    fn cytocount_and_design_files_round_trip() {
        let (_d, v) = vault();
        let f = v
            .write_bytes("cytocount", "slide_01.heic", b"HEICDATA")
            .unwrap();
        assert!(Path::new(&f.path).starts_with(v.root().join("CellCounts")));
        let (_, bytes) = v.read_bytes(&f.path).unwrap();
        assert_eq!(bytes, b"HEICDATA");

        let design = v
            .write_design_file("samples.csv", b"sampleId,unitId,condition\ns1,m1,ctrl\n")
            .unwrap();
        assert_eq!(design.name, "samples.csv");
        assert!(v.write_design_file(".hidden.csv", b"x").is_err());
    }

    #[test]
    fn relative_name_validation_rejects_traversal_and_oddities() {
        for bad in [
            "",
            ".",
            "..",
            "../x",
            "a/../../b",
            "a/./b",
            "/etc/passwd",
            "a//b",
            "a/",
            "a\\..\\b",
            ".hidden",
            "dir/.tmp",
            "nul\0byte",
            "line\nbreak",
            " padded",
            "padded ",
        ] {
            assert!(validate_relative_name(bad).is_err(), "accepted {bad:?}");
        }
        let long = "a".repeat(256);
        assert!(validate_relative_name(&long).is_err());
        assert_eq!(
            validate_relative_name("pUC19.gb").unwrap(),
            PathBuf::from("pUC19.gb")
        );
        assert_eq!(
            validate_relative_name("constructs/2026/pUC19 v2.gb").unwrap(),
            PathBuf::from("constructs/2026/pUC19 v2.gb")
        );
    }

    #[test]
    fn write_then_read_round_trip_is_atomic_and_inside_folder() {
        let (_d, v) = vault();
        let f = v
            .write_bytes("pstash", "constructs/pUC19.gb", b"LOCUS pUC19")
            .unwrap();
        assert_eq!(f.name, "pUC19.gb");
        assert_eq!(f.extension, "gb");
        assert_eq!(f.size_bytes, 11);
        assert!(Path::new(&f.path).starts_with(v.root().join("Plasmids")));
        let (_, bytes) = v.read_bytes(&f.path).unwrap();
        assert_eq!(bytes, b"LOCUS pUC19");
        // relative read works too
        let (_, bytes) = v.read_bytes("Plasmids/constructs/pUC19.gb").unwrap();
        assert_eq!(bytes, b"LOCUS pUC19");
        // overwrite replaces content and leaves no temp files behind
        v.write_bytes("Plasmids", "constructs/pUC19.gb", b"LOCUS v2")
            .unwrap();
        let (_, bytes) = v.read_bytes(&f.path).unwrap();
        assert_eq!(bytes, b"LOCUS v2");
        let leftovers: Vec<_> = fs::read_dir(v.root().join("Plasmids/constructs"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn write_rejects_traversal_and_unknown_studios() {
        let (d, v) = vault();
        assert!(matches!(
            v.write_bytes("pstash", "../Figures/x.svg", b"x"),
            Err(Error::InvalidPath(_))
        ));
        assert!(matches!(
            v.write_bytes("pstash", "/tmp/evil", b"x"),
            Err(Error::InvalidPath(_))
        ));
        assert!(matches!(
            v.write_bytes("nope", "x.txt", b"x"),
            Err(Error::UnknownStudio(_))
        ));
        assert!(!d.path().join("evil").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_escape_the_vault() {
        let (d, v) = vault();
        let outside = d.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, v.root().join("Stats/link")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), v.root().join("Stats/file-link"))
            .unwrap();

        // write through a symlinked directory
        assert!(matches!(
            v.write_bytes("sigcurve", "link/pwn.csv", b"x"),
            Err(Error::PathTraversal(_))
        ));
        assert!(!outside.join("pwn.csv").exists());
        // write onto a symlinked file
        assert!(matches!(
            v.write_bytes("sigcurve", "file-link", b"x"),
            Err(Error::PathTraversal(_))
        ));
        assert_eq!(fs::read(outside.join("secret.txt")).unwrap(), b"secret");
        // read through symlinks
        assert!(matches!(
            v.read_bytes("Stats/link/secret.txt"),
            Err(Error::PathTraversal(_))
        ));
        assert!(matches!(
            v.read_bytes("Stats/file-link"),
            Err(Error::PathTraversal(_))
        ));
        // list does not follow them
        assert!(v.list(Some("sigcurve")).unwrap().is_empty());

        // Intra-vault symlink crossing studio folders (`Plasmids/cross.svs -> ../Imaging/patient.svs`) MUST also fail closed!
        v.write_bytes("pixelogy", "patient.svs", b"CLINICAL-SVS")
            .unwrap();
        std::os::unix::fs::symlink(
            v.root().join("Imaging/patient.svs"),
            v.root().join("Plasmids/cross.svs"),
        )
        .unwrap();
        assert!(matches!(
            v.read_bytes("Plasmids/cross.svs"),
            Err(Error::PathTraversal(_))
        ));
        assert!(matches!(
            v.read_bytes(v.root().join("Plasmids/cross.svs").to_str().unwrap()),
            Err(Error::PathTraversal(_))
        ));

        // `Apps` or `Reviews` symlinks planted under the Vault root MUST also be refused!
        std::os::unix::fs::symlink(&outside, v.root().join("Apps")).unwrap();
        assert!(matches!(
            v.write_bytes("apps/elisalab", "plate.csv", b"pwn"),
            Err(Error::PathTraversal(_))
        ));
        assert!(!outside.join("elisalab").exists());

        // `atomic_write` writes owner-only `0600` permissions on Unix and populates `PickedFile.sha256`
        use std::os::unix::fs::PermissionsExt;
        let written = v.write_bytes("pstash", "perm_check.dna", b"ACGT").unwrap();
        assert_eq!(written.sha256.as_deref().map(str::len), Some(64));
        let mode = fs::symlink_metadata(&written.path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "expected 0600 on vault atomic_write, got {mode:o}");
    }

    #[test]
    fn read_rejects_paths_outside_or_hidden() {
        let (d, v) = vault();
        fs::write(d.path().join("outside.txt"), b"x").unwrap();
        let outside = d.path().join("outside.txt");
        assert!(matches!(
            v.read_bytes(outside.to_str().unwrap()),
            Err(Error::PathTraversal(_))
        ));
        let sneaky = format!("{}/Plasmids/../../outside.txt", v.root().display());
        assert!(matches!(
            v.read_bytes(&sneaky),
            Err(Error::PathTraversal(_))
        ));
        assert!(matches!(
            v.read_bytes("../outside.txt"),
            Err(Error::InvalidPath(_))
        ));
        assert!(matches!(
            v.read_bytes("Plasmids/missing.gb"),
            Err(Error::NotFound(_))
        ));
        fs::create_dir_all(v.root().join(".osi")).unwrap();
        fs::write(v.root().join(".osi/settings.json"), b"{}").unwrap();
        let hidden = v.root().join(".osi/settings.json");
        assert!(matches!(
            v.read_bytes(hidden.to_str().unwrap()),
            Err(Error::PathTraversal(_))
        ));
        assert!(v.read_bytes("Plasmids").is_err());
    }

    #[test]
    fn list_skips_hidden_and_collapses_packages() {
        let (_d, v) = vault();
        v.write_bytes("pixelogy", "a.tif", b"1").unwrap();
        v.write_bytes("pixelogy", "nested/b.png", b"22").unwrap();
        fs::write(v.root().join("Imaging/.partial.tmp"), b"x").unwrap();
        let zarr = v.root().join("Imaging/stack.zarr/0/0");
        fs::create_dir_all(&zarr).unwrap();
        fs::write(zarr.join("chunk"), b"12345").unwrap();
        let bruker = v.root().join("Imaging/expt1");
        fs::create_dir_all(&bruker).unwrap();
        fs::write(bruker.join(PACKAGE_MARKER), b"").unwrap();
        fs::write(bruker.join("fid"), b"123").unwrap();
        v.write_bytes("figsmith", "fig.svg", b"<svg/>").unwrap();

        let names: Vec<_> = v
            .list(Some("pixelogy"))
            .unwrap()
            .into_iter()
            .map(|f| (f.name, f.size_bytes))
            .collect();
        assert_eq!(
            names,
            vec![
                ("a.tif".to_string(), 1),
                ("expt1".to_string(), 3),
                ("b.png".to_string(), 2),
                ("stack.zarr".to_string(), 5)
            ]
        );
        assert_eq!(v.list(None).unwrap().len(), 5);
        assert!(v.list(Some("nope")).is_err());
    }

    #[test]
    fn move_to_unique_never_overwrites() {
        let (_d, v) = vault();
        let dir = v.folder_dir("Figures");
        let scratch = v.scratch_dir("test").unwrap();
        let mut paths = Vec::new();
        for i in 0..3 {
            let src = scratch.join(format!("src{i}"));
            fs::write(&src, format!("{i}")).unwrap();
            paths.push(move_to_unique(&src, &dir, "plot.svg").unwrap());
        }
        let names: Vec<_> = paths
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["plot.svg", "plot (1).svg", "plot (2).svg"]);
        assert_eq!(fs::read_to_string(&paths[0]).unwrap(), "0");
        assert_eq!(fs::read_to_string(&paths[2]).unwrap(), "2");
        assert!(
            fs::read_dir(&scratch).unwrap().next().is_none(),
            "sources were moved"
        );

        // directories get the same no-clobber treatment
        for i in 0..2 {
            let src = scratch.join(format!("dir{i}"));
            fs::create_dir_all(&src).unwrap();
            fs::write(src.join("fid"), format!("{i}")).unwrap();
            let moved = move_to_unique(&src, &dir, "expt.zarr").unwrap();
            assert_eq!(
                fs::read_to_string(moved.join("fid")).unwrap(),
                format!("{i}")
            );
        }
        assert!(dir.join("expt.zarr").is_dir() && dir.join("expt (1).zarr").is_dir());
        // a failed move leaves no placeholder behind
        assert!(move_to_unique(&scratch.join("missing"), &dir, "x.svg").is_err());
        assert!(!dir.join("x.svg").exists());
    }

    #[test]
    fn sanitize_file_name_rewrites_unsafe_names() {
        assert_eq!(
            sanitize_file_name("../../etc/passwd", "x"),
            "_.._etc_passwd"
        );
        assert_eq!(sanitize_file_name("..", "fallback.bin"), "fallback.bin");
        assert_eq!(sanitize_file_name("  .hidden.svg ", "x"), "hidden.svg");
        assert_eq!(sanitize_file_name("a:b*c?.png", "x"), "a_b_c_.png");
        let long = format!("{}.fcs", "é".repeat(200));
        let out = sanitize_file_name(&long, "x");
        assert!(out.len() <= 180 && out.ends_with(".fcs"));
        assert!(validate_relative_name(&out).is_ok());
    }

    #[test]
    fn extension_routing_table() {
        assert_eq!(folder_for_extension("GB"), Some("Plasmids"));
        assert_eq!(folder_for_extension(".fcs"), Some("Cytometry"));
        assert_eq!(folder_for_extension("zarr"), Some("Imaging"));
        assert_eq!(folder_for_extension("scn"), Some("Imaging"));
        assert_eq!(folder_for_extension("ndpi"), Some("Imaging"));
        assert_eq!(folder_for_extension("mrxs"), Some("Imaging"));
        assert_eq!(folder_for_extension("sdf"), Some("Chemistry"));
        assert_eq!(folder_for_extension("csv"), Some("Stats"));
        assert_eq!(folder_for_extension("svg"), Some("Figures"));
        assert_eq!(folder_for_extension("weird"), None);
    }
}
