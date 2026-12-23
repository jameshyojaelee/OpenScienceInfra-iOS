//! Cross-studio handoffs persisted as:
//! * **OSI v2 (`osi-handoff-v2`, SPEC §3.5):**
//!   `OSI-Vault/Handoff/<uuid>/{envelope.json, payload/<fileName>, receipts/<consumer>.json}`
//!   where `envelope.json` strictly conforms to `OpenScienceInfra/schemas/handoff.v2.schema.json`
//!   (`schemaVersion: "osi-handoff-v2"`, `fromApp`, `toApp`, `payloadContract`, `artifactId` UUIDv7,
//!   `rawSha256`, `cleanSha256`, `provenance`, `additionalProperties: false`, canonical RFC 8785 JSON).
//! * **Legacy v1 dual-read compatibility:**
//!   `OSI-Vault/Handoff/<uuid>/{handoff.json, <fileName>}` (`schemaVersion: 1`, `fromStudio`,
//!   `toStudio`) continues to be readable by `list()` and `consume()` when `envelope.json` is absent.
//! * Optional iOS/PWA bridge extras (`metadata`, `sourceUri`, `sourceRev`, `appVersion`,
//!   `attachedFiles`) are stored in a sibling `bridge-meta.json` so `envelope.json` remains
//!   strictly compliant with `osi-core::handoff::HandoffEnvelope` (`#[serde(deny_unknown_fields)]`).

use std::{fs, path::Path};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    error::{Error, Result},
    models::{CreateHandoffInput, HandoffAttachedFile, HandoffPayload},
    svg_firewall,
    vault::{atomic_write, sanitize_file_name, validate_relative_name, Vault, HANDOFF_FOLDER},
};

pub const MANIFEST_NAME: &str = "handoff.json";
pub const ENVELOPE_NAME: &str = "envelope.json";
pub const BRIDGE_META_NAME: &str = "bridge-meta.json";
pub const PAYLOAD_DIR: &str = "payload";
pub const RECEIPTS_DIR: &str = "receipts";
pub const HANDOFF_SCHEMA_V2: &str = "osi-handoff-v2";
pub const ARTIFACT_REF_MIME: &str = "application/vnd.osi.artifact-ref+json";
pub const MAX_HANDOFF_BYTES: usize = 512 * 1024 * 1024;
const MAX_LABEL_CHARS: usize = 512;

/// Closed OSI v2 payload contracts (`handoff.v2.schema.json`).
pub const ALLOWED_PAYLOAD_CONTRACTS: &[&str] = &[
    "osi.panel.svg/1",
    "osi.panel.svg-raster/1",
    "osi.panel.png/1",
    "osi.table/1",
    "osi.plate/1",
    "osi.roi/1",
    "osi.design/1",
];

/// Strict `osi-handoff-v2` on-disk envelope (`envelope.json`), matching
/// `OpenScienceInfra/schemas/handoff.v2.schema.json` and `osi_core::handoff::HandoffEnvelope`
/// (`deny_unknown_fields`, zero absolute paths).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffEnvelopeV2 {
    pub schema_version: String,
    pub handoff_id: String,
    pub from_app: String,
    pub to_app: String,
    pub payload_contract: String,
    pub mime_type: String,
    pub label: String,
    pub artifact_id: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub raw_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calibration: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_contract: Option<Value>,
    pub provenance: HandoffProvenance,
    pub created_at_iso: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumed_at_iso: Option<String>,
}

/// Closed `provenance` block matching `handoff.v2.schema.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffProvenance {
    pub source_sha256: String,
    pub raw_input_sha256s: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repro_script_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub design_ref: Option<String>,
}

/// Optional iOS/PWA bridge sidecar (`bridge-meta.json`) holding UI/studio metadata outside
/// the closed `handoff.v2.schema.json` envelope.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSidecar {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_rev: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_files: Option<Vec<HandoffAttachedFile>>,
}

impl BridgeSidecar {
    fn is_empty(&self) -> bool {
        self.metadata.is_none()
            && self.source_uri.is_none()
            && self.source_rev.is_none()
            && self.app_version.is_none()
            && self.attached_files.is_none()
    }
}

