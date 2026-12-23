//! Cross-studio handoffs persisted as `OSI-Vault/Handoff/<uuid>/{envelope.json, handoff.json, <payload>}`.
//!
//! * Implements `osi-handoff-v2` (canonical JSON `envelope.json` with SHA-256 integrity,
//!   closed payload contracts, open studio slugs, `sourceUri`/`sourceRev`/`appVersion`/
//!   `attachedFiles[]`, and `application/vnd.osi.artifact-ref+json` Vault-reference mode)
//!   while maintaining 100% dual-read/write compatibility with v1 `handoff.json`.
//! * The manifest stores only vault-relative names: iOS moves the app container on updates,
//!   so absolute `filePath` values are rebuilt from the current vault root on every read.
//! * A handoff is assembled in a hidden sibling directory and published with one directory
//!   rename, so readers see either nothing or a complete handoff.

use std::{fs, path::Path};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    error::{Error, Result},
    models::{CreateHandoffInput, HandoffAttachedFile, HandoffPayload},
    vault::{atomic_write, sanitize_file_name, validate_relative_name, Vault, HANDOFF_FOLDER},
};

pub const MANIFEST_NAME: &str = "handoff.json";
pub const ENVELOPE_NAME: &str = "envelope.json";
pub const HANDOFF_PROTOCOL_V2: &str = "osi-handoff-v2";
pub const ARTIFACT_REF_MIME: &str = "application/vnd.osi.artifact-ref+json";
pub const MAX_HANDOFF_BYTES: usize = 512 * 1024 * 1024;
const MAX_LABEL_CHARS: usize = 512;

/// Closed OSI v2 payload contracts (SPEC §3.5).
pub const ALLOWED_PAYLOAD_CONTRACTS: &[&str] = &[
    "osi.panel.svg/1",
    "osi.panel.svg-raster/1",
    "osi.panel.png/1",
    "osi.table/1",
    "osi.plate/1",
    "osi.roi/1",
    "osi.design/1",
];

/// On-disk record (v1 & `osi-handoff-v2`). Never contains absolute paths.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRecord {
    pub schema_version: u32,
    pub handoff_id: String,
    pub from_studio: String,
    pub to_studio: String,
    pub mime_type: String,
    pub label: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub created_at_iso: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_iso: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_contract: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_rev: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_input_sha256s: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_files: Option<Vec<HandoffAttachedFile>>,
}

/// Computes lowercase 64-char hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn validate_sha256_hex(value: &str, field: &str) -> Result<()> {
    let ok = value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!(
            "{field} must be a 64-char lowercase hex SHA-256, got {value:?}"
        )))
    }
}

pub fn validate_payload_contract(contract: &str) -> Result<()> {
    if ALLOWED_PAYLOAD_CONTRACTS.contains(&contract) {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!(
            "unsupported payloadContract {contract:?}"
        )))
    }
}

/// Serializes any JSON value canonically: object keys sorted bytewise at every depth, no
/// whitespace. Independent of whether `serde_json`'s `preserve_order` feature is enabled
/// somewhere else in the dependency graph.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("string serialization"));
                out.push(':');
                write_canonical(&map[key.as_str()], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        scalar => out.push_str(&serde_json::to_string(scalar).expect("scalar serialization")),
    }
}

/// Studio identifiers in handoffs: `[a-z0-9][a-z0-9-]{0,63}` (`hub` is allowed as a source).
pub fn validate_studio_id(id: &str, field: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !id.starts_with('-');
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!(
            "{field} must be a lowercase studio slug, got {id:?}"
        )))
    }
}