/// Legacy v1 on-disk record (`handoff.json`) kept for dual-read compatibility.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRecordV1 {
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
}

enum LoadedHandoff {
    V2(HandoffEnvelopeV2, BridgeSidecar),
    V1(HandoffRecordV1),
}

/// Generates a lowercase RFC 9562 UUIDv7 (`xxxxxxxx-xxxx-7xxx-[89ab]xxx-xxxxxxxxxxxx`).
pub fn uuid_v7() -> String {
    let now = time::OffsetDateTime::now_utc();
    let millis = (now.unix_timestamp_nanos() / 1_000_000).max(0) as u64;
    let mut bytes = *uuid::Uuid::new_v4().as_bytes();
    bytes[0] = ((millis >> 40) & 0xff) as u8;
    bytes[1] = ((millis >> 32) & 0xff) as u8;
    bytes[2] = ((millis >> 24) & 0xff) as u8;
    bytes[3] = ((millis >> 16) & 0xff) as u8;
    bytes[4] = ((millis >> 8) & 0xff) as u8;
    bytes[5] = (millis & 0xff) as u8;
    bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122/9562 variant
    uuid::Uuid::from_bytes(bytes).hyphenated().to_string()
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

fn infer_payload_contract(mime_type: &str, file_name: &str) -> &'static str {
    let base_mime = mime_type.split(';').next().unwrap_or("").trim();
    if base_mime.eq_ignore_ascii_case("image/svg+xml")
        || file_name.to_ascii_lowercase().ends_with(".svg")
    {
        "osi.panel.svg/1"
    } else if base_mime.eq_ignore_ascii_case("image/png") {
        "osi.panel.png/1"
    } else {
        "osi.table/1"
    }
}