/// RFC 6838 `type/subtype`, optionally followed by `; key=value` parameters
/// (e.g. `text/csv;charset=utf-8`, which JS `Blob`s commonly carry).
pub fn validate_mime_type(mime: &str) -> Result<()> {
    let token = |s: &str| {
        !s.is_empty()
            && s.len() <= 127
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "!#$&-^_.+".contains(c))
    };
    let invalid = || {
        Err(Error::InvalidArgument(format!(
            "invalid MIME type {mime:?}"
        )))
    };
    if mime.len() > 255 || mime.chars().any(|c| c.is_control()) {
        return invalid();
    }
    let mut parts = mime.split(';');
    match parts
        .next()
        .map(str::trim)
        .and_then(|base| base.split_once('/'))
    {
        Some((t, s)) if token(t) && token(s) => {}
        _ => return invalid(),
    }
    for param in parts {
        match param.trim().split_once('=') {
            Some((k, v))
                if token(k.trim())
                    && !v.trim().is_empty()
                    && v.chars().all(|c| c.is_ascii_graphic() || c == ' ') => {}
            _ => return invalid(),
        }
    }
    Ok(())
}

pub fn parse_handoff_id(id: &str) -> Result<uuid::Uuid> {
    uuid::Uuid::parse_str(id)
        .ok()
        .filter(|u| u.hyphenated().to_string() == id.to_ascii_lowercase())
        .ok_or_else(|| Error::InvalidArgument(format!("handoff id must be a UUID, got {id:?}")))
}

pub fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .unwrap_or_else(|_| time::OffsetDateTime::now_utc())
        .format(&time::format_description::well_known::Rfc3339)
        .expect("RFC 3339 formatting of the current time")
}

fn to_payload(vault: &Vault, record: HandoffRecord) -> HandoffPayload {
    let file_path = vault
        .folder_dir(HANDOFF_FOLDER)
        .join(&record.handoff_id)
        .join(&record.file_name)
        .to_string_lossy()
        .into_owned();
    HandoffPayload {
        handoff_id: record.handoff_id,
        from_studio: record.from_studio,
        to_studio: record.to_studio,
        mime_type: record.mime_type,
        label: record.label,
        file_name: record.file_name,
        file_path,
        created_at_iso: record.created_at_iso,
        metadata: record.metadata,
        size_bytes: record.size_bytes,
        consumed_at_iso: record.consumed_at_iso,
        protocol: record.protocol,
        payload_contract: record.payload_contract,
        sha256: record.sha256,
        clean_sha256: record.clean_sha256,
        source_uri: record.source_uri,
        source_rev: record.source_rev,
        app_version: record.app_version,
        recipe_sha256: record.recipe_sha256,
        raw_input_sha256s: record.raw_input_sha256s,
        attached_files: record.attached_files,
    }
}

fn write_manifest(dir: &Path, record: &HandoffRecord) -> Result<()> {
    let json = canonical_json(&serde_json::to_value(record)?);
    atomic_write(&dir.join(ENVELOPE_NAME), json.as_bytes())?;
    atomic_write(&dir.join(MANIFEST_NAME), json.as_bytes())
}

fn read_record(vault: &Vault, id: &uuid::Uuid) -> Result<HandoffRecord> {
    let id = id.hyphenated().to_string();
    let dir = vault.folder_dir(HANDOFF_FOLDER).join(&id);
    // OSI v2 dual-read: prefer `envelope.json`, fall back to legacy `handoff.json`.
    let raw = match fs::read(dir.join(ENVELOPE_NAME)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::read(dir.join(MANIFEST_NAME)).map_err(|e2| {
                if e2.kind() == std::io::ErrorKind::NotFound {
                    Error::NotFound(format!("handoff {id}"))
                } else {
                    Error::Io(e2)
                }
            })?
        }
        Err(e) => return Err(Error::Io(e)),
    };
    let record: HandoffRecord = serde_json::from_slice(&raw)?;
    if record.handoff_id != id {
        return Err(Error::InvalidArgument(format!(
            "manifest id mismatch in {id}"
        )));
    }
    // A manifest is data too: never trust its file name to stay inside the handoff dir.
    validate_relative_name(&record.file_name)?;
    if record.file_name.contains('/')
        || record.file_name == MANIFEST_NAME
        || record.file_name == ENVELOPE_NAME
    {
        return Err(Error::InvalidPath(record.file_name));
    }
    Ok(record)
}