/// Serializes any JSON value canonically per RFC 8785 (JCS): keys sorted per UTF-16 code unit,
/// no insignificant whitespace, and ECMAScript/JCS number serialization (`1.0` -> `1`, `7.0` -> `7`),
/// matching `OpenScienceInfra/crates/osi-core/src/canonical.rs` byte-for-byte.
pub fn canonical_json(value: &Value) -> String {
    serde_json_canonicalizer::to_string(value)
        .expect("RFC 8785 canonical serialization of valid serde_json::Value")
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

fn payload_from_v2(
    vault: &Vault,
    env: HandoffEnvelopeV2,
    sidecar: BridgeSidecar,
) -> HandoffPayload {
    let file_path = vault
        .folder_dir(HANDOFF_FOLDER)
        .join(&env.handoff_id)
        .join(PAYLOAD_DIR)
        .join(&env.file_name)
        .to_string_lossy()
        .into_owned();
    let provenance_val = serde_json::to_value(&env.provenance).ok();
    let recipe_sha256 = env.provenance.repro_script_sha256.clone();
    let raw_input_sha256s = if env.provenance.raw_input_sha256s.is_empty() {
        None
    } else {
        Some(env.provenance.raw_input_sha256s.clone())
    };
    HandoffPayload {
        schema_version: Some(env.schema_version.clone()),
        handoff_id: env.handoff_id,
        from_studio: env.from_app.clone(),
        to_studio: env.to_app.clone(),
        from_app: Some(env.from_app),
        to_app: Some(env.to_app),
        mime_type: env.mime_type,
        label: env.label,
        artifact_id: Some(env.artifact_id),
        file_name: env.file_name,
        file_path,
        created_at_iso: env.created_at_iso,
        metadata: sidecar.metadata,
        size_bytes: env.size_bytes,
        consumed_at_iso: env.consumed_at_iso,
        protocol: Some(HANDOFF_SCHEMA_V2.to_string()),
        payload_contract: Some(env.payload_contract),
        raw_sha256: Some(env.raw_sha256.clone()),
        sha256: Some(env.raw_sha256),
        clean_sha256: env.clean_sha256,
        calibration: env.calibration,
        style_contract: env.style_contract,
        provenance: provenance_val,
        source_uri: sidecar.source_uri,
        source_rev: sidecar.source_rev,
        app_version: sidecar.app_version,
        recipe_sha256,
        raw_input_sha256s,
        attached_files: sidecar.attached_files,
    }
}

fn payload_from_v1(vault: &Vault, rec: HandoffRecordV1) -> HandoffPayload {
    let file_path = vault
        .folder_dir(HANDOFF_FOLDER)
        .join(&rec.handoff_id)
        .join(&rec.file_name)
        .to_string_lossy()
        .into_owned();
    HandoffPayload {
        schema_version: None,
        handoff_id: rec.handoff_id,
        from_studio: rec.from_studio.clone(),
        to_studio: rec.to_studio.clone(),
        from_app: Some(rec.from_studio),
        to_app: Some(rec.to_studio),
        mime_type: rec.mime_type,
        label: rec.label,
        artifact_id: None,
        file_name: rec.file_name,
        file_path,
        created_at_iso: rec.created_at_iso,
        metadata: rec.metadata,
        size_bytes: rec.size_bytes,
        consumed_at_iso: rec.consumed_at_iso,
        protocol: None,
        payload_contract: None,
        raw_sha256: None,
        sha256: None,
        clean_sha256: None,
        calibration: None,
        style_contract: None,
        provenance: None,
        source_uri: None,
        source_rev: None,
        app_version: None,
        recipe_sha256: None,
        raw_input_sha256s: None,
        attached_files: None,
    }
}

fn write_envelope_v2(dir: &Path, env: &HandoffEnvelopeV2) -> Result<()> {
    let json = canonical_json(&serde_json::to_value(env)?);
    atomic_write(&dir.join(ENVELOPE_NAME), json.as_bytes())
}

fn write_manifest_v1(dir: &Path, rec: &HandoffRecordV1) -> Result<()> {
    let json = canonical_json(&serde_json::to_value(rec)?);
    atomic_write(&dir.join(MANIFEST_NAME), json.as_bytes())
}

fn write_sidecar(dir: &Path, sidecar: &BridgeSidecar) -> Result<()> {
    if sidecar.is_empty() {
        return Ok(());
    }
    let json = canonical_json(&serde_json::to_value(sidecar)?);
    atomic_write(&dir.join(BRIDGE_META_NAME), json.as_bytes())
}

fn validate_safe_file_name(file_name: &str) -> Result<()> {
    validate_relative_name(file_name)?;
    if file_name.contains('/')
        || file_name.eq_ignore_ascii_case(MANIFEST_NAME)
        || file_name.eq_ignore_ascii_case(ENVELOPE_NAME)
        || file_name.eq_ignore_ascii_case(BRIDGE_META_NAME)
    {
        return Err(Error::InvalidPath(file_name.to_string()));
    }
    Ok(())
}

fn read_loaded(vault: &Vault, id: &uuid::Uuid) -> Result<LoadedHandoff> {
    let id = id.hyphenated().to_string();
    let dir = vault.folder_dir(HANDOFF_FOLDER).join(&id);
    let env_path = dir.join(ENVELOPE_NAME);

    if env_path.exists() {
        let raw = fs::read(&env_path)?;
        let env: HandoffEnvelopeV2 = serde_json::from_slice(&raw)?;
        if env.schema_version != HANDOFF_SCHEMA_V2 {
            return Err(Error::InvalidArgument(format!(
                "invalid v2 schemaVersion {:?} in {id}",
                env.schema_version
            )));
        }
        if env.handoff_id != id {
            return Err(Error::InvalidArgument(format!(
                "manifest id mismatch in {id}"
            )));
        }
        validate_safe_file_name(&env.file_name)?;
        validate_payload_contract(&env.payload_contract)?;
        validate_sha256_hex(&env.raw_sha256, "rawSha256")?;
        let sidecar = fs::read(dir.join(BRIDGE_META_NAME))
            .ok()
            .and_then(|b| serde_json::from_slice::<BridgeSidecar>(&b).ok())
            .unwrap_or_default();
        return Ok(LoadedHandoff::V2(env, sidecar));
    }

    let raw = fs::read(dir.join(MANIFEST_NAME)).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::NotFound(format!("handoff {id}"))
        } else {
            Error::Io(e)
        }
    })?;
    let rec: HandoffRecordV1 = serde_json::from_slice(&raw)?;
    if rec.handoff_id != id {
        return Err(Error::InvalidArgument(format!(
            "manifest id mismatch in {id}"
        )));
    }
    validate_safe_file_name(&rec.file_name)?;
    Ok(LoadedHandoff::V1(rec))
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