fn validate_attached_files(files: &[HandoffAttachedFile]) -> Result<()> {
    for f in files {
        validate_relative_name(&f.path)?;
        validate_mime_type(&f.mime_type)?;
        validate_sha256_hex(&f.sha256, "attachedFiles[].sha256")?;
        if f.name.is_empty() || f.name.chars().any(|c| c.is_control()) {
            return Err(Error::InvalidArgument("invalid attached file name".into()));
        }
    }
    Ok(())
}

/// `create_handoff` (emits `osi-handoff-v2` `envelope.json` + v1 `handoff.json` compat).
pub fn create(vault: &Vault, input: CreateHandoffInput) -> Result<HandoffPayload> {
    validate_studio_id(&input.from_studio, "fromStudio")?;
    validate_studio_id(&input.to_studio, "toStudio")?;
    validate_mime_type(&input.mime_type)?;
    if input.label.chars().count() > MAX_LABEL_CHARS {
        return Err(Error::InvalidArgument(format!(
            "label exceeds {MAX_LABEL_CHARS} characters"
        )));
    }
    if let Some(meta) = &input.metadata {
        if !(meta.is_object() || meta.is_null()) {
            return Err(Error::InvalidArgument(
                "metadata must be a JSON object".into(),
            ));
        }
    }
    if let Some(contract) = input.payload_contract.as_deref() {
        validate_payload_contract(contract)?;
    }
    if let Some(clean) = input.clean_sha256.as_deref() {
        validate_sha256_hex(clean, "cleanSha256")?;
    }
    if let Some(recipe) = input.recipe_sha256.as_deref() {
        validate_sha256_hex(recipe, "recipeSha256")?;
    }
    if let Some(inputs) = input.raw_input_sha256s.as_deref() {
        for h in inputs {
            validate_sha256_hex(h, "rawInputSha256s[]")?;
        }
    }
    if let Some(attached) = input.attached_files.as_deref() {
        validate_attached_files(attached)?;
    }
    if input.bytes_base64.len() > MAX_HANDOFF_BYTES / 3 * 4 + 4 {
        return Err(Error::TooLarge(format!(
            "handoff payload exceeds {MAX_HANDOFF_BYTES} bytes"
        )));
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(input.bytes_base64.as_bytes())?;

    // Artifact-reference mode (`application/vnd.osi.artifact-ref+json`) lets multi-GB datasets
    // pass by validated Vault-relative JSON reference without hitting base64 IPC limits.
    if input
        .mime_type
        .split(';')
        .next()
        .map(str::trim)
        .is_some_and(|m| m.eq_ignore_ascii_case(ARTIFACT_REF_MIME))
    {
        let parsed: Value = serde_json::from_slice(&bytes).map_err(|e| {
            Error::InvalidArgument(format!("invalid artifact-ref JSON payload: {e}"))
        })?;
        let obj = parsed.as_object().ok_or_else(|| {
            Error::InvalidArgument("artifact-ref payload must be a JSON object".into())
        })?;
        if let Some(rel) = obj.get("vaultPath").and_then(Value::as_str) {
            validate_relative_name(rel)?;
        }
    }

    let mut file_name = sanitize_file_name(&input.file_name, "payload.bin");
    if file_name.eq_ignore_ascii_case(MANIFEST_NAME)
        || file_name.eq_ignore_ascii_case(ENVELOPE_NAME)
    {
        file_name = format!("payload-{file_name}");
    }

    let payload_sha256 = sha256_hex(&bytes);
    let id = uuid::Uuid::new_v4().hyphenated().to_string();
    let record = HandoffRecord {
        schema_version: 2,
        handoff_id: id.clone(),
        from_studio: input.from_studio,
        to_studio: input.to_studio,
        mime_type: input.mime_type,
        label: input.label,
        file_name: file_name.clone(),
        size_bytes: bytes.len() as u64,
        created_at_iso: now_iso(),
        metadata: input.metadata.filter(|m| !m.is_null()),
        consumed_at_iso: None,
        protocol: Some(HANDOFF_PROTOCOL_V2.to_string()),
        payload_contract: input.payload_contract,
        sha256: Some(payload_sha256),
        clean_sha256: input.clean_sha256,
        source_uri: input.source_uri,
        source_rev: input.source_rev,
        app_version: input.app_version,
        recipe_sha256: input.recipe_sha256,
        raw_input_sha256s: input.raw_input_sha256s,
        attached_files: input.attached_files,
    };

    let handoff_root = vault.folder_dir(HANDOFF_FOLDER);
    fs::create_dir_all(&handoff_root)?;
    let staging = handoff_root.join(format!(".{id}.partial"));
    let result = (|| -> Result<()> {
        fs::create_dir(&staging)?;
        atomic_write(&staging.join(&file_name), &bytes)?;
        write_manifest(&staging, &record)?;
        fs::rename(&staging, handoff_root.join(&id))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result?;
    Ok(to_payload(vault, record))
}

/// `consume_handoff`: verifies payload size & SHA-256 (when recorded), returns the payload
/// bytes, and stamps `consumedAtIso` the first time.
pub fn consume(vault: &Vault, handoff_id: &str) -> Result<(HandoffPayload, Vec<u8>)> {
    let id = parse_handoff_id(handoff_id)?;
    let mut record = read_record(vault, &id)?;
    let dir = vault.folder_dir(HANDOFF_FOLDER).join(&record.handoff_id);
    let payload_path = dir.join(&record.file_name);
    vault.ensure_within(&vault.folder_dir(HANDOFF_FOLDER), &payload_path)?;
    let bytes = fs::read(&payload_path)?;
    if bytes.len() as u64 != record.size_bytes {
        return Err(Error::InvalidArgument(format!(
            "handoff {handoff_id} payload is {} bytes, manifest says {}",
            bytes.len(),
            record.size_bytes
        )));
    }
    if let Some(expected_sha) = record.sha256.as_deref() {
        let actual_sha = sha256_hex(&bytes);
        if actual_sha != expected_sha {
            return Err(Error::InvalidArgument(format!(
                "handoff {handoff_id} sha256 mismatch: expected {expected_sha}, got {actual_sha}"
            )));
        }
    }
    if record.consumed_at_iso.is_none() {
        record.consumed_at_iso = Some(now_iso());
        write_manifest(&dir, &record)?;
    }
    Ok((to_payload(vault, record), bytes))
}

/// `list_handoffs`: newest first, optionally only those addressed to `to_studio`.
/// Directories that are not complete, valid handoffs are skipped.
pub fn list(vault: &Vault, to_studio: Option<&str>) -> Result<Vec<HandoffPayload>> {
    let root = vault.folder_dir(HANDOFF_FOLDER);
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(out);
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(id) = parse_handoff_id(&name) else {
            continue;
        };
        let Ok(record) = read_record(vault, &id) else {
            continue;
        };
        if to_studio.is_some_and(|t| !t.is_empty() && t != record.to_studio) {
            continue;
        }
        out.push(to_payload(vault, record));
    }
    out.sort_by(|a, b| {
        b.created_at_iso
            .cmp(&a.created_at_iso)
            .then_with(|| a.handoff_id.cmp(&b.handoff_id))
    });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path().join("OSI-Vault")).unwrap();
        (dir, v)
    }

    fn input(to: &str, file_name: &str, bytes: &[u8]) -> CreateHandoffInput {
        CreateHandoffInput {
            from_studio: "pstash".into(),
            to_studio: to.into(),
            mime_type: "image/svg+xml".into(),
            label: "pUC19 map".into(),
            file_name: file_name.into(),
            bytes_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            metadata: Some(json!({"zeta": 1, "alpha": {"y": [2, {"b": 1, "a": 0}], "x": "é"}})),
            payload_contract: None,
            clean_sha256: None,
            source_uri: None,
            source_rev: None,
            app_version: None,
            recipe_sha256: None,
            raw_input_sha256s: None,
            attached_files: None,
        }
    }

    #[test]
    fn round_trip_create_list_consume() {
        let (_d, v) = vault();
        let created = create(&v, input("figsmith", "pUC19.svg", b"<svg/>")).unwrap();
        assert!(parse_handoff_id(&created.handoff_id).is_ok());
        assert_eq!(created.file_name, "pUC19.svg");
        assert_eq!(created.size_bytes, 6);
        assert_eq!(created.protocol.as_deref(), Some(HANDOFF_PROTOCOL_V2));
        assert_eq!(created.sha256.as_deref(), Some(sha256_hex(b"<svg/>").as_str()));
        let expected_path = v
            .root()
            .join("Handoff")
            .join(&created.handoff_id)
            .join("pUC19.svg");
        assert_eq!(Path::new(&created.file_path), expected_path);
        assert_eq!(fs::read(&expected_path).unwrap(), b"<svg/>");
        assert!(v
            .root()
            .join("Handoff")
            .join(&created.handoff_id)
            .join(ENVELOPE_NAME)
            .is_file());

        let listed = list(&v, Some("figsmith")).unwrap();
        assert_eq!(listed, vec![created.clone()]);
        assert!(list(&v, Some("sigcurve")).unwrap().is_empty());

        let (payload, bytes) = consume(&v, &created.handoff_id).unwrap();
        assert_eq!(bytes, b"<svg/>");
        assert_eq!(payload.metadata, created.metadata);
        let consumed_at = payload
            .consumed_at_iso
            .clone()
            .expect("stamped on first consume");
        // second consume keeps the first timestamp
        let (again, _) = consume(&v, &created.handoff_id).unwrap();
        assert_eq!(again.consumed_at_iso.as_deref(), Some(consumed_at.as_str()));
        // no staging leftovers
        let hidden: Vec<_> = fs::read_dir(v.root().join("Handoff"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        assert!(hidden.is_empty());
    }

    #[test]
    fn handoff_v2_provenance_and_artifact_ref_mode() {
        let (_d, v) = vault();
        let ref_json = serde_json::to_vec(&json!({
            "schema": "osi.artifact-ref/1",
            "vaultPath": "Imaging/stack_01.ome.tif",
            "sizeBytes": 1_200_000_000u64
        }))
        .unwrap();
        let mut inp = input("figsmith", "panel-ref.json", &ref_json);
        inp.from_studio = "cytocount".into();
        inp.mime_type = ARTIFACT_REF_MIME.into();
        inp.payload_contract = Some("osi.panel.png/1".into());
        inp.source_uri = Some("vault://CellCounts/slide01.heic".into());
        inp.source_rev = Some("rev_001".into());
        inp.app_version = Some("2.6.0".into());
        inp.recipe_sha256 = Some("a".repeat(64));
        inp.raw_input_sha256s = Some(vec!["b".repeat(64)]);
        inp.attached_files = Some(vec![HandoffAttachedFile {
            path: "CellCounts/slide01.heic".into(),
            name: "slide01.heic".into(),
            mime_type: "image/heic".into(),
            sha256: "c".repeat(64),
            size_bytes: 1234,
        }]);

        let created = create(&v, inp).unwrap();
        assert_eq!(created.payload_contract.as_deref(), Some("osi.panel.png/1"));
        assert_eq!(created.app_version.as_deref(), Some("2.6.0"));
        assert_eq!(created.attached_files.as_ref().unwrap().len(), 1);

        // Reject invalid payload contracts and tampered payload bytes.
        let mut bad_contract = input("figsmith", "a.svg", b"<svg/>");
        bad_contract.payload_contract = Some("osi.evil/99".into());
        assert!(create(&v, bad_contract).is_err());

        let payload_path = v
            .root()
            .join("Handoff")
            .join(&created.handoff_id)
            .join(&created.file_name);
        let mut corrupted = ref_json.clone();
        corrupted[0] = b' ';
        fs::write(&payload_path, &corrupted).unwrap();
        assert!(consume(&v, &created.handoff_id).is_err());
    }

    #[test]
    fn manifest_is_canonical_json_without_absolute_paths() {
        let (_d, v) = vault();
        let created = create(&v, input("figsmith", "pUC19.svg", b"<svg/>")).unwrap();
        let raw = fs::read_to_string(
            v.root()
                .join("Handoff")
                .join(&created.handoff_id)
                .join(ENVELOPE_NAME),
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            canonical_json(&parsed),
            raw,
            "re-canonicalization must be a no-op"
        );
        assert!(!raw.contains(&v.root().to_string_lossy().into_owned()));
        assert!(!raw.contains("filePath"));
        // keys sorted at top level and nested
        assert!(raw.starts_with("{\"createdAtIso\":"));
        assert!(raw.contains(
            "\"metadata\":{\"alpha\":{\"x\":\"é\",\"y\":[2,{\"a\":0,\"b\":1}]},\"zeta\":1}"
        ));
        assert!(raw.contains("\"protocol\":\"osi-handoff-v2\""));
        assert!(raw.contains("\"schemaVersion\":2"));
    }

    #[test]
    fn reads_legacy_v1_handoff_json_without_envelope() {
        let (_d, v) = vault();
        let id = uuid::Uuid::new_v4().hyphenated().to_string();
        let dir = v.root().join("Handoff").join(&id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("legacy.csv"), b"a,b\n1,2\n").unwrap();
        let v1_json = json!({
            "schemaVersion": 1,
            "handoffId": id,
            "fromStudio": "flowcyto",
            "toStudio": "sigcurve",
            "mimeType": "text/csv",
            "label": "legacy",
            "fileName": "legacy.csv",
            "sizeBytes": 8,
            "createdAtIso": "2026-01-01T00:00:00Z"
        });
        fs::write(dir.join(MANIFEST_NAME), serde_json::to_vec(&v1_json).unwrap()).unwrap();
        let (payload, bytes) = consume(&v, &id).unwrap();
        assert_eq!(bytes, b"a,b\n1,2\n");
        assert_eq!(payload.from_studio, "flowcyto");
    }

    #[test]
    fn mime_types_with_parameters() {
        for ok in [
            "text/csv",
            "text/csv;charset=utf-8",
            "text/csv; charset=utf-8",
            "image/svg+xml",
            "application/vnd.pstash.construct+json",
            ARTIFACT_REF_MIME,
        ] {
            assert!(validate_mime_type(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "csv",
            "text/",
            "/csv",
            "text/csv;",
            "text/csv;charset",
            "text/csv;charset=",
            "text/c sv",
            "text/csv;charset=utf-8\n",
        ] {
            assert!(validate_mime_type(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn canonical_json_sorts_and_compacts() {
        let v = json!({"b": [3, {"d": null, "c": true}], "a": "x\"y", "aa": 1.5});
        assert_eq!(
            canonical_json(&v),
            r#"{"a":"x\"y","aa":1.5,"b":[3,{"c":true,"d":null}]}"#
        );
    }

    #[test]
    fn handoffs_survive_vault_relocation() {
        // iOS moves the app container between updates; absolute paths must be rebuilt.
        let (d, v) = vault();
        let created = create(&v, input("figsmith", "a.svg", b"abc")).unwrap();
        let moved_root = d.path().join("NewContainer/OSI-Vault");
        fs::create_dir_all(moved_root.parent().unwrap()).unwrap();
        fs::rename(v.root(), &moved_root).unwrap();
        let moved = Vault::open(&moved_root).unwrap();
        let (payload, bytes) = consume(&moved, &created.handoff_id).unwrap();
        assert_eq!(bytes, b"abc");
        assert!(Path::new(&payload.file_path).starts_with(moved.root()));
    }

    #[test]
    fn rejects_bad_ids_and_inputs() {
        let (_d, v) = vault();
        for bad in [
            "../../etc",
            "",
            "not-a-uuid",
            "../Plasmids",
            "00000000-0000-0000-0000-00000000000g",
        ] {
            assert!(
                matches!(consume(&v, bad), Err(Error::InvalidArgument(_))),
                "{bad}"
            );
        }
        let unknown = uuid::Uuid::new_v4().to_string();
        assert!(matches!(consume(&v, &unknown), Err(Error::NotFound(_))));

        let mut bad = input("figsmith", "a.svg", b"x");
        bad.to_studio = "../figsmith".into();
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"x");
        bad.mime_type = "svg".into();
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"x");
        bad.metadata = Some(json!([1, 2]));
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"x");
        bad.bytes_base64 = "***".into();
        assert!(matches!(create(&v, bad), Err(Error::Base64(_))));
        assert!(list(&v, None).unwrap().is_empty());
    }

    #[test]
    fn hostile_file_names_stay_inside_the_handoff() {
        let (d, v) = vault();
        let created = create(&v, input("figsmith", "../../../escape.svg", b"x")).unwrap();
        assert!(!created.file_name.contains('/'));
        assert!(Path::new(&created.file_path)
            .starts_with(v.root().join("Handoff").join(&created.handoff_id)));
        assert!(!d.path().join("escape.svg").exists());

        let clash = create(&v, input("figsmith", "handoff.json", b"{}")).unwrap();
        assert_eq!(clash.file_name, "payload-handoff.json");
        assert_eq!(consume(&v, &clash.handoff_id).unwrap().1, b"{}");

        let clash2 = create(&v, input("figsmith", "envelope.json", b"{}")).unwrap();
        assert_eq!(clash2.file_name, "payload-envelope.json");
        assert_eq!(consume(&v, &clash2.handoff_id).unwrap().1, b"{}");
    }

    #[test]
    fn list_orders_newest_first_and_skips_junk() {
        let (_d, v) = vault();
        let a = create(&v, input("figsmith", "a.svg", b"a")).unwrap();
        let b = create(&v, input("sigcurve", "b.csv", b"b")).unwrap();
        // force distinct timestamps without sleeping
        for (p, ts) in [(&a, "2026-01-01T00:00:00Z"), (&b, "2026-02-01T00:00:00Z")] {
            let dir = v.root().join("Handoff").join(&p.handoff_id);
            let mut rec: HandoffRecord =
                serde_json::from_slice(&fs::read(dir.join(ENVELOPE_NAME)).unwrap()).unwrap();
            rec.created_at_iso = ts.into();
            write_manifest(&dir, &rec).unwrap();
        }
        fs::create_dir_all(v.root().join("Handoff/Imports")).unwrap();
        fs::create_dir_all(v.root().join(format!("Handoff/{}", uuid::Uuid::new_v4()))).unwrap();
        let ids: Vec<_> = list(&v, None)
            .unwrap()
            .into_iter()
            .map(|p| p.handoff_id)
            .collect();
        assert_eq!(ids, vec![b.handoff_id.clone(), a.handoff_id.clone()]);
        assert_eq!(list(&v, Some("")).unwrap().len(), 2);
    }

    #[test]
    fn tampered_manifest_file_name_is_rejected() {
        let (_d, v) = vault();
        let created = create(&v, input("figsmith", "a.svg", b"a")).unwrap();
        let dir = v.root().join("Handoff").join(&created.handoff_id);
        let mut rec: HandoffRecord =
            serde_json::from_slice(&fs::read(dir.join(ENVELOPE_NAME)).unwrap()).unwrap();
        rec.file_name = "../../Plasmids/x.gb".into();
        write_manifest(&dir, &rec).unwrap();
        assert!(consume(&v, &created.handoff_id).is_err());
        assert!(list(&v, None).unwrap().is_empty());
    }
}