/// `create_handoff`: publishes a strict `osi-handoff-v2` directory at
/// `OSI-Vault/Handoff/<uuid>/{envelope.json, payload/<fileName>, receipts/}`.
pub fn create(vault: &Vault, input: CreateHandoffInput) -> Result<HandoffPayload> {
    validate_studio_id(&input.from_studio, "fromApp")?;
    validate_studio_id(&input.to_studio, "toApp")?;
    validate_mime_type(&input.mime_type)?;
    if input.label.chars().count() > MAX_LABEL_CHARS
        || input.label.chars().any(char::is_control)
    {
        return Err(Error::InvalidArgument(format!(
            "label must be <= {MAX_LABEL_CHARS} chars with no control characters"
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
    if let Some(src) = input.source_sha256.as_deref() {
        validate_sha256_hex(src, "sourceSha256")?;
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
        || file_name.eq_ignore_ascii_case(BRIDGE_META_NAME)
    {
        file_name = format!("payload-{file_name}");
    }

    let payload_sha256 = sha256_hex(&bytes);
    let explicit_contract = input.payload_contract.is_some();
    let mut payload_contract = input
        .payload_contract
        .unwrap_or_else(|| infer_payload_contract(&input.mime_type, &file_name).to_string());
    let clean_sha256 = if payload_contract.starts_with("osi.panel.svg") {
        let sanitized = svg_firewall::sanitize_svg(&bytes)?;
        if !sanitized.dropped_visuals.is_empty() {
            return Err(Error::InvalidArgument(format!(
                "SVG uses features the firewall cannot keep: {}",
                sanitized.dropped_visuals.join(", ")
            )));
        }
        if sanitized.has_raster && payload_contract == "osi.panel.svg/1" {
            if explicit_contract {
                return Err(Error::InvalidArgument(
                    "SVG embeds pixels; use osi.panel.svg-raster/1".into(),
                ));
            }
            payload_contract = "osi.panel.svg-raster/1".to_string();
        }
        if let Some(provided) = input.clean_sha256 {
            if provided != sanitized.clean_sha256 {
                return Err(Error::InvalidArgument(format!(
                    "cleanSha256 mismatch: caller supplied {provided}, sanitized SVG is {}",
                    sanitized.clean_sha256
                )));
            }
            Some(provided)
        } else {
            Some(sanitized.clean_sha256)
        }
    } else {
        if let Some(provided) = &input.clean_sha256 {
            if provided != &payload_sha256 {
                return Err(Error::InvalidArgument(format!(
                    "cleanSha256 must match rawSha256 for non-SVG handoffs (expected {payload_sha256}, got {provided})"
                )));
            }
        }
        input.clean_sha256
    };

    let provenance = HandoffProvenance {
        source_sha256: input
            .source_sha256
            .unwrap_or_else(|| payload_sha256.clone()),
        raw_input_sha256s: input.raw_input_sha256s.unwrap_or_default(),
        repro_script_sha256: input.recipe_sha256,
        run_id: input.run_id,
        design_ref: input.design_ref,
    };

    let id = uuid::Uuid::new_v4().hyphenated().to_string();
    let envelope = HandoffEnvelopeV2 {
        schema_version: HANDOFF_SCHEMA_V2.to_string(),
        handoff_id: id.clone(),
        from_app: input.from_studio,
        to_app: input.to_studio,
        payload_contract,
        mime_type: input.mime_type,
        label: input.label,
        artifact_id: uuid_v7(),
        file_name: file_name.clone(),
        size_bytes: bytes.len() as u64,
        raw_sha256: payload_sha256,
        clean_sha256,
        calibration: input.calibration,
        style_contract: input.style_contract,
        provenance,
        created_at_iso: now_iso(),
        consumed_at_iso: None,
    };

    let sidecar = BridgeSidecar {
        metadata: input.metadata.filter(|m| !m.is_null()),
        source_uri: input.source_uri,
        source_rev: input.source_rev,
        app_version: input.app_version,
        attached_files: input.attached_files,
    };

    let handoff_root = vault.folder_dir(HANDOFF_FOLDER);
    fs::create_dir_all(&handoff_root)?;
    let staging = handoff_root.join(format!(".{id}.partial"));
    let result = (|| -> Result<()> {
        fs::create_dir(&staging)?;
        fs::create_dir(staging.join(PAYLOAD_DIR))?;
        fs::create_dir(staging.join(RECEIPTS_DIR))?;
        atomic_write(&staging.join(PAYLOAD_DIR).join(&file_name), &bytes)?;
        write_envelope_v2(&staging, &envelope)?;
        write_sidecar(&staging, &sidecar)?;
        fs::rename(&staging, handoff_root.join(&id))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result?;
    Ok(payload_from_v2(vault, envelope, sidecar))
}

/// `consume_handoff`: verifies payload size & `rawSha256` (v2), stamps receipt/consumedAtIso
/// on first read, and returns the payload bytes. Supports both v2 (`envelope.json` + `payload/`)
/// and legacy v1 (`handoff.json`).
pub fn consume(vault: &Vault, handoff_id: &str) -> Result<(HandoffPayload, Vec<u8>)> {
    let id = parse_handoff_id(handoff_id)?;
    let loaded = read_loaded(vault, &id)?;
    match loaded {
        LoadedHandoff::V2(mut env, sidecar) => {
            let dir = vault.folder_dir(HANDOFF_FOLDER).join(&env.handoff_id);
            let payload_path = dir.join(PAYLOAD_DIR).join(&env.file_name);
            vault.ensure_within(&vault.folder_dir(HANDOFF_FOLDER), &payload_path)?;
            let bytes = fs::read(&payload_path)?;
            if bytes.len() as u64 != env.size_bytes {
                return Err(Error::InvalidArgument(format!(
                    "handoff {handoff_id} payload is {} bytes, manifest says {}",
                    bytes.len(),
                    env.size_bytes
                )));
            }
            let actual_sha = sha256_hex(&bytes);
            if actual_sha != env.raw_sha256 {
                return Err(Error::InvalidArgument(format!(
                    "handoff {handoff_id} rawSha256 mismatch: expected {}, got {actual_sha}",
                    env.raw_sha256
                )));
            }
            let receipts_dir = dir.join(RECEIPTS_DIR);
            fs::create_dir_all(&receipts_dir)?;
            let receipt_path = receipts_dir.join(format!("{}.json", env.to_app));
            if env.consumed_at_iso.is_none() {
                let ts = now_iso();
                env.consumed_at_iso = Some(ts.clone());
                write_envelope_v2(&dir, &env)?;
                if !receipt_path.exists() {
                    let receipt = json!({
                        "handoffId": env.handoff_id,
                        "consumer": env.to_app,
                        "consumedAtIso": ts,
                    });
                    atomic_write(&receipt_path, canonical_json(&receipt).as_bytes())?;
                }
            }
            Ok((payload_from_v2(vault, env, sidecar), bytes))
        }
        LoadedHandoff::V1(mut rec) => {
            let dir = vault.folder_dir(HANDOFF_FOLDER).join(&rec.handoff_id);
            let payload_path = dir.join(&rec.file_name);
            vault.ensure_within(&vault.folder_dir(HANDOFF_FOLDER), &payload_path)?;
            let bytes = fs::read(&payload_path)?;
            if bytes.len() as u64 != rec.size_bytes {
                return Err(Error::InvalidArgument(format!(
                    "handoff {handoff_id} payload is {} bytes, manifest says {}",
                    bytes.len(),
                    rec.size_bytes
                )));
            }
            if rec.consumed_at_iso.is_none() {
                rec.consumed_at_iso = Some(now_iso());
                write_manifest_v1(&dir, &rec)?;
            }
            Ok((payload_from_v1(vault, rec), bytes))
        }
    }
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
        let Ok(loaded) = read_loaded(vault, &id) else {
            continue;
        };
        let payload = match loaded {
            LoadedHandoff::V2(env, sidecar) => payload_from_v2(vault, env, sidecar),
            LoadedHandoff::V1(rec) => payload_from_v1(vault, rec),
        };
        if to_studio.is_some_and(|t| !t.is_empty() && t != payload.to_studio) {
            continue;
        }
        out.push(payload);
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
            source_sha256: None,
            source_uri: None,
            source_rev: None,
            app_version: None,
            recipe_sha256: None,
            raw_input_sha256s: None,
            run_id: None,
            design_ref: None,
            calibration: None,
            style_contract: None,
            attached_files: None,
        }
    }

    #[test]
    fn round_trip_create_list_consume() {
        let (_d, v) = vault();
        let created = create(&v, input("figsmith", "pUC19.svg", b"<svg/>")).unwrap();
        assert!(parse_handoff_id(&created.handoff_id).is_ok());
        assert_eq!(created.schema_version.as_deref(), Some(HANDOFF_SCHEMA_V2));
        assert_eq!(created.from_app.as_deref(), Some("pstash"));
        assert_eq!(created.to_app.as_deref(), Some("figsmith"));
        assert_eq!(created.file_name, "pUC19.svg");
        assert_eq!(created.size_bytes, 6);
        let expected_clean = svg_firewall::sanitize_svg(b"<svg/>").unwrap().clean_sha256;
        assert_eq!(created.raw_sha256.as_deref(), Some(sha256_hex(b"<svg/>").as_str()));
        assert_eq!(created.clean_sha256.as_deref(), Some(expected_clean.as_str()));
        assert_ne!(
            created.raw_sha256, created.clean_sha256,
            "cleanSha256 must reflect sanitized canonical SVG, not blindly alias rawSha256"
        );
        assert!(created
            .artifact_id
            .as_deref()
            .unwrap()
            .chars()
            .nth(14)
            == Some('7'));

        let expected_path = v
            .root()
            .join("Handoff")
            .join(&created.handoff_id)
            .join(PAYLOAD_DIR)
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
        assert!(v
            .root()
            .join("Handoff")
            .join(&created.handoff_id)
            .join(RECEIPTS_DIR)
            .join("figsmith.json")
            .is_file());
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
    fn envelope_v2_matches_osi_core_schema_strictly() {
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
        assert_eq!(canonical_json(&parsed), raw, "envelope must be canonical JSON");
        assert!(!raw.contains(&v.root().to_string_lossy().into_owned()));
        assert!(!raw.contains("filePath"));
        assert!(!raw.contains("fromStudio"));
        assert!(!raw.contains("toStudio"));

        // Exact osi-handoff-v2 fields expected by osi-core::handoff::accept_handoff()
        assert_eq!(parsed["schemaVersion"], "osi-handoff-v2");
        assert_eq!(parsed["fromApp"], "pstash");
        assert_eq!(parsed["toApp"], "figsmith");
        assert_eq!(parsed["payloadContract"], "osi.panel.svg/1");
        let expected_clean = svg_firewall::sanitize_svg(b"<svg/>").unwrap().clean_sha256;
        assert_eq!(parsed["rawSha256"], sha256_hex(b"<svg/>"));
        assert_eq!(parsed["cleanSha256"], expected_clean);
        assert!(parsed["provenance"]["sourceSha256"].is_string());
        assert!(parsed["provenance"]["rawInputSha256s"].is_array());
        // Round-trips strictly through deny_unknown_fields struct
        let env: HandoffEnvelopeV2 = serde_json::from_str(&raw).unwrap();
        assert_eq!(env.schema_version, "osi-handoff-v2");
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
            .join(PAYLOAD_DIR)
            .join(&created.file_name);
        let mut corrupted = ref_json.clone();
        corrupted[0] = b' ';
        fs::write(&payload_path, &corrupted).unwrap();
        assert!(consume(&v, &created.handoff_id).is_err());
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
        fs::write(
            dir.join(MANIFEST_NAME),
            serde_json::to_vec(&v1_json).unwrap(),
        )
        .unwrap();
        let (payload, bytes) = consume(&v, &id).unwrap();
        assert_eq!(bytes, b"a,b\n1,2\n");
        assert_eq!(payload.from_studio, "flowcyto");
        assert_eq!(payload.from_app.as_deref(), Some("flowcyto"));
        assert_eq!(payload.to_app.as_deref(), Some("sigcurve"));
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
        let v = json!({"b": [3, {"d": null, "c": true}], "a": "x\"y", "aa": 1.5, "int_float": 7.0});
        assert_eq!(
            canonical_json(&v),
            r#"{"a":"x\"y","aa":1.5,"b":[3,{"c":true,"d":null}],"int_float":7}"#
        );
    }

    #[test]
    fn envelope_v2_rfc8785_integral_floats_and_sanitized_svg_clean_sha256() {
        let (_d, v) = vault();
        let pretty_svg = b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!-- pretty formatted -->\n<svg viewBox=\"0 0 100 100\">\n  <script>alert(1)</script>\n  <rect x=\"0\" y=\"0\" width=\"10\" height=\"10\" fill=\"#0072B2\" />\n</svg>\n";
        let mut inp = input("figsmith", "panel_a.svg", pretty_svg);
        inp.payload_contract = Some("osi.panel.svg/1".into());
        inp.calibration = Some(json!({
            "status": "measured",
            "umPerPx": 1.0,
            "renderedWidthPx": 100,
            "renderedHeightPx": 100,
            "umPerExportedPx": 2.0
        }));
        inp.style_contract = Some(json!({
            "paletteId": "okabe-ito",
            "fontFloorPt": 7.0,
            "journalPreset": "nature"
        }));

        let created = create(&v, inp).unwrap();
        let sanitized = svg_firewall::sanitize_svg(pretty_svg).unwrap();
        assert_eq!(created.raw_sha256.as_deref(), Some(sanitized.raw_sha256.as_str()));
        assert_eq!(created.clean_sha256.as_deref(), Some(sanitized.clean_sha256.as_str()));
        assert_ne!(
            created.raw_sha256, created.clean_sha256,
            "pretty/script-bearing SVG must have distinct rawSha256 and sanitized cleanSha256"
        );
        assert!(!sanitized.clean.contains("<script"));

        let env_raw = fs::read_to_string(
            v.root()
                .join("Handoff")
                .join(&created.handoff_id)
                .join(ENVELOPE_NAME),
        )
        .unwrap();
        // RFC 8785: integral floats MUST serialize without `.0`
        assert!(env_raw.contains(r#""umPerPx":1"#), "got: {env_raw}");
        assert!(env_raw.contains(r#""umPerExportedPx":2"#), "got: {env_raw}");
        assert!(env_raw.contains(r#""fontFloorPt":7"#), "got: {env_raw}");
        assert!(!env_raw.contains("1.0"), "unexpected 1.0 in {env_raw}");
        assert!(!env_raw.contains("7.0"), "unexpected 7.0 in {env_raw}");
        // Must match serde_json_canonicalizer byte-for-byte on re-parse (accept_handoff check)
        let reparsed: Value = serde_json::from_str(&env_raw).unwrap();
        assert_eq!(
            serde_json_canonicalizer::to_string(&reparsed).unwrap(),
            env_raw
        );

        // Unsupported visual feature (<switch>) must be refused
        let bad_svg = b"<svg viewBox=\"0 0 10 10\"><switch><rect width=\"5\" height=\"5\"/></switch></svg>";
        assert!(create(&v, input("figsmith", "bad.svg", bad_svg)).is_err());

        // Raster-embedded SVG rejected under osi.panel.svg/1, accepted under osi.panel.svg-raster/1
        let raster_svg = b"<svg viewBox=\"0 0 10 10\"><image href=\"data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==\" width=\"10\" height=\"10\"/></svg>";
        let mut bad_raster = input("figsmith", "density.svg", raster_svg);
        bad_raster.payload_contract = Some("osi.panel.svg/1".into());
        assert!(create(&v, bad_raster).is_err());

        let mut ok_raster = input("figsmith", "density.svg", raster_svg);
        ok_raster.payload_contract = Some("osi.panel.svg-raster/1".into());
        let ok_res = create(&v, ok_raster).unwrap();
        assert_eq!(ok_res.payload_contract.as_deref(), Some("osi.panel.svg-raster/1"));
    }

    #[test]
    fn handoffs_survive_vault_relocation() {
        // iOS moves the app container between updates; absolute paths must be rebuilt.
        let (d, v) = vault();
        let created = create(&v, input("figsmith", "a.svg", b"<svg/>")).unwrap();
        let moved_root = d.path().join("NewContainer/OSI-Vault");
        fs::create_dir_all(moved_root.parent().unwrap()).unwrap();
        fs::rename(v.root(), &moved_root).unwrap();
        let moved = Vault::open(&moved_root).unwrap();
        let (payload, bytes) = consume(&moved, &created.handoff_id).unwrap();
        assert_eq!(bytes, b"<svg/>");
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

        let mut bad = input("figsmith", "a.svg", b"<svg/>");
        bad.to_studio = "../figsmith".into();
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"<svg/>");
        bad.mime_type = "svg".into();
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"<svg/>");
        bad.metadata = Some(json!([1, 2]));
        assert!(create(&v, bad).is_err());
        let mut bad = input("figsmith", "a.svg", b"<svg/>");
        bad.bytes_base64 = "***".into();
        assert!(matches!(create(&v, bad), Err(Error::Base64(_))));
        assert!(list(&v, None).unwrap().is_empty());
    }

    #[test]
    fn hostile_file_names_stay_inside_the_handoff() {
        let (d, v) = vault();
        let created = create(&v, input("figsmith", "../../../escape.svg", b"<svg/>")).unwrap();
        assert!(!created.file_name.contains('/'));
        assert!(Path::new(&created.file_path)
            .starts_with(v.root().join("Handoff").join(&created.handoff_id)));
        assert!(!d.path().join("escape.svg").exists());

        let mut clash_in = input("figsmith", "handoff.json", b"{}");
        clash_in.mime_type = "application/json".into();
        let clash = create(&v, clash_in).unwrap();
        assert_eq!(clash.file_name, "payload-handoff.json");
        assert_eq!(consume(&v, &clash.handoff_id).unwrap().1, b"{}");

        let mut clash2_in = input("figsmith", "envelope.json", b"{}");
        clash2_in.mime_type = "application/json".into();
        let clash2 = create(&v, clash2_in).unwrap();
        assert_eq!(clash2.file_name, "payload-envelope.json");
        assert_eq!(consume(&v, &clash2.handoff_id).unwrap().1, b"{}");
    }

    #[test]
    fn list_orders_newest_first_and_skips_junk() {
        let (_d, v) = vault();
        let a = create(&v, input("figsmith", "a.svg", b"<svg/>")).unwrap();
        let mut b_in = input("sigcurve", "b.csv", b"b");
        b_in.mime_type = "text/csv".into();
        let b = create(&v, b_in).unwrap();
        // force distinct timestamps without sleeping
        for (p, ts) in [(&a, "2026-01-01T00:00:00Z"), (&b, "2026-02-01T00:00:00Z")] {
            let dir = v.root().join("Handoff").join(&p.handoff_id);
            let mut env: HandoffEnvelopeV2 =
                serde_json::from_slice(&fs::read(dir.join(ENVELOPE_NAME)).unwrap()).unwrap();
            env.created_at_iso = ts.into();
            write_envelope_v2(&dir, &env).unwrap();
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
        let created = create(&v, input("figsmith", "a.svg", b"<svg/>")).unwrap();
        let dir = v.root().join("Handoff").join(&created.handoff_id);
        let mut env: HandoffEnvelopeV2 =
            serde_json::from_slice(&fs::read(dir.join(ENVELOPE_NAME)).unwrap()).unwrap();
        env.file_name = "../../Plasmids/x.gb".into();
        write_envelope_v2(&dir, &env).unwrap();
        assert!(consume(&v, &created.handoff_id).is_err());
        assert!(list(&v, None).unwrap().is_empty());
    }
}
