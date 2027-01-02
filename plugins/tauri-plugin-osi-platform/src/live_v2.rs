//! Pure-Rust `osi-live-v2` wire protocol, QR pairing handshake, Apple Pencil stroke
//! validation/batching, and AR Bench Capture geometry & glare pre-flight.
//!
//! Wire shapes match Pixelogy's canonical `packages/pixelogy-core/src/osi-live-v2.ts`
//! byte-for-byte (RFC 8785 canonical JSON + HMAC-SHA256 + `pixelogy-osi://pair?v=2&payload=`).
//!
//! Security & OSI v2 invariants:
//! * `#![forbid(unsafe_code)]`, zero GPL dependencies (reuses `sha2` + `serde_json_canonicalizer`).
//! * Strictly local LAN/USB paired companion only — zero cloud or public hosts permitted
//!   regardless of `strict_offline`, and `strict_offline` state is honored and recorded.
//! * Missing physical scale calibration ALWAYS stays `None` (`calibrationStatus: "refused"`);
//!   never fabricates `1.0 um/px`.

#![forbid(unsafe_code)]

use std::{
    collections::{HashMap, VecDeque},
    f64::consts::{FRAC_PI_2, PI},
    fmt::Write as _,
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::{
    error::{Error, Result},
    handoff::{canonical_json, sha256_hex, validate_sha256_hex},
};

pub const OSI_LIVE_V2_PROTOCOL: &str = "osi-live-v2";
pub const OSI_LIVE_V2_IOS_PORT: u16 = 47881;
pub const IOS_QR_URI_PREFIX: &str = "pixelogy-osi://pair?v=2&payload=";
pub const MIN_OSI_HMAC_SECRET_BYTES: usize = 16;
pub const DEFAULT_OSI_MAX_AGE_MS: i64 = 5 * 60 * 1000;
pub const DEFAULT_OSI_MAX_FUTURE_SKEW_MS: i64 = 30 * 1000;
pub const DEFAULT_OSI_REPLAY_CACHE_MAX: usize = 10_000;
pub const DEFAULT_PAIRING_TTL_MS: u64 = 2 * 60 * 1000;
pub const MAX_PENCIL_POINTS_PER_STROKE: usize = 65_536;
pub const MAX_CAPTURE_RGBA_BYTES: usize = 64 * 1024 * 1024;

pub const OSI_LIVE_V2_APPS: &[&str] = &[
    "pixelogy",
    "flowcyto",
    "pstash",
    "figsmith",
    "sigcurve",
    "openscienceinfra-ios",
];

const B64_URL: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;
const B64_STD: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

// ============================================================================
// 1. Cryptographic Primitives (Pure-Rust RFC 2104 HMAC-SHA256 + Constant-Time)
// ============================================================================

/// Pure-Rust RFC 2104 HMAC-SHA256 over `sha2::Sha256`.
pub fn hmac_sha256_raw(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        k_block[..32].copy_from_slice(&digest);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0u8; BLOCK_SIZE];
    let mut opad = [0u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] = k_block[i] ^ 0x36;
        opad[i] = k_block[i] ^ 0x5c;
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let outer_hash = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_hash);
    out
}

/// Computes HMAC-SHA256 after enforcing the minimum 16-byte secret length.
pub fn hmac_sha256_bytes(secret: &[u8], message: &[u8]) -> Result<[u8; 32]> {
    if secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
        return Err(Error::InvalidArgument(format!(
            "OSI_WEAK_SECRET: HMAC secret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes, got {}",
            secret.len()
        )));
    }
    Ok(hmac_sha256_raw(secret, message))
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hex_to_bytes(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let s = std::str::from_utf8(pair).ok()?;
        let val = u8::from_str_radix(s, 16).ok()?;
        out.push(val);
    }
    Some(out)
}

/// Constant-time byte-slice equality (no early exit on mismatching content).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Generates a URL-safe base64 random nonce using `uuid::Uuid::new_v4()` entropy.
pub fn generate_nonce(byte_len: usize) -> String {
    let len = byte_len.clamp(12, 64);
    let mut buf = Vec::with_capacity(len);
    while buf.len() < len {
        let u = uuid::Uuid::new_v4();
        buf.extend_from_slice(u.as_bytes());
    }
    buf.truncate(len);
    B64_URL.encode(&buf)
}

fn is_url_safe_token(s: &str, min_len: usize, max_len: usize) -> bool {
    s.len() >= min_len
        && s.len() <= max_len
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn now_unix_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

pub fn format_iso_from_ms(ms: i64) -> Result<String> {
    let nanos = i128::from(ms) * 1_000_000;
    let dt = OffsetDateTime::from_unix_timestamp_nanos(nanos)
        .map_err(|e| Error::InvalidArgument(format!("invalid timestamp ms {ms}: {e}")))?;
    // Match JS Date.toISOString() millisecond precision (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
    let year = dt.year();
    let month: u8 = dt.month().into();
    let day = dt.day();
    let hour = dt.hour();
    let minute = dt.minute();
    let second = dt.second();
    let millis = dt.millisecond();
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

pub fn parse_iso_to_ms(iso: &str) -> Result<i64> {
    let dt = OffsetDateTime::parse(iso, &Rfc3339)
        .map_err(|e| Error::InvalidArgument(format!("invalid RFC 3339 timestamp {iso:?}: {e}")))?;
    Ok((dt.unix_timestamp_nanos() / 1_000_000) as i64)
}

// ============================================================================
// 2. Local-Only Transport Policy (Strict Offline + Zero Cloud Servers)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalTransportKind {
    LoopbackUsb,
    LocalLan,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedLocalUrl {
    pub url: String,
    pub protocol: String,
    pub host: String,
    pub port: Option<u16>,
    pub transport: LocalTransportKind,
}

/// Parses a strict canonical dotted-quad IPv4 address (rejects octal leading zeros,
/// shortened `127.1`, and decimal `2130706433`).
fn parse_strict_ipv4(host: &str) -> Option<[u8; 4]> {
    let mut parts = host.split('.');
    let mut octets = [0u8; 4];
    for slot in &mut octets {
        let part = parts.next()?;
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // Reject leading zero ("0177", "00") to block octal bypasses.
        if part.len() > 1 && part.starts_with('0') {
            return None;
        }
        *slot = part.parse::<u8>().ok()?;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(octets)
}

fn classify_local_host(raw_host: &str) -> Option<(String, LocalTransportKind)> {
    let lower = raw_host.to_ascii_lowercase();

    // 1. Loopback / USB tunnel
    if lower == "127.0.0.1" {
        return Some(("127.0.0.1".into(), LocalTransportKind::LoopbackUsb));
    }
    if lower == "localhost" {
        return Some(("localhost".into(), LocalTransportKind::LoopbackUsb));
    }
    if lower == "[::1]" {
        return Some(("::1".into(), LocalTransportKind::LoopbackUsb));
    }

    // 2. Bracketed IPv6 link-local (fe80::/10) or ULA (fc00::/7) — reject IPv4-mapped (::ffff:)
    if lower.starts_with('[') && lower.ends_with(']') {
        let inner = &lower[1..lower.len() - 1];
        if inner.contains('.') || inner.contains("ffff") {
            return None;
        }
        // Strip optional RFC 6874 zone id (%25en0) only for syntax check of address prefix
        let addr_part = inner.split("%25").next().unwrap_or(inner);
        let parsed_v6: std::net::Ipv6Addr = addr_part.parse().ok()?;
        let seg0 = parsed_v6.segments()[0];
        let is_link_local = (seg0 & 0xffc0) == 0xfe80;
        let is_ula = (seg0 & 0xfe00) == 0xfc00;
        if is_link_local || is_ula {
            return Some((inner.to_string(), LocalTransportKind::LocalLan));
        }
        return None;
    }

    // 3. Strict private RFC 1918 or link-local (USB/Bonjour) IPv4
    if let Some([a, b, _, _]) = parse_strict_ipv4(&lower) {
        let is_rfc1918 = a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168);
        let is_link_local = a == 169 && b == 254;
        if is_rfc1918 || is_link_local {
            return Some((lower, LocalTransportKind::LocalLan));
        }
        // Any other IPv4 (including 127.0.0.2, 0.0.0.0, public IPs) is rejected.
        return None;
    }

    // 4. Single-label Bonjour/mDNS `<host>.local` (no trailing dot, no multi-level cloud domain)
    if let Some(label) = lower.strip_suffix(".local") {
        let valid_label = !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if valid_label {
            return Some((lower, LocalTransportKind::LocalLan));
        }
    }

    None
}

/// Validates that `raw_url` points ONLY to a local loopback/USB or private LAN/Bonjour
/// companion endpoint. Public/cloud servers are ALWAYS forbidden (zero cloud servers).
pub fn validate_local_companion_url(
    raw_url: &str,
    ws_only: bool,
    require_port: bool,
    strict_offline: bool,
) -> Result<ValidatedLocalUrl> {
    if raw_url.is_empty() || raw_url.len() > 2048 {
        return Err(Error::PermissionDenied(
            "OSI_NON_LOCAL_HOST: empty or oversized companion endpoint URL".into(),
        ));
    }
    if raw_url
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b.is_ascii_control() || b == b'\\')
    {
        return Err(Error::PermissionDenied(format!(
            "OSI_NON_LOCAL_HOST: malformed companion endpoint URL {raw_url:?}"
        )));
    }

    let (scheme_raw, after_scheme) = raw_url.split_once("://").ok_or_else(|| {
        Error::PermissionDenied(format!(
            "OSI_NON_LOCAL_HOST: missing scheme in companion URL {raw_url:?}"
        ))
    })?;
    let protocol = format!("{}:", scheme_raw.to_ascii_lowercase());
    let allowed_protocol = if ws_only {
        matches!(protocol.as_str(), "ws:" | "wss:")
    } else {
        matches!(protocol.as_str(), "ws:" | "wss:" | "http:" | "https:")
    };
    if !allowed_protocol {
        return Err(Error::PermissionDenied(format!(
            "OSI_NON_LOCAL_HOST: unsupported protocol {protocol:?} for osi-live-v2"
        )));
    }

    let authority = after_scheme.split(&['/', '?', '#'][..]).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(Error::PermissionDenied(format!(
            "OSI_NON_LOCAL_HOST: invalid authority or embedded credentials in {raw_url:?}"
        )));
    }

    let (raw_host, raw_port) = if authority.starts_with('[') {
        let close = authority.find(']').ok_or_else(|| {
            Error::PermissionDenied(format!("OSI_NON_LOCAL_HOST: unclosed IPv6 in {raw_url:?}"))
        })?;
        let host = &authority[..=close];
        let rest = &authority[close + 1..];
        if rest.is_empty() {
            (host, None)
        } else if let Some(port) = rest.strip_prefix(':') {
            (host, Some(port))
        } else {
            return Err(Error::PermissionDenied(format!(
                "OSI_NON_LOCAL_HOST: trailing garbage in IPv6 authority {raw_url:?}"
            )));
        }
    } else if let Some((h, p)) = authority.split_once(':') {
        if p.contains(':') {
            return Err(Error::PermissionDenied(format!(
                "OSI_NON_LOCAL_HOST: invalid authority {raw_url:?}"
            )));
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    let (normalized_host, transport) = classify_local_host(raw_host).ok_or_else(|| {
        let mode = if strict_offline {
            "strict_offline=true"
        } else {
            "strict_offline=false"
        };
        Error::PermissionDenied(format!(
            "OSI_NON_LOCAL_HOST: rejected non-local/cloud host {raw_host:?} ({mode}; local LAN/USB companion only, zero cloud servers)"
        ))
    })?;

    let port = match raw_port {
        Some(p) => {
            if p.is_empty()
                || p.len() > 5
                || !p.bytes().all(|b| b.is_ascii_digit())
                || (p.len() > 1 && p.starts_with('0'))
            {
                return Err(Error::PermissionDenied(format!(
                    "OSI_NON_LOCAL_HOST: invalid port {p:?} in {raw_url:?}"
                )));
            }
            let num: u32 = p.parse().map_err(|_| {
                Error::PermissionDenied(format!("OSI_NON_LOCAL_HOST: invalid port {p:?}"))
            })?;
            if !(1..=65535).contains(&num) {
                return Err(Error::PermissionDenied(format!(
                    "OSI_NON_LOCAL_HOST: port out of range 1..=65535 in {raw_url:?}"
                )));
            }
            Some(num as u16)
        }
        None if require_port => {
            return Err(Error::PermissionDenied(format!(
                "OSI_NON_LOCAL_HOST: explicit port is required in {raw_url:?}"
            )));
        }
        None => None,
    };

    Ok(ValidatedLocalUrl {
        url: raw_url.to_string(),
        protocol,
        host: normalized_host,
        port,
        transport,
    })
}

// ============================================================================
// 3. Wire Types (Matching Pixelogy `osi-live-v2.ts` 1:1)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IosPencilToolV2 {
    Sam2Box,
    Sam2Point,
    SplitKnife,
    MergeLasso,
    NeuriteTrace,
    RoiPolygon,
}

impl IosPencilToolV2 {
    pub const ALL: &'static [Self] = &[
        Self::Sam2Box,
        Self::Sam2Point,
        Self::SplitKnife,
        Self::MergeLasso,
        Self::NeuriteTrace,
        Self::RoiPolygon,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IosPencilPhaseV2 {
    Began,
    Moved,
    Ended,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IosPencilGenerationV2 {
    #[serde(rename = "apple_pencil_1")]
    ApplePencil1,
    #[serde(rename = "apple_pencil_2")]
    ApplePencil2,
    ApplePencilUsbC,
    ApplePencilPro,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosPencilPointV2 {
    pub x_norm: f64,
    pub y_norm: f64,
    pub pressure: f64,
    pub altitude_rad: f64,
    #[serde(default)]
    pub azimuth_rad: f64,
    pub timestamp_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosPencilStrokeV2 {
    pub kind: String,
    pub session_id: String,
    pub image_id: String,
    pub image_sha256: String,
    pub stroke_id: String,
    pub seq: u64,
    pub phase: IosPencilPhaseV2,
    pub tool: IosPencilToolV2,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_class_id: Option<u8>,
    pub points: Vec<IosPencilPointV2>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosQrPairingChallengeV2 {
    pub kind: String,
    pub protocol: String,
    pub session_id: String,
    pub ws_url: String,
    pub pairing_code: String,
    pub hmac_secret_b64_url: String,
    pub issued_at_iso: String,
    pub expires_at_iso: String,
    pub allowed_tools: Vec<IosPencilToolV2>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosQrPairingAckV2 {
    pub kind: String,
    pub session_id: String,
    pub device_name: String,
    pub ios_app_version: String,
    pub pencil_generation: IosPencilGenerationV2,
    pub pairing_code_sha256: String,
    pub accepted_at_iso: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsiSignedEnvelopeV2 {
    pub protocol: String,
    pub envelope_id: String,
    pub source_app: String,
    pub target_app: String,
    pub message_type: String,
    pub sent_at_iso: String,
    pub nonce: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub payload: Value,
    pub hmac_alg: String,
    pub hmac_sha256: String,
}

// ============================================================================
// 4. HMAC-SHA256 Envelope Signing, Verification & Replay Guard
// ============================================================================

/// Bounded replay-protection cache tracking `(sourceApp, nonce) -> expiresAtMs`.
#[derive(Debug)]
pub struct OsiReplayGuard {
    seen: HashMap<String, i64>,
    order: VecDeque<String>,
    max_age_ms: i64,
    max_entries: usize,
}

impl Default for OsiReplayGuard {
    fn default() -> Self {
        Self::new(DEFAULT_OSI_MAX_AGE_MS, DEFAULT_OSI_REPLAY_CACHE_MAX)
    }
}

impl OsiReplayGuard {
    pub fn new(max_age_ms: i64, max_entries: usize) -> Self {
        Self {
            seen: HashMap::new(),
            order: VecDeque::new(),
            max_age_ms: max_age_ms.max(1_000),
            max_entries: max_entries.max(16),
        }
    }

    pub fn len(&self) -> usize {
        self.seen.len()
    }

    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }

    pub fn prune(&mut self, now_ms: i64) -> usize {
        let before = self.seen.len();
        self.seen.retain(|_, exp| *exp > now_ms);
        self.order.retain(|k| self.seen.contains_key(k));
        before.saturating_sub(self.seen.len())
    }

    pub fn record(&mut self, source_app: &str, nonce: &str, now_ms: i64) -> Result<()> {
        self.prune(now_ms);
        let key = format!("{source_app}:{nonce}");
        if let Some(&exp) = self.seen.get(&key) {
            if exp > now_ms {
                return Err(Error::PermissionDenied(format!(
                    "OSI_REPLAY_DETECTED: replayed nonce for sourceApp={source_app:?}"
                )));
            }
        }
        while self.seen.len() >= self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.seen.remove(&oldest);
            } else {
                break;
            }
        }
        self.seen.insert(key.clone(), now_ms + self.max_age_ms);
        self.order.push_back(key);
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignOsiEnvelopeInput {
    pub source_app: String,
    pub target_app: String,
    pub payload: Value,
    #[serde(default)]
    pub envelope_id: Option<String>,
    #[serde(default)]
    pub sent_at_iso: Option<String>,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default)]
    pub seq: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyOsiEnvelopeOptions {
    #[serde(default)]
    pub now_ms: Option<i64>,
    #[serde(default)]
    pub max_age_ms: Option<i64>,
    #[serde(default)]
    pub max_future_skew_ms: Option<i64>,
    #[serde(default)]
    pub expected_source_app: Option<String>,
    #[serde(default)]
    pub expected_target_app: Option<String>,
    #[serde(default)]
    pub origin_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedOsiEnvelopeResult {
    pub valid: bool,
    pub envelope: OsiSignedEnvelopeV2,
    pub verified_at_ms: i64,
    pub strict_offline: bool,
}

fn validate_live_app_id(app: &str, field: &str) -> Result<()> {
    if OSI_LIVE_V2_APPS.contains(&app) {
        Ok(())
    } else {
        Err(Error::InvalidArgument(format!(
            "OSI_APP_MISMATCH: unknown {field} {app:?}"
        )))
    }
}

fn extract_payload_kind(payload: &Value) -> Result<&str> {
    payload
        .as_object()
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            Error::InvalidArgument(
                "OSI_INVALID_ENVELOPE: payload must be an object with non-empty string \"kind\""
                    .into(),
            )
        })
}

fn build_envelope_signing_input(unsigned: &Value) -> Vec<u8> {
    let canonical = canonical_json(unsigned);
    format!("{OSI_LIVE_V2_PROTOCOL}\n{canonical}").into_bytes()
}

/// Signs an `osi-live-v2` payload with HMAC-SHA256 over RFC 8785 canonical JSON.
pub fn sign_osi_envelope(input: SignOsiEnvelopeInput, secret: &[u8]) -> Result<OsiSignedEnvelopeV2> {
    validate_live_app_id(&input.source_app, "sourceApp")?;
    validate_live_app_id(&input.target_app, "targetApp")?;
    if input.source_app == input.target_app {
        return Err(Error::InvalidArgument(format!(
            "OSI_APP_MISMATCH: sourceApp and targetApp must differ (both were {:?})",
            input.source_app
        )));
    }

    let message_type = extract_payload_kind(&input.payload)?.to_string();
    let nonce = input.nonce.unwrap_or_else(|| generate_nonce(24));
    if !is_url_safe_token(&nonce, 16, 128) {
        return Err(Error::InvalidArgument(
            "OSI_INVALID_ENVELOPE: nonce must be 16..=128 URL-safe base64/alphanumeric characters"
                .into(),
        ));
    }

    let sent_at_iso = match input.sent_at_iso {
        Some(iso) => {
            parse_iso_to_ms(&iso)?;
            iso
        }
        None => format_iso_from_ms(now_unix_ms())?,
    };

    let envelope_id = input
        .envelope_id
        .unwrap_or_else(|| format!("osi_{}", generate_nonce(16)));
    if envelope_id.is_empty() || envelope_id.len() > 128 {
        return Err(Error::InvalidArgument(
            "OSI_INVALID_ENVELOPE: envelopeId must be 1..=128 characters".into(),
        ));
    }

    let mut unsigned_map = serde_json::Map::new();
    unsigned_map.insert("protocol".into(), json!(OSI_LIVE_V2_PROTOCOL));
    unsigned_map.insert("envelopeId".into(), json!(&envelope_id));
    unsigned_map.insert("sourceApp".into(), json!(&input.source_app));
    unsigned_map.insert("targetApp".into(), json!(&input.target_app));
    unsigned_map.insert("messageType".into(), json!(&message_type));
    unsigned_map.insert("sentAtIso".into(), json!(&sent_at_iso));
    unsigned_map.insert("nonce".into(), json!(&nonce));
    if let Some(seq) = input.seq {
        unsigned_map.insert("seq".into(), json!(seq));
    }
    unsigned_map.insert("payload".into(), input.payload.clone());

    let signing_bytes = build_envelope_signing_input(&Value::Object(unsigned_map));
    let mac = hmac_sha256_bytes(secret, &signing_bytes)?;
    let hmac_sha256 = bytes_to_hex(&mac);

    Ok(OsiSignedEnvelopeV2 {
        protocol: OSI_LIVE_V2_PROTOCOL.into(),
        envelope_id,
        source_app: input.source_app,
        target_app: input.target_app,
        message_type,
        sent_at_iso,
        nonce,
        seq: input.seq,
        payload: input.payload,
        hmac_alg: "HMAC-SHA256".into(),
        hmac_sha256,
    })
}

/// Verifies an inbound `osi-live-v2` signed envelope using constant-time HMAC-SHA256,
/// clock-skew/TTL bounds, optional local-only origin URL validation, and replay-nonce rejection.
pub fn verify_osi_envelope(
    envelope: &OsiSignedEnvelopeV2,
    secret: &[u8],
    options: &VerifyOsiEnvelopeOptions,
    replay_guard: Option<&mut OsiReplayGuard>,
    strict_offline: bool,
) -> Result<VerifiedOsiEnvelopeResult> {
    if secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
        return Err(Error::InvalidArgument(format!(
            "OSI_WEAK_SECRET: HMAC secret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes"
        )));
    }
    if let Some(origin) = options.origin_url.as_deref() {
        validate_local_companion_url(origin, false, false, strict_offline)?;
    }

    if envelope.protocol != OSI_LIVE_V2_PROTOCOL {
        return Err(Error::InvalidArgument(format!(
            "OSI_INVALID_ENVELOPE: expected protocol {OSI_LIVE_V2_PROTOCOL:?}, got {:?}",
            envelope.protocol
        )));
    }
    if envelope.hmac_alg != "HMAC-SHA256" {
        return Err(Error::InvalidArgument(format!(
            "OSI_INVALID_ENVELOPE: expected hmacAlg \"HMAC-SHA256\", got {:?}",
            envelope.hmac_alg
        )));
    }
    if envelope.envelope_id.is_empty() || envelope.envelope_id.len() > 128 {
        return Err(Error::InvalidArgument(
            "OSI_INVALID_ENVELOPE: invalid envelopeId length".into(),
        ));
    }
    validate_live_app_id(&envelope.source_app, "sourceApp")?;
    validate_live_app_id(&envelope.target_app, "targetApp")?;
    if envelope.source_app == envelope.target_app {
        return Err(Error::InvalidArgument(
            "OSI_APP_MISMATCH: sourceApp and targetApp must differ".into(),
        ));
    }
    if let Some(exp_src) = options.expected_source_app.as_deref() {
        if envelope.source_app != exp_src {
            return Err(Error::PermissionDenied(format!(
                "OSI_APP_MISMATCH: expected sourceApp={exp_src:?}, got {:?}",
                envelope.source_app
            )));
        }
    }
    if let Some(exp_tgt) = options.expected_target_app.as_deref() {
        if envelope.target_app != exp_tgt {
            return Err(Error::PermissionDenied(format!(
                "OSI_APP_MISMATCH: expected targetApp={exp_tgt:?}, got {:?}",
                envelope.target_app
            )));
        }
    }

    let payload_kind = extract_payload_kind(&envelope.payload)?;
    if envelope.message_type != payload_kind {
        return Err(Error::InvalidArgument(format!(
            "OSI_INVALID_ENVELOPE: messageType {:?} does not match payload.kind {payload_kind:?}",
            envelope.message_type
        )));
    }
    if !is_url_safe_token(&envelope.nonce, 16, 128) {
        return Err(Error::InvalidArgument(
            "OSI_INVALID_ENVELOPE: malformed nonce".into(),
        ));
    }
    validate_sha256_hex(&envelope.hmac_sha256, "hmacSha256")?;

    let now_ms = options.now_ms.unwrap_or_else(now_unix_ms);
    let max_age_ms = options.max_age_ms.unwrap_or(DEFAULT_OSI_MAX_AGE_MS);
    let max_future_skew_ms = options
        .max_future_skew_ms
        .unwrap_or(DEFAULT_OSI_MAX_FUTURE_SKEW_MS);
    let sent_at_ms = parse_iso_to_ms(&envelope.sent_at_iso)?;

    if now_ms - sent_at_ms > max_age_ms {
        return Err(Error::PermissionDenied(format!(
            "OSI_EXPIRED_ENVELOPE: envelope is {}ms old (limit {max_age_ms}ms)",
            now_ms - sent_at_ms
        )));
    }
    if sent_at_ms - now_ms > max_future_skew_ms {
        return Err(Error::PermissionDenied(format!(
            "OSI_FUTURE_TIMESTAMP: envelope is {}ms in the future (limit {max_future_skew_ms}ms)",
            sent_at_ms - now_ms
        )));
    }

    let mut unsigned_map = serde_json::Map::new();
    unsigned_map.insert("protocol".into(), json!(&envelope.protocol));
    unsigned_map.insert("envelopeId".into(), json!(&envelope.envelope_id));
    unsigned_map.insert("sourceApp".into(), json!(&envelope.source_app));
    unsigned_map.insert("targetApp".into(), json!(&envelope.target_app));
    unsigned_map.insert("messageType".into(), json!(&envelope.message_type));
    unsigned_map.insert("sentAtIso".into(), json!(&envelope.sent_at_iso));
    unsigned_map.insert("nonce".into(), json!(&envelope.nonce));
    if let Some(seq) = envelope.seq {
        unsigned_map.insert("seq".into(), json!(seq));
    }
    unsigned_map.insert("payload".into(), envelope.payload.clone());

    let signing_bytes = build_envelope_signing_input(&Value::Object(unsigned_map));
    let expected_mac = hmac_sha256_bytes(secret, &signing_bytes)?;
    let provided_mac = hex_to_bytes(&envelope.hmac_sha256).ok_or_else(|| {
        Error::PermissionDenied("OSI_INVALID_SIGNATURE: invalid hex MAC".into())
    })?;

    if !constant_time_eq(&expected_mac, &provided_mac) {
        return Err(Error::PermissionDenied(
            "OSI_INVALID_SIGNATURE: HMAC-SHA256 verification failed".into(),
        ));
    }

    // Record nonce strictly AFTER cryptographic authentication succeeds.
    if let Some(guard) = replay_guard {
        guard.record(&envelope.source_app, &envelope.nonce, now_ms)?;
    }

    Ok(VerifiedOsiEnvelopeResult {
        valid: true,
        envelope: envelope.clone(),
        verified_at_ms: now_ms,
        strict_offline,
    })
}

// ============================================================================
// 5. QR Pairing Challenge / ACK Handshake (`osi-live-v2`)
// ============================================================================

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateIosPairingChallengeInput {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub ws_url: Option<String>,
    #[serde(default)]
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub now_ms: Option<i64>,
    #[serde(default)]
    pub allowed_tools: Option<Vec<IosPencilToolV2>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedIosPairingChallenge {
    pub challenge: IosQrPairingChallengeV2,
    pub qr_uri: String,
    pub hmac_secret: String,
    pub transport: LocalTransportKind,
    pub strict_offline: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedIosPairingSession {
    pub session_id: String,
    pub ws_url: String,
    pub hmac_secret: String,
    pub device_name: String,
    pub ios_app_version: String,
    pub pencil_generation: IosPencilGenerationV2,
    pub allowed_tools: Vec<IosPencilToolV2>,
    pub paired_at_iso: String,
    pub transport: LocalTransportKind,
    pub strict_offline: bool,
}

pub fn validate_pairing_challenge(
    challenge: &IosQrPairingChallengeV2,
    strict_offline: bool,
) -> Result<ValidatedLocalUrl> {
    if challenge.kind != "ios.qr_pairing_challenge.v2" {
        return Err(Error::InvalidArgument(format!(
            "OSI_PAIRING_MISMATCH: unexpected challenge kind {:?}",
            challenge.kind
        )));
    }
    if challenge.protocol != OSI_LIVE_V2_PROTOCOL {
        return Err(Error::InvalidArgument(format!(
            "OSI_PAIRING_MISMATCH: unexpected protocol {:?}",
            challenge.protocol
        )));
    }
    if challenge.session_id.len() < 8 || challenge.session_id.len() > 128 {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_MISMATCH: sessionId must be 8..=128 characters".into(),
        ));
    }
    if !is_url_safe_token(&challenge.pairing_code, 12, 128) {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_MISMATCH: pairingCode must be 12..=128 URL-safe characters".into(),
        ));
    }
    if !is_url_safe_token(&challenge.hmac_secret_b64_url, 22, 128) {
        return Err(Error::InvalidArgument(
            "OSI_WEAK_SECRET: hmacSecretB64Url must be 22..=128 URL-safe characters".into(),
        ));
    }
    if challenge.allowed_tools.is_empty() {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_MISMATCH: allowedTools must contain at least one tool".into(),
        ));
    }
    let issued = parse_iso_to_ms(&challenge.issued_at_iso)?;
    let expires = parse_iso_to_ms(&challenge.expires_at_iso)?;
    if expires <= issued {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_EXPIRED: expiresAtIso must be after issuedAtIso".into(),
        ));
    }
    validate_local_companion_url(&challenge.ws_url, true, true, strict_offline)
}

pub fn encode_ios_pairing_qr_uri(
    challenge: &IosQrPairingChallengeV2,
    strict_offline: bool,
) -> Result<String> {
    validate_pairing_challenge(challenge, strict_offline)?;
    let val = serde_json::to_value(challenge)?;
    let canonical = canonical_json(&val);
    Ok(format!(
        "{IOS_QR_URI_PREFIX}{}",
        B64_URL.encode(canonical.as_bytes())
    ))
}

pub fn decode_ios_pairing_qr_uri(
    qr_uri: &str,
    strict_offline: bool,
) -> Result<IosQrPairingChallengeV2> {
    let encoded = qr_uri.strip_prefix(IOS_QR_URI_PREFIX).ok_or_else(|| {
        Error::InvalidArgument(format!(
            "OSI_PAIRING_MISMATCH: invalid QR URI prefix; expected {IOS_QR_URI_PREFIX:?}"
        ))
    })?;
    let bytes = B64_URL.decode(encoded.as_bytes())?;
    let challenge: IosQrPairingChallengeV2 = serde_json::from_slice(&bytes)?;
    validate_pairing_challenge(&challenge, strict_offline)?;
    Ok(challenge)
}

/// Generates a fresh QR pairing challenge for local LAN/USB Apple Pencil companion pairing.
pub fn create_ios_pairing_challenge(
    input: CreateIosPairingChallengeInput,
    strict_offline: bool,
) -> Result<CreatedIosPairingChallenge> {
    let now_ms = input.now_ms.unwrap_or_else(now_unix_ms);
    let ttl_ms = input.ttl_ms.unwrap_or(DEFAULT_PAIRING_TTL_MS);
    if !(1_000..=3_600_000).contains(&ttl_ms) {
        return Err(Error::InvalidArgument(format!(
            "pairing ttlMs must be in 1000..=3600000, got {ttl_ms}"
        )));
    }

    let ws_url = input
        .ws_url
        .unwrap_or_else(|| format!("ws://127.0.0.1:{OSI_LIVE_V2_IOS_PORT}/osi-live-v2"));
    let validated_url = validate_local_companion_url(&ws_url, true, true, strict_offline)?;

    let session_id = input
        .session_id
        .unwrap_or_else(|| format!("ios_{}", generate_nonce(16)));
    let pairing_code = generate_nonce(18);
    let hmac_secret_b64_url = generate_nonce(32);
    let allowed_tools = input
        .allowed_tools
        .unwrap_or_else(|| IosPencilToolV2::ALL.to_vec());

    let challenge = IosQrPairingChallengeV2 {
        kind: "ios.qr_pairing_challenge.v2".into(),
        protocol: OSI_LIVE_V2_PROTOCOL.into(),
        session_id,
        ws_url: validated_url.url,
        pairing_code,
        hmac_secret_b64_url: hmac_secret_b64_url.clone(),
        issued_at_iso: format_iso_from_ms(now_ms)?,
        expires_at_iso: format_iso_from_ms(now_ms + i64::try_from(ttl_ms).unwrap_or(120_000))?,
        allowed_tools,
    };

    let qr_uri = encode_ios_pairing_qr_uri(&challenge, strict_offline)?;

    Ok(CreatedIosPairingChallenge {
        challenge,
        qr_uri,
        hmac_secret: hmac_secret_b64_url,
        transport: validated_url.transport,
        strict_offline,
    })
}

/// Helper to build a valid `IosQrPairingAckV2` from a decoded QR challenge on iOS/iPadOS.
pub fn build_ios_pairing_ack(
    challenge: &IosQrPairingChallengeV2,
    device_name: String,
    ios_app_version: String,
    pencil_generation: IosPencilGenerationV2,
    accepted_at_iso: Option<String>,
) -> Result<IosQrPairingAckV2> {
    if device_name.is_empty() || device_name.len() > 128 {
        return Err(Error::InvalidArgument(
            "deviceName must be 1..=128 characters".into(),
        ));
    }
    if ios_app_version.is_empty() || ios_app_version.len() > 64 {
        return Err(Error::InvalidArgument(
            "iosAppVersion must be 1..=64 characters".into(),
        ));
    }
    let accepted_at = match accepted_at_iso {
        Some(iso) => {
            parse_iso_to_ms(&iso)?;
            iso
        }
        None => format_iso_from_ms(now_unix_ms())?,
    };
    Ok(IosQrPairingAckV2 {
        kind: "ios.qr_pairing_ack.v2".into(),
        session_id: challenge.session_id.clone(),
        device_name,
        ios_app_version,
        pencil_generation,
        pairing_code_sha256: sha256_hex(challenge.pairing_code.as_bytes()),
        accepted_at_iso: accepted_at,
    })
}

/// Verifies an `IosQrPairingAckV2` against an `IosQrPairingChallengeV2`.
pub fn verify_ios_pairing_ack(
    challenge: &IosQrPairingChallengeV2,
    ack: &IosQrPairingAckV2,
    now_ms: Option<i64>,
    strict_offline: bool,
) -> Result<VerifiedIosPairingSession> {
    let validated_url = validate_pairing_challenge(challenge, strict_offline)?;

    if ack.kind != "ios.qr_pairing_ack.v2" {
        return Err(Error::InvalidArgument(format!(
            "OSI_PAIRING_MISMATCH: unexpected ack kind {:?}",
            ack.kind
        )));
    }
    if ack.device_name.is_empty() || ack.device_name.len() > 128 {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_MISMATCH: deviceName must be 1..=128 characters".into(),
        ));
    }
    if ack.ios_app_version.is_empty() || ack.ios_app_version.len() > 64 {
        return Err(Error::InvalidArgument(
            "OSI_PAIRING_MISMATCH: iosAppVersion must be 1..=64 characters".into(),
        ));
    }
    parse_iso_to_ms(&ack.accepted_at_iso)?;
    validate_sha256_hex(&ack.pairing_code_sha256, "pairingCodeSha256")?;

    if ack.session_id != challenge.session_id {
        return Err(Error::PermissionDenied(format!(
            "OSI_PAIRING_MISMATCH: ack sessionId {:?} does not match challenge {:?}",
            ack.session_id, challenge.session_id
        )));
    }

    let now = now_ms.unwrap_or_else(now_unix_ms);
    let expires_ms = parse_iso_to_ms(&challenge.expires_at_iso)?;
    if now > expires_ms {
        return Err(Error::PermissionDenied(format!(
            "OSI_PAIRING_EXPIRED: pairing challenge {:?} expired at {}",
            challenge.session_id, challenge.expires_at_iso
        )));
    }

    let expected_hash = Sha256::digest(challenge.pairing_code.as_bytes());
    let provided_hash = hex_to_bytes(&ack.pairing_code_sha256).ok_or_else(|| {
        Error::PermissionDenied("OSI_PAIRING_MISMATCH: malformed pairingCodeSha256".into())
    })?;
    if !constant_time_eq(&expected_hash, &provided_hash) {
        return Err(Error::PermissionDenied(
            "OSI_PAIRING_MISMATCH: pairingCodeSha256 does not match challenge".into(),
        ));
    }

    Ok(VerifiedIosPairingSession {
        session_id: challenge.session_id.clone(),
        ws_url: challenge.ws_url.clone(),
        hmac_secret: challenge.hmac_secret_b64_url.clone(),
        device_name: ack.device_name.clone(),
        ios_app_version: ack.ios_app_version.clone(),
        pencil_generation: ack.pencil_generation,
        allowed_tools: challenge.allowed_tools.clone(),
        paired_at_iso: ack.accepted_at_iso.clone(),
        transport: validated_url.transport,
        strict_offline,
    })
}

// ============================================================================
// 6. Apple Pencil Stroke Validation & Sequence-Ordered Batching
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedStrokeMetrics {
    pub stroke_id: String,
    pub seq: u64,
    pub tool: IosPencilToolV2,
    pub point_count: usize,
    pub mean_pressure: f64,
    pub max_pressure: f64,
    pub mean_altitude_rad: f64,
    pub mean_tilt_deg: f64,
    pub norm_path_length: f64,
    pub norm_bounds: [f64; 4],
}

pub fn validate_pencil_stroke(
    stroke: &IosPencilStrokeV2,
    allowed_tools: Option<&[IosPencilToolV2]>,
) -> Result<ValidatedStrokeMetrics> {
    if stroke.kind != "ios.pencil_stroke.v2" {
        return Err(Error::InvalidArgument(format!(
            "OSI_INVALID_ENVELOPE: expected stroke kind \"ios.pencil_stroke.v2\", got {:?}",
            stroke.kind
        )));
    }
    if stroke.session_id.trim().is_empty() {
        return Err(Error::InvalidArgument("sessionId must be non-empty".into()));
    }
    if stroke.image_id.trim().is_empty() {
        return Err(Error::InvalidArgument("imageId must be non-empty".into()));
    }
    if stroke.stroke_id.trim().is_empty() {
        return Err(Error::InvalidArgument("strokeId must be non-empty".into()));
    }
    validate_sha256_hex(&stroke.image_sha256, "imageSha256")?;

    if let Some(tools) = allowed_tools {
        if !tools.contains(&stroke.tool) {
            return Err(Error::PermissionDenied(format!(
                "OSI_INVALID_ENVELOPE: pencil tool {:?} is not in allowedTools",
                stroke.tool
            )));
        }
    }

    if stroke.points.is_empty() {
        return Err(Error::InvalidArgument(
            "pencil stroke must contain at least one point".into(),
        ));
    }
    if stroke.points.len() > MAX_PENCIL_POINTS_PER_STROKE {
        return Err(Error::TooLarge(format!(
            "pencil stroke exceeds {MAX_PENCIL_POINTS_PER_STROKE} points"
        )));
    }

    let max_alt = FRAC_PI_2 + 1e-6;
    let max_az = 2.0 * PI + 1e-6;

    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut pressure_sum = 0.0;
    let mut max_pressure = 0.0f64;
    let mut altitude_sum = 0.0;
    let mut path_len = 0.0;

    for (idx, pt) in stroke.points.iter().enumerate() {
        if !pt.x_norm.is_finite() || !(0.0..=1.0).contains(&pt.x_norm) {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].xNorm must be finite in [0, 1], got {}",
                pt.x_norm
            )));
        }
        if !pt.y_norm.is_finite() || !(0.0..=1.0).contains(&pt.y_norm) {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].yNorm must be finite in [0, 1], got {}",
                pt.y_norm
            )));
        }
        if !pt.pressure.is_finite() || !(0.0..=1.0).contains(&pt.pressure) {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].pressure must be finite in [0, 1], got {}",
                pt.pressure
            )));
        }
        if !pt.altitude_rad.is_finite() || !(0.0..=max_alt).contains(&pt.altitude_rad) {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].altitudeRad must be finite in [0, pi/2], got {}",
                pt.altitude_rad
            )));
        }
        if !pt.azimuth_rad.is_finite() || !(0.0..=max_az).contains(&pt.azimuth_rad) {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].azimuthRad must be finite in [0, 2*pi], got {}",
                pt.azimuth_rad
            )));
        }
        if !pt.timestamp_ms.is_finite() || pt.timestamp_ms < 0.0 {
            return Err(Error::InvalidArgument(format!(
                "point[{idx}].timestampMs must be finite and >= 0, got {}",
                pt.timestamp_ms
            )));
        }

        min_x = min_x.min(pt.x_norm);
        min_y = min_y.min(pt.y_norm);
        max_x = max_x.max(pt.x_norm);
        max_y = max_y.max(pt.y_norm);
        pressure_sum += pt.pressure;
        max_pressure = max_pressure.max(pt.pressure);
        altitude_sum += pt.altitude_rad;
        if idx > 0 {
            let prev = &stroke.points[idx - 1];
            path_len += (pt.x_norm - prev.x_norm).hypot(pt.y_norm - prev.y_norm);
        }
    }

    let n = stroke.points.len() as f64;
    let mean_altitude_rad = altitude_sum / n;
    let mean_tilt_deg = ((FRAC_PI_2 - mean_altitude_rad) * 180.0 / PI).max(0.0);

    Ok(ValidatedStrokeMetrics {
        stroke_id: stroke.stroke_id.clone(),
        seq: stroke.seq,
        tool: stroke.tool,
        point_count: stroke.points.len(),
        mean_pressure: round_to(pressure_sum / n, 4),
        max_pressure: round_to(max_pressure, 4),
        mean_altitude_rad: round_to(mean_altitude_rad, 4),
        mean_tilt_deg: round_to(mean_tilt_deg, 2),
        norm_path_length: round_to(path_len, 6),
        norm_bounds: [
            round_to(min_x, 6),
            round_to(min_y, 6),
            round_to(max_x, 6),
            round_to(max_y, 6),
        ],
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PencilStrokeBatchInput {
    pub strokes: Vec<IosPencilStrokeV2>,
    #[serde(default)]
    pub expected_session_id: Option<String>,
    #[serde(default)]
    pub expected_image_sha256: Option<String>,
    #[serde(default)]
    pub allowed_tools: Option<Vec<IosPencilToolV2>>,
    #[serde(default)]
    pub last_accepted_seq: Option<u64>,
    #[serde(default)]
    pub hmac_secret: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PencilStrokeBatchResult {
    pub accepted_strokes: Vec<IosPencilStrokeV2>,
    pub dropped_stale_seqs: Vec<u64>,
    pub last_seq: Option<u64>,
    pub metrics: Vec<ValidatedStrokeMetrics>,
    pub signed_envelopes: Vec<OsiSignedEnvelopeV2>,
}

/// Validates a batch of Apple Pencil strokes, enforces session/image/tool whitelists and
/// monotonic sequence ordering (dropping stale `seq <= last_seq`), and optionally signs each
/// accepted stroke as an `osi-live-v2` HMAC-SHA256 envelope targeting `pixelogy`.
pub fn validate_and_batch_pencil_strokes(
    input: PencilStrokeBatchInput,
) -> Result<PencilStrokeBatchResult> {
    if let Some(ref exp_sha) = input.expected_image_sha256 {
        validate_sha256_hex(exp_sha, "expectedImageSha256")?;
    }
    if let Some(ref secret) = input.hmac_secret {
        if secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
            return Err(Error::InvalidArgument(format!(
                "OSI_WEAK_SECRET: hmacSecret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes"
            )));
        }
    }

    let mut current_seq = input.last_accepted_seq;
    let mut accepted_strokes = Vec::new();
    let mut dropped_stale_seqs = Vec::new();
    let mut metrics = Vec::new();
    let mut signed_envelopes = Vec::new();

    for stroke in input.strokes {
        let m = validate_pencil_stroke(&stroke, input.allowed_tools.as_deref())?;

        if let Some(ref exp_session) = input.expected_session_id {
            if &stroke.session_id != exp_session {
                return Err(Error::PermissionDenied(format!(
                    "OSI_PAIRING_MISMATCH: stroke sessionId {:?} does not match {exp_session:?}",
                    stroke.session_id
                )));
            }
        }
        if let Some(ref exp_sha) = input.expected_image_sha256 {
            if &stroke.image_sha256 != exp_sha {
                return Err(Error::InvalidArgument(format!(
                    "OSI_IMAGE_MISMATCH: stroke imageSha256 {} does not match {}",
                    stroke.image_sha256, exp_sha
                )));
            }
        }

        if let Some(last) = current_seq {
            if stroke.seq <= last {
                dropped_stale_seqs.push(stroke.seq);
                continue;
            }
        }

        current_seq = Some(stroke.seq);

        if let Some(ref secret) = input.hmac_secret {
            let env = sign_osi_envelope(
                SignOsiEnvelopeInput {
                    source_app: "openscienceinfra-ios".into(),
                    target_app: "pixelogy".into(),
                    payload: serde_json::to_value(&stroke)?,
                    envelope_id: None,
                    sent_at_iso: None,
                    nonce: None,
                    seq: Some(stroke.seq),
                },
                secret.as_bytes(),
            )?;
            signed_envelopes.push(env);
        }

        metrics.push(m);
        accepted_strokes.push(stroke);
    }

    Ok(PencilStrokeBatchResult {
        accepted_strokes,
        dropped_stale_seqs,
        last_seq: current_seq,
        metrics,
        signed_envelopes,
    })
}

// ============================================================================
// 7. Pure-Rust AR Bench Capture Geometry: Exact 4-Corner Planar Homography (DLT)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuadHomographyInput {
    /// Four image-space corner coordinates `[topLeft, topRight, bottomRight, bottomLeft]`.
    pub source_corners: [[f64; 2]; 4],
    pub output_width_px: u32,
    pub output_height_px: u32,
    #[serde(default)]
    pub physical_width_mm: Option<f64>,
    #[serde(default)]
    pub physical_height_mm: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuadHomographyResult {
    /// Row-major 3x3 homography mapping crooked source `(x, y)` -> rectified `(u, v)`.
    pub homography_src_to_dst: [f64; 9],
    /// Row-major 3x3 inverse homography mapping rectified `(u, v)` -> source `(x, y)`.
    pub homography_dst_to_src: [f64; 9],
    pub output_width_px: u32,
    pub output_height_px: u32,
    pub reprojection_rmse_px: f64,
    pub quad_area_px2: f64,
    pub aspect_ratio_src: f64,
    pub aspect_ratio_dst: f64,
    pub max_tilt_ratio: f64,
    pub condition_ok: bool,
    /// Physical pixel pitch in µm/px when physical dimensions are provided; `None` when uncalibrated.
    pub rectified_um_per_px: Option<f64>,
    /// `"measured"` when physical dimensions were provided, `"refused"` otherwise.
    pub calibration_status: String,
    pub warnings: Vec<String>,
}

fn mat3_mul(a: &[f64; 9], b: &[f64; 9]) -> [f64; 9] {
    let mut out = [0.0; 9];
    for r in 0..3 {
        for c in 0..3 {
            out[r * 3 + c] =
                a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
        }
    }
    out
}

fn mat3_inv(m: &[f64; 9]) -> Option<[f64; 9]> {
    let c00 = m[4] * m[8] - m[5] * m[7];
    let c01 = -(m[3] * m[8] - m[5] * m[6]);
    let c02 = m[3] * m[7] - m[4] * m[6];

    let c10 = -(m[1] * m[8] - m[2] * m[7]);
    let c11 = m[0] * m[8] - m[2] * m[6];
    let c12 = -(m[0] * m[7] - m[1] * m[6]);

    let c20 = m[1] * m[5] - m[2] * m[4];
    let c21 = -(m[0] * m[5] - m[2] * m[3]);
    let c22 = m[0] * m[4] - m[1] * m[3];

    let det = m[0] * c00 + m[1] * c01 + m[2] * c02;
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let inv_det = 1.0 / det;
    Some([
        c00 * inv_det,
        c10 * inv_det,
        c20 * inv_det,
        c01 * inv_det,
        c11 * inv_det,
        c21 * inv_det,
        c02 * inv_det,
        c12 * inv_det,
        c22 * inv_det,
    ])
}

fn normalize_mat3(mut m: [f64; 9]) -> [f64; 9] {
    if m[8].abs() > 1e-12 {
        let s = 1.0 / m[8];
        for v in &mut m {
            *v *= s;
        }
        m[8] = 1.0;
    } else {
        let norm = m.iter().map(|v| v * v).sum::<f64>().sqrt();
        if norm > 1e-12 {
            for v in &mut m {
                *v /= norm;
            }
        }
    }
    m
}

/// Applies a row-major 3x3 homography to a 2D point `(x, y)`.
pub fn project_point_homography(h: &[f64; 9], x: f64, y: f64) -> Option<[f64; 2]> {
    let w = h[6] * x + h[7] * y + h[8];
    if !w.is_finite() || w.abs() < 1e-12 {
        return None;
    }
    let u = (h[0] * x + h[1] * y + h[2]) / w;
    let v = (h[3] * x + h[4] * y + h[5]) / w;
    if u.is_finite() && v.is_finite() {
        Some([u, v])
    } else {
        None
    }
}

/// Hartley isotropic point normalization: translates centroid to origin and scales mean
/// Euclidean distance to `sqrt(2)` for numerically well-conditioned DLT.
fn hartley_normalize(pts: &[[f64; 2]; 4]) -> Option<([[f64; 2]; 4], [f64; 9], [f64; 9])> {
    let mx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) * 0.25;
    let my = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) * 0.25;
    let mean_dist = pts
        .iter()
        .map(|p| (p[0] - mx).hypot(p[1] - my))
        .sum::<f64>()
        * 0.25;
    if !mean_dist.is_finite() || mean_dist < 1e-9 {
        return None;
    }
    let s = std::f64::consts::SQRT_2 / mean_dist;
    let inv_s = mean_dist / std::f64::consts::SQRT_2;
    let t = [s, 0.0, -s * mx, 0.0, s, -s * my, 0.0, 0.0, 1.0];
    let t_inv = [inv_s, 0.0, mx, 0.0, inv_s, my, 0.0, 0.0, 1.0];
    let mut norm = [[0.0; 2]; 4];
    for i in 0..4 {
        norm[i] = [(pts[i][0] - mx) * s, (pts[i][1] - my) * s];
    }
    Some((norm, t, t_inv))
}

/// Solves an 8x8 linear system `A x = b` via Gaussian elimination with partial pivoting.
fn solve_8x8(mut a: [[f64; 8]; 8], mut b: [f64; 8]) -> Option<[f64; 8]> {
    for col in 0..8 {
        let mut pivot_row = col;
        let mut pivot_abs = a[col][col].abs();
        for (r, row) in a.iter().enumerate().skip(col + 1) {
            let val = row[col].abs();
            if val > pivot_abs {
                pivot_abs = val;
                pivot_row = r;
            }
        }
        if !pivot_abs.is_finite() || pivot_abs < 1e-12 {
            return None;
        }
        if pivot_row != col {
            a.swap(col, pivot_row);
            b.swap(col, pivot_row);
        }
        let diag = a[col][col];
        for r in (col + 1)..8 {
            let factor = a[r][col] / diag;
            a[r][col] = 0.0;
            for c in (col + 1)..8 {
                a[r][c] -= factor * a[col][c];
            }
            b[r] -= factor * b[col];
        }
    }

    let mut x = [0.0; 8];
    for r in (0..8).rev() {
        let mut sum = b[r];
        for c in (r + 1)..8 {
            sum -= a[r][c] * x[c];
        }
        let val = sum / a[r][r];
        if !val.is_finite() {
            return None;
        }
        x[r] = val;
    }
    Some(x)
}

/// Computes exact 4-corner planar homography (Hartley-normalized DLT + inverse) for
/// rectifying crooked gel, blot, Petri dish, or microplate bench captures.
pub fn rectify_quad_homography_params(input: QuadHomographyInput) -> Result<QuadHomographyResult> {
    if input.output_width_px == 0 || input.output_width_px > 32_768 {
        return Err(Error::InvalidArgument(format!(
            "outputWidthPx must be in 1..=32768, got {}",
            input.output_width_px
        )));
    }
    if input.output_height_px == 0 || input.output_height_px > 32_768 {
        return Err(Error::InvalidArgument(format!(
            "outputHeightPx must be in 1..=32768, got {}",
            input.output_height_px
        )));
    }
    for (idx, pt) in input.source_corners.iter().enumerate() {
        if !pt[0].is_finite() || !pt[1].is_finite() {
            return Err(Error::InvalidArgument(format!(
                "sourceCorners[{idx}] must have finite coordinates"
            )));
        }
    }

    let pts = input.source_corners;
    // Validate strict convexity (no concave quads, collinear triples, or self-intersecting bowties).
    let mut sign = 0.0f64;
    for i in 0..4 {
        let p0 = pts[i];
        let p1 = pts[(i + 1) % 4];
        let p2 = pts[(i + 2) % 4];
        let cross = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
        if !cross.is_finite() || cross.abs() < 1e-6 {
            return Err(Error::InvalidArgument(
                "sourceCorners are collinear or degenerate; a strictly convex quad is required"
                    .into(),
            ));
        }
        if sign == 0.0 {
            sign = cross.signum();
        } else if cross.signum() != sign {
            return Err(Error::InvalidArgument(
                "sourceCorners must form a strictly convex, non-self-intersecting quadrilateral"
                    .into(),
            ));
        }
    }

    // Shoelace area
    let mut area2 = 0.0;
    for i in 0..4 {
        let curr = pts[i];
        let next = pts[(i + 1) % 4];
        area2 += curr[0] * next[1] - next[0] * curr[1];
    }
    let quad_area_px2 = area2.abs() * 0.5;
    if quad_area_px2 < 4.0 {
        return Err(Error::InvalidArgument(format!(
            "source quad area ({quad_area_px2:.2} px^2) is too small to rectify reliably"
        )));
    }

    let w = f64::from(input.output_width_px);
    let h = f64::from(input.output_height_px);
    let dst = [[0.0, 0.0], [w, 0.0], [w, h], [0.0, h]];

    let (src_n, t_src, _t_src_inv) = hartley_normalize(&pts).ok_or_else(|| {
        Error::InvalidArgument("failed to normalize degenerate source corners".into())
    })?;
    let (dst_n, _t_dst, t_dst_inv) = hartley_normalize(&dst).ok_or_else(|| {
        Error::InvalidArgument("failed to normalize target rectangle".into())
    })?;

    let mut a = [[0.0f64; 8]; 8];
    let mut b = [0.0f64; 8];
    for i in 0..4 {
        let [x, y] = src_n[i];
        let [u, v] = dst_n[i];
        let r0 = i * 2;
        let r1 = r0 + 1;
        a[r0] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y];
        b[r0] = u;
        a[r1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y];
        b[r1] = v;
    }

    let sol = solve_8x8(a, b).ok_or_else(|| {
        Error::InvalidArgument(
            "singular 8x8 DLT system: source corners cannot define a planar homography".into(),
        )
    })?;
    let h_norm = [
        sol[0], sol[1], sol[2], sol[3], sol[4], sol[5], sol[6], sol[7], 1.0,
    ];
    let h_src_to_dst = normalize_mat3(mat3_mul(&mat3_mul(&t_dst_inv, &h_norm), &t_src));
    let h_dst_to_src = normalize_mat3(mat3_inv(&h_src_to_dst).ok_or_else(|| {
        Error::InvalidArgument("computed homography matrix is singular".into())
    })?);

    // Reprojection RMSE across all 4 corners
    let mut sq_err_sum = 0.0;
    for i in 0..4 {
        let proj = project_point_homography(&h_src_to_dst, pts[i][0], pts[i][1]).ok_or_else(
            || Error::InvalidArgument("homography projected corner to infinity".into()),
        )?;
        let dx = proj[0] - dst[i][0];
        let dy = proj[1] - dst[i][1];
        sq_err_sum += dx * dx + dy * dy;
    }
    let reprojection_rmse_px = (sq_err_sum * 0.25).sqrt();

    // Edge ratios & keystone perspective tilt diagnostics
    let d_top = (pts[1][0] - pts[0][0]).hypot(pts[1][1] - pts[0][1]);
    let d_right = (pts[2][0] - pts[1][0]).hypot(pts[2][1] - pts[1][1]);
    let d_bottom = (pts[2][0] - pts[3][0]).hypot(pts[2][1] - pts[3][1]);
    let d_left = (pts[3][0] - pts[0][0]).hypot(pts[3][1] - pts[0][1]);

    let mean_h = (d_top + d_bottom) * 0.5;
    let mean_v = (d_left + d_right) * 0.5;
    let aspect_ratio_src = if mean_v > 1e-9 { mean_h / mean_v } else { 0.0 };
    let aspect_ratio_dst = w / h;

    let horiz_tilt = d_top.max(d_bottom) / d_top.min(d_bottom).max(1e-9);
    let vert_tilt = d_left.max(d_right) / d_left.min(d_right).max(1e-9);
    let max_tilt_ratio = horiz_tilt.max(vert_tilt);

    let mut warnings = Vec::new();
    if max_tilt_ratio > 1.35 {
        warnings.push(format!(
            "Strong perspective tilt detected (edge ratio {max_tilt_ratio:.2}x); hold phone flatter above the bench to reduce resampling blur."
        ));
    }
    if aspect_ratio_src > 0.0 {
        let ar_diff = (aspect_ratio_src - aspect_ratio_dst).abs() / aspect_ratio_dst;
        if ar_diff > 0.20 {
            warnings.push(format!(
                "Target output aspect ratio ({aspect_ratio_dst:.2}) differs from captured quad ({aspect_ratio_src:.2}) by {:.0}%.",
                ar_diff * 100.0
            ));
        }
    }

    // Physical calibration (OSI v2 invariant: NEVER fabricate 1.0 um/px when dimensions absent)
    let rectified_um_per_px = match (input.physical_width_mm, input.physical_height_mm) {
        (Some(pw), Some(ph)) => {
            if !pw.is_finite() || pw <= 0.0 || !ph.is_finite() || ph <= 0.0 {
                return Err(Error::InvalidArgument(
                    "physicalWidthMm and physicalHeightMm must be finite positive numbers".into(),
                ));
            }
            let um_x = (pw * 1000.0) / w;
            let um_y = (ph * 1000.0) / h;
            let aniso = (um_x - um_y).abs() / um_x.max(um_y);
            if aniso > 0.05 {
                warnings.push(format!(
                    "Anisotropic pixel scale in rectified output (X={um_x:.2} um/px vs Y={um_y:.2} um/px); match outputWidthPx/outputHeightPx to physical aspect ratio."
                ));
            }
            Some(round_to((um_x + um_y) * 0.5, 4))
        }
        (Some(pw), None) => {
            if !pw.is_finite() || pw <= 0.0 {
                return Err(Error::InvalidArgument(
                    "physicalWidthMm must be a finite positive number".into(),
                ));
            }
            Some(round_to((pw * 1000.0) / w, 4))
        }
        (None, Some(ph)) => {
            if !ph.is_finite() || ph <= 0.0 {
                return Err(Error::InvalidArgument(
                    "physicalHeightMm must be a finite positive number".into(),
                ));
            }
            Some(round_to((ph * 1000.0) / h, 4))
        }
        (None, None) => None,
    };

    let calibration_status = if rectified_um_per_px.is_some() {
        "measured".to_string()
    } else {
        "refused".to_string()
    };
    let condition_ok = reprojection_rmse_px < 1e-3 && max_tilt_ratio < 3.0;

    Ok(QuadHomographyResult {
        homography_src_to_dst: h_src_to_dst,
        homography_dst_to_src: h_dst_to_src,
        output_width_px: input.output_width_px,
        output_height_px: input.output_height_px,
        reprojection_rmse_px,
        quad_area_px2: round_to(quad_area_px2, 2),
        aspect_ratio_src: round_to(aspect_ratio_src, 4),
        aspect_ratio_dst: round_to(aspect_ratio_dst, 4),
        max_tilt_ratio: round_to(max_tilt_ratio, 4),
        condition_ok,
        rectified_um_per_px,
        calibration_status,
        warnings,
    })
}

// ============================================================================
// 8. Pure-Rust AR Bench Capture Glare Pre-Flight & Physical Scale Calibration
// ============================================================================

/// Standard ANSI/SLAS 1-2004 96-well microplate physical reference spans (mm).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Plate96SpanAxis {
    /// Full plate outer length: 127.76 mm (ANSI/SLAS 1-2004).
    #[default]
    OuterLength,
    /// Full plate outer width: 85.48 mm (ANSI/SLAS 1-2004).
    OuterWidth,
    /// Well-center span across columns 1..12 (11 x 9.0 mm = 99.0 mm).
    #[serde(rename = "well_span_12_cols")]
    WellSpan12Cols,
    /// Well-center span across rows A..H (7 x 9.0 mm = 63.0 mm).
    #[serde(rename = "well_span_8_rows")]
    WellSpan8Rows,
    /// Adjacent well center-to-center pitch: 9.0 mm.
    WellPitch,
}

impl Plate96SpanAxis {
    pub fn physical_mm(self) -> f64 {
        match self {
            Self::OuterLength => 127.76,
            Self::OuterWidth => 85.48,
            Self::WellSpan12Cols => 99.0,
            Self::WellSpan8Rows => 63.0,
            Self::WellPitch => 9.0,
        }
    }
}

/// Physical bench standard used to calibrate `um_per_px` on iPhone/iPad captures.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CaptureCalibrationReference {
    #[serde(rename = "petri_dish_90mm", rename_all = "camelCase")]
    PetriDish90mm {
        measured_diameter_px: f64,
        /// Optional override if using a non-90mm dish (defaults to standard 90.0 mm).
        #[serde(default)]
        diameter_mm: Option<f64>,
    },
    #[serde(rename = "plate_96_well", rename_all = "camelCase")]
    Plate96Well {
        measured_span_px: f64,
        #[serde(default)]
        span_axis: Option<Plate96SpanAxis>,
    },
    #[serde(rename_all = "camelCase")]
    FiducialRuler {
        measured_span_px: f64,
        known_length_mm: f64,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePreflightInput {
    /// Sampled grayscale luma codes in `0..=(2^bitDepth - 1)`.
    #[serde(default)]
    pub luma_samples: Option<Vec<u16>>,
    /// Sensor / preview bit depth (`8`, `10`, `12`, `14`, or `16`; defaults to `8`).
    #[serde(default)]
    pub bit_depth: Option<u8>,
    /// Optional raw 8-bit RGBA frame bytes (base64) for direct glare + chroma inspection.
    #[serde(default)]
    pub rgba_base64: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    /// Glare fraction warning threshold in percent (default `2.0`).
    #[serde(default)]
    pub glare_warn_threshold_pct: Option<f64>,
    /// Hard sensor clipping warning threshold in percent (default `0.5`).
    #[serde(default)]
    pub clipped_warn_threshold_pct: Option<f64>,
    #[serde(default)]
    pub calibration_reference: Option<CaptureCalibrationReference>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CapturePreflightSeverity {
    Ok,
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePreflightResult {
    pub sample_count: usize,
    pub bit_depth: u8,
    pub glare_pct: f64,
    pub clipped_pct: f64,
    pub underexposed_pct: f64,
    pub mean_luma_norm: f64,
    pub p99_luma_norm: f64,
    pub dynamic_range_used: f64,
    pub glare_warning: bool,
    pub clipped_warning: bool,
    pub severity: CapturePreflightSeverity,
    pub warnings: Vec<String>,
    /// Physical calibration in µm/pixel (`None` when uncalibrated — NEVER fabricated).
    pub um_per_px: Option<f64>,
    pub mm_per_px: Option<f64>,
    pub px_per_mm: Option<f64>,
    /// `"measured"` when calibrated from a bench standard, `"refused"` when absent.
    pub calibration_status: String,
    pub calibration_source: String,
    pub reference_physical_mm: Option<f64>,
}

fn evaluate_calibration_reference(
    reference: Option<&CaptureCalibrationReference>,
) -> Result<(Option<f64>, &'static str, Option<f64>)> {
    let Some(r) = reference else {
        return Ok((None, "uncalibrated", None));
    };
    match r {
        CaptureCalibrationReference::PetriDish90mm {
            measured_diameter_px,
            diameter_mm,
        } => {
            let mm = diameter_mm.unwrap_or(90.0);
            if !measured_diameter_px.is_finite() || *measured_diameter_px <= 0.0 {
                return Err(Error::InvalidArgument(
                    "measuredDiameterPx must be a finite positive number".into(),
                ));
            }
            if !mm.is_finite() || mm <= 0.0 {
                return Err(Error::InvalidArgument(
                    "diameterMm must be a finite positive number".into(),
                ));
            }
            let um_per_px = (mm * 1000.0) / measured_diameter_px;
            Ok((Some(um_per_px), "petri_dish_90mm", Some(mm)))
        }
        CaptureCalibrationReference::Plate96Well {
            measured_span_px,
            span_axis,
        } => {
            if !measured_span_px.is_finite() || *measured_span_px <= 0.0 {
                return Err(Error::InvalidArgument(
                    "measuredSpanPx must be a finite positive number".into(),
                ));
            }
            let mm = span_axis.unwrap_or_default().physical_mm();
            let um_per_px = (mm * 1000.0) / measured_span_px;
            Ok((Some(um_per_px), "plate_96_well", Some(mm)))
        }
        CaptureCalibrationReference::FiducialRuler {
            measured_span_px,
            known_length_mm,
        } => {
            if !measured_span_px.is_finite() || *measured_span_px <= 0.0 {
                return Err(Error::InvalidArgument(
                    "measuredSpanPx must be a finite positive number".into(),
                ));
            }
            if !known_length_mm.is_finite() || *known_length_mm <= 0.0 {
                return Err(Error::InvalidArgument(
                    "knownLengthMm must be a finite positive number".into(),
                ));
            }
            let um_per_px = (known_length_mm * 1000.0) / measured_span_px;
            Ok((Some(um_per_px), "fiducial_ruler", Some(*known_length_mm)))
        }
    }
}

/// Evaluates specular glare, hard sensor clipping, dynamic range, and physical `um_per_px`
/// bench calibration (90 mm Petri dish / 96-well plate / fiducial ruler) prior to capture.
pub fn evaluate_capture_glare_and_scale(
    input: CapturePreflightInput,
) -> Result<CapturePreflightResult> {
    let glare_warn_pct = input.glare_warn_threshold_pct.unwrap_or(2.0);
    let clipped_warn_pct = input.clipped_warn_threshold_pct.unwrap_or(0.5);
    if !glare_warn_pct.is_finite() || !(0.0..=100.0).contains(&glare_warn_pct) {
        return Err(Error::InvalidArgument(
            "glareWarnThresholdPct must be in 0..=100".into(),
        ));
    }
    if !clipped_warn_pct.is_finite() || !(0.0..=100.0).contains(&clipped_warn_pct) {
        return Err(Error::InvalidArgument(
            "clippedWarnThresholdPct must be in 0..=100".into(),
        ));
    }

    let (sample_count, bit_depth, glare_count, clipped_count, under_count, mut luma_norms) =
        if let Some(ref b64) = input.rgba_base64 {
            if b64.len() > MAX_CAPTURE_RGBA_BYTES / 3 * 4 + 4 {
                return Err(Error::TooLarge(format!(
                    "rgbaBase64 exceeds {MAX_CAPTURE_RGBA_BYTES} bytes"
                )));
            }
            let raw = B64_STD.decode(b64.as_bytes())?;
            if raw.is_empty() || raw.len() % 4 != 0 {
                return Err(Error::InvalidArgument(
                    "rgbaBase64 must decode to a non-empty multiple of 4 bytes".into(),
                ));
            }
            let n_px = raw.len() / 4;
            if let (Some(w), Some(h)) = (input.width, input.height) {
                let expected = (w as usize).saturating_mul(h as usize);
                if expected != n_px {
                    return Err(Error::InvalidArgument(format!(
                        "rgba pixel count ({n_px}) does not match width*height ({expected})"
                    )));
                }
            }
            let mut glare = 0usize;
            let mut clipped = 0usize;
            let mut under = 0usize;
            let mut norms = Vec::with_capacity(n_px);
            for px in raw.chunks_exact(4) {
                let r = px[0];
                let g = px[1];
                let b = px[2];
                let max_c = r.max(g).max(b);
                let min_c = r.min(g).min(b);
                let chroma = max_c - min_c;
                // Rec.709 luma normalized to [0, 1]
                let luma = (0.2126 * f64::from(r)
                    + 0.7152 * f64::from(g)
                    + 0.0722 * f64::from(b))
                    / 255.0;
                norms.push(luma);
                let is_clipped = r == 255 || g == 255 || b == 255;
                // Specular glare: near-white low-chroma highlight OR triple-channel ceiling
                let is_glare = (luma >= 0.94 && chroma <= 18) || (r >= 254 && g >= 254 && b >= 254);
                if is_clipped {
                    clipped += 1;
                }
                if is_glare {
                    glare += 1;
                }
                if luma <= 0.02 {
                    under += 1;
                }
            }
            (n_px, 8u8, glare, clipped, under, norms)
        } else if let Some(ref samples) = input.luma_samples {
            if samples.is_empty() {
                return Err(Error::InvalidArgument(
                    "lumaSamples must contain at least one pixel sample".into(),
                ));
            }
            let depth = input.bit_depth.unwrap_or(8);
            if !matches!(depth, 8 | 10 | 12 | 14 | 16) {
                return Err(Error::InvalidArgument(format!(
                    "bitDepth must be one of 8, 10, 12, 14, 16; got {depth}"
                )));
            }
            let max_code = ((1u32 << depth) - 1) as u16;
            let max_code_f = f64::from(max_code);
            let glare_cutoff = (max_code_f * 0.96).ceil() as u16;
            let under_cutoff = (max_code_f * 0.02).floor() as u16;

            let mut glare = 0usize;
            let mut clipped = 0usize;
            let mut under = 0usize;
            let mut norms = Vec::with_capacity(samples.len());
            for &v in samples {
                let clamped = v.min(max_code);
                norms.push(f64::from(clamped) / max_code_f);
                if clamped >= max_code {
                    clipped += 1;
                }
                if clamped >= glare_cutoff {
                    glare += 1;
                }
                if clamped <= under_cutoff {
                    under += 1;
                }
            }
            (samples.len(), depth, glare, clipped, under, norms)
        } else {
            return Err(Error::InvalidArgument(
                "evaluate_capture_glare_and_scale requires either lumaSamples or rgbaBase64".into(),
            ));
        };

    let n_f = sample_count as f64;
    let glare_pct = round_to((glare_count as f64 / n_f) * 100.0, 3);
    let clipped_pct = round_to((clipped_count as f64 / n_f) * 100.0, 3);
    let underexposed_pct = round_to((under_count as f64 / n_f) * 100.0, 3);
    let mean_luma_norm = round_to(luma_norms.iter().sum::<f64>() / n_f, 4);

    luma_norms.sort_by(|a, b| a.total_cmp(b));
    let p01 = quantile_sorted(&luma_norms, 0.01);
    let p99 = quantile_sorted(&luma_norms, 0.99);
    let p99_luma_norm = round_to(p99, 4);
    let dynamic_range_used = round_to((p99 - p01).max(0.0), 4);

    let glare_warning = glare_pct >= glare_warn_pct;
    let clipped_warning = clipped_pct >= clipped_warn_pct;

    let mut warnings = Vec::new();
    if clipped_warning {
        warnings.push(format!(
            "Sensor saturation clipping detected ({clipped_pct:.2}% >= {clipped_warn_pct:.2}%): reduce exposure / lock AE lower before capturing quantitative gel or blot bands."
        ));
    }
    if glare_warning {
        warnings.push(format!(
            "Specular glare covers {glare_pct:.2}% of frame (>= {glare_warn_pct:.2}%): angle phone ~15 deg or diffuse overhead bench lights to clear lid/agarose reflection."
        ));
    }
    if underexposed_pct >= 80.0 {
        warnings.push(format!(
            "Frame is heavily underexposed ({underexposed_pct:.1}% near black floor): increase exposure time or illumination."
        ));
    }

    let severity = if clipped_pct >= 5.0 || glare_pct >= 10.0 {
        CapturePreflightSeverity::Block
    } else if glare_warning || clipped_warning || underexposed_pct >= 80.0 {
        CapturePreflightSeverity::Warn
    } else {
        CapturePreflightSeverity::Ok
    };

    let (um_opt, cal_source, ref_mm) =
        evaluate_calibration_reference(input.calibration_reference.as_ref())?;
    let (um_per_px, mm_per_px, px_per_mm, calibration_status) = match um_opt {
        Some(um) => (
            Some(round_to(um, 4)),
            Some(round_to(um / 1000.0, 6)),
            Some(round_to(1000.0 / um, 4)),
            "measured".to_string(),
        ),
        None => (None, None, None, "refused".to_string()),
    };

    Ok(CapturePreflightResult {
        sample_count,
        bit_depth,
        glare_pct,
        clipped_pct,
        underexposed_pct,
        mean_luma_norm,
        p99_luma_norm,
        dynamic_range_used,
        glare_warning,
        clipped_warning,
        severity,
        warnings,
        um_per_px,
        mm_per_px,
        px_per_mm,
        calibration_status,
        calibration_source: cal_source.to_string(),
        reference_physical_mm: ref_mm,
    })
}

fn quantile_sorted(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * q.clamp(0.0, 1.0)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn round_to(val: f64, decimals: i32) -> f64 {
    let scale = 10f64.powi(decimals);
    (val * scale).round() / scale
}

// ============================================================================
// 9. Unit & Contract Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_sha256_matches_rfc4231_official_vectors() {
        // RFC 4231 Test Case 1
        let key1 = [0x0bu8; 20];
        let mac1 = hmac_sha256_raw(&key1, b"Hi There");
        assert_eq!(
            bytes_to_hex(&mac1),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );

        // RFC 4231 Test Case 2
        let mac2 = hmac_sha256_raw(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            bytes_to_hex(&mac2),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // RFC 4231 Test Case 6 (key > 64-byte SHA-256 block size)
        let key6 = [0xaau8; 131];
        let mac6 = hmac_sha256_raw(&key6, b"Test Using Larger Than Block-Size Key - Hash Key First");
        assert_eq!(
            bytes_to_hex(&mac6),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn local_companion_url_policy_allows_lan_usb_and_blocks_all_cloud_hosts() {
        for (url, expected) in [
            ("ws://127.0.0.1:47881/osi-live-v2", LocalTransportKind::LoopbackUsb),
            ("wss://localhost:47881/osi-live-v2", LocalTransportKind::LoopbackUsb),
            ("ws://[::1]:47881/osi-live-v2", LocalTransportKind::LoopbackUsb),
            ("ws://192.168.1.42:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://10.0.0.15:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://172.16.4.9:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://169.254.12.3:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://lab-macbook.local:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://[fe80::1]:47881/osi-live-v2", LocalTransportKind::LocalLan),
            ("ws://[fd12:3456:789a::1]:47881/osi-live-v2", LocalTransportKind::LocalLan),
        ] {
            let v = validate_local_companion_url(url, true, true, true)
                .unwrap_or_else(|e| panic!("expected {url} allowed, got {e}"));
            assert_eq!(v.transport, expected, "{url}");
        }

        for bad in [
            "wss://cloud.pixelogy.io:47881/osi-live-v2",
            "ws://8.8.8.8:47881/osi-live-v2",
            "ws://172.32.0.1:47881/osi-live-v2",
            "ws://192.169.1.1:47881/osi-live-v2",
            "ws://0177.0.0.1:47881/osi-live-v2",
            "ws://2130706433:47881/osi-live-v2",
            "ws://127.1:47881/osi-live-v2",
            "ws://localhost.:47881/osi-live-v2",
            "ws://user:pass@127.0.0.1:47881/osi-live-v2",
            "ws://[::ffff:127.0.0.1]:47881/osi-live-v2",
            "ws://sub.lab.local:47881/osi-live-v2",
            "http://127.0.0.1:47881/osi-live-v2",
            "ws://127.0.0.1:0/osi-live-v2",
            "ws://127.0.0.1/osi-live-v2",
        ] {
            assert!(
                validate_local_companion_url(bad, true, true, false).is_err(),
                "must reject {bad} even when strict_offline=false"
            );
            assert!(
                validate_local_companion_url(bad, true, true, true).is_err(),
                "must reject {bad} when strict_offline=true"
            );
        }
    }

    #[test]
    fn qr_pairing_challenge_ack_round_trip_and_expiry_rejection() {
        let now = 1_760_000_000_000i64;
        let created = create_ios_pairing_challenge(
            CreateIosPairingChallengeInput {
                ws_url: Some("ws://192.168.1.25:47881/osi-live-v2".into()),
                ttl_ms: Some(60_000),
                now_ms: Some(now),
                ..Default::default()
            },
            true,
        )
        .unwrap();
        assert!(created.strict_offline);
        assert_eq!(created.transport, LocalTransportKind::LocalLan);
        assert!(created.qr_uri.starts_with(IOS_QR_URI_PREFIX));

        let decoded = decode_ios_pairing_qr_uri(&created.qr_uri, true).unwrap();
        assert_eq!(decoded, created.challenge);

        let ack = build_ios_pairing_ack(
            &decoded,
            "iPad Pro 13-inch".into(),
            "0.2.0".into(),
            IosPencilGenerationV2::ApplePencilPro,
            Some(format_iso_from_ms(now + 2_000).unwrap()),
        )
        .unwrap();

        let session = verify_ios_pairing_ack(&decoded, &ack, Some(now + 5_000), true).unwrap();
        assert_eq!(session.session_id, created.challenge.session_id);
        assert_eq!(session.hmac_secret, created.hmac_secret);
        assert!(session.strict_offline);

        // Expired challenge rejected
        let expired = verify_ios_pairing_ack(&decoded, &ack, Some(now + 60_001), true);
        assert!(expired.unwrap_err().to_string().contains("OSI_PAIRING_EXPIRED"));

        // Wrong pairingCodeSha256 rejected
        let mut bad_ack = ack.clone();
        bad_ack.pairing_code_sha256 = "0".repeat(64);
        let mismatch = verify_ios_pairing_ack(&decoded, &bad_ack, Some(now + 5_000), true);
        assert!(mismatch.unwrap_err().to_string().contains("OSI_PAIRING_MISMATCH"));
    }

    #[test]
    fn envelope_sign_verify_tamper_and_replay_protection() {
        let now = 1_760_000_000_000i64;
        let secret = b"super-secret-lab-pairing-key-32b";
        let payload = json!({
            "kind": "ios.pencil_stroke.v2",
            "sessionId": "ios_session_1234",
            "imageId": "img-01",
            "imageSha256": "a".repeat(64),
            "strokeId": "stroke-1",
            "seq": 1,
            "phase": "began",
            "tool": "sam2_box",
            "points": [{
                "xNorm": 0.25, "yNorm": 0.75, "pressure": 0.6,
                "altitudeRad": 1.1, "azimuthRad": 0.5, "timestampMs": 12.0
            }]
        });

        let env = sign_osi_envelope(
            SignOsiEnvelopeInput {
                source_app: "openscienceinfra-ios".into(),
                target_app: "pixelogy".into(),
                payload,
                envelope_id: Some("env_fixed_01".into()),
                sent_at_iso: Some(format_iso_from_ms(now).unwrap()),
                nonce: Some("AbCdEfGhIjKlMnOpQrStUv".into()),
                seq: Some(1),
            },
            secret,
        )
        .unwrap();

        let mut guard = OsiReplayGuard::default();
        let opts = VerifyOsiEnvelopeOptions {
            now_ms: Some(now + 1_000),
            expected_source_app: Some("openscienceinfra-ios".into()),
            expected_target_app: Some("pixelogy".into()),
            origin_url: Some("ws://127.0.0.1:47881/osi-live-v2".into()),
            ..Default::default()
        };

        // Tampered payload MUST fail and NOT poison replay guard
        let mut tampered = env.clone();
        tampered.payload["seq"] = json!(999);
        assert!(verify_osi_envelope(&tampered, secret, &opts, Some(&mut guard), true).is_err());
        assert_eq!(guard.len(), 0);

        // Authentic envelope succeeds once
        let verified = verify_osi_envelope(&env, secret, &opts, Some(&mut guard), true).unwrap();
        assert!(verified.valid);
        assert_eq!(guard.len(), 1);

        // Replay rejected
        let replay = verify_osi_envelope(&env, secret, &opts, Some(&mut guard), true);
        assert!(replay.unwrap_err().to_string().contains("OSI_REPLAY_DETECTED"));
    }

    #[test]
    fn pencil_stroke_batch_validates_all_six_tools_and_enforces_sequence_order() {
        let sha = "b".repeat(64);
        let secret = "lab-paired-hmac-secret-token-2027".to_string();
        let make_stroke = |seq: u64, tool: IosPencilToolV2| IosPencilStrokeV2 {
            kind: "ios.pencil_stroke.v2".into(),
            session_id: "ios_session_abc123".into(),
            image_id: "gel-01".into(),
            image_sha256: sha.clone(),
            stroke_id: format!("st-{seq}"),
            seq,
            phase: IosPencilPhaseV2::Moved,
            tool,
            label_class_id: Some(2),
            points: vec![
                IosPencilPointV2 {
                    x_norm: 0.1,
                    y_norm: 0.2,
                    pressure: 0.45,
                    altitude_rad: 1.0,
                    azimuth_rad: 0.3,
                    timestamp_ms: 10.0,
                },
                IosPencilPointV2 {
                    x_norm: 0.4,
                    y_norm: 0.6,
                    pressure: 0.85,
                    altitude_rad: 1.2,
                    azimuth_rad: 0.4,
                    timestamp_ms: 18.0,
                },
            ],
        };

        let batch = validate_and_batch_pencil_strokes(PencilStrokeBatchInput {
            strokes: vec![
                make_stroke(1, IosPencilToolV2::Sam2Box),
                make_stroke(2, IosPencilToolV2::Sam2Point),
                make_stroke(2, IosPencilToolV2::SplitKnife), // stale duplicate seq
                make_stroke(1, IosPencilToolV2::MergeLasso), // stale out-of-order seq
                make_stroke(3, IosPencilToolV2::SplitKnife),
                make_stroke(4, IosPencilToolV2::MergeLasso),
                make_stroke(5, IosPencilToolV2::NeuriteTrace),
                make_stroke(6, IosPencilToolV2::RoiPolygon),
            ],
            expected_session_id: Some("ios_session_abc123".into()),
            expected_image_sha256: Some(sha.clone()),
            allowed_tools: Some(IosPencilToolV2::ALL.to_vec()),
            last_accepted_seq: Some(0),
            hmac_secret: Some(secret.clone()),
        })
        .unwrap();

        assert_eq!(batch.accepted_strokes.len(), 6);
        assert_eq!(batch.dropped_stale_seqs, vec![2, 1]);
        assert_eq!(batch.last_seq, Some(6));
        assert_eq!(batch.signed_envelopes.len(), 6);
        assert!((batch.metrics[0].norm_path_length - 0.5).abs() < 1e-6);

        // Verify signed envelopes cleanly pass HMAC check
        let v = verify_osi_envelope(
            &batch.signed_envelopes[0],
            secret.as_bytes(),
            &VerifyOsiEnvelopeOptions::default(),
            None,
            true,
        )
        .unwrap();
        assert!(v.valid);

        // Out-of-range pressure rejected
        let mut bad = make_stroke(7, IosPencilToolV2::Sam2Box);
        bad.points[0].pressure = 1.5;
        assert!(validate_pencil_stroke(&bad, None).is_err());
    }

    #[test]
    fn rectify_quad_homography_solves_exact_perspective_warp_and_rejects_bowtie() {
        // Simulated crooked bench gel capture (trapezoidal keystone warp)
        let corners = [[120.0, 80.0], [880.0, 110.0], [960.0, 740.0], [60.0, 700.0]];
        let res = rectify_quad_homography_params(QuadHomographyInput {
            source_corners: corners,
            output_width_px: 1200,
            output_height_px: 800,
            physical_width_mm: Some(120.0),
            physical_height_mm: Some(80.0),
        })
        .unwrap();

        assert!(res.reprojection_rmse_px < 1e-8, "rmse={}", res.reprojection_rmse_px);
        assert!(res.condition_ok);
        assert_eq!(res.calibration_status, "measured");
        assert_eq!(res.rectified_um_per_px, Some(100.0));

        // Round-trip interior point through H and H_inv
        let p = [450.0, 390.0];
        let q = project_point_homography(&res.homography_src_to_dst, p[0], p[1]).unwrap();
        let back = project_point_homography(&res.homography_dst_to_src, q[0], q[1]).unwrap();
        assert!((back[0] - p[0]).abs() < 1e-7);
        assert!((back[1] - p[1]).abs() < 1e-7);

        // Missing physical size -> None / refused (OSI v2 invariant)
        let uncal = rectify_quad_homography_params(QuadHomographyInput {
            source_corners: corners,
            output_width_px: 1200,
            output_height_px: 800,
            physical_width_mm: None,
            physical_height_mm: None,
        })
        .unwrap();
        assert_eq!(uncal.rectified_um_per_px, None);
        assert_eq!(uncal.calibration_status, "refused");

        // Self-intersecting bowtie quad MUST be rejected
        let bowtie = [[0.0, 0.0], [100.0, 100.0], [100.0, 0.0], [0.0, 100.0]];
        assert!(rectify_quad_homography_params(QuadHomographyInput {
            source_corners: bowtie,
            output_width_px: 500,
            output_height_px: 500,
            physical_width_mm: None,
            physical_height_mm: None,
        })
        .is_err());
    }

    #[test]
    fn capture_glare_and_physical_scale_calibration_standards() {
        // 1. Clean capture + 90 mm Petri dish (measured 1800 px -> 50 um/px)
        let clean_samples = vec![120u16; 1000];
        let petri = evaluate_capture_glare_and_scale(CapturePreflightInput {
            luma_samples: Some(clean_samples),
            bit_depth: Some(8),
            calibration_reference: Some(CaptureCalibrationReference::PetriDish90mm {
                measured_diameter_px: 1800.0,
                diameter_mm: None,
            }),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(petri.severity, CapturePreflightSeverity::Ok);
        assert_eq!(petri.glare_pct, 0.0);
        assert_eq!(petri.clipped_pct, 0.0);
        assert_eq!(petri.um_per_px, Some(50.0));
        assert_eq!(petri.calibration_status, "measured");
        assert_eq!(petri.calibration_source, "petri_dish_90mm");

        // 2. Glare & hard clipping warning + 96-well plate (12-col well span = 99 mm over 990 px -> 100 um/px)
        let mut glare_samples = vec![100u16; 960];
        glare_samples.extend(vec![248u16; 30]); // 3% glare
        glare_samples.extend(vec![255u16; 10]); // 1% hard-clipped (also counts as glare -> 4% glare)
        let plate = evaluate_capture_glare_and_scale(CapturePreflightInput {
            luma_samples: Some(glare_samples),
            bit_depth: Some(8),
            calibration_reference: Some(CaptureCalibrationReference::Plate96Well {
                measured_span_px: 990.0,
                span_axis: Some(Plate96SpanAxis::WellSpan12Cols),
            }),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(plate.severity, CapturePreflightSeverity::Warn);
        assert!(plate.glare_warning);
        assert!(plate.clipped_warning);
        assert!((plate.glare_pct - 4.0).abs() < 1e-6);
        assert!((plate.clipped_pct - 1.0).abs() < 1e-6);
        assert_eq!(plate.um_per_px, Some(100.0));
        assert_eq!(plate.calibration_source, "plate_96_well");

        // 3. Fiducial ruler (20 mm over 800 px -> 25 um/px) with RGBA specular detection
        let mut rgba = Vec::with_capacity(100 * 4);
        for _ in 0..85 {
            rgba.extend_from_slice(&[90, 110, 100, 255]);
        }
        for _ in 0..15 {
            rgba.extend_from_slice(&[255, 255, 255, 255]); // 15% clipped specular glare -> Block
        }
        let ruler = evaluate_capture_glare_and_scale(CapturePreflightInput {
            rgba_base64: Some(B64_STD.encode(&rgba)),
            width: Some(10),
            height: Some(10),
            calibration_reference: Some(CaptureCalibrationReference::FiducialRuler {
                measured_span_px: 800.0,
                known_length_mm: 20.0,
            }),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(ruler.severity, CapturePreflightSeverity::Block);
        assert_eq!(ruler.um_per_px, Some(25.0));
        assert_eq!(ruler.calibration_source, "fiducial_ruler");

        // 4. Uncalibrated capture MUST stay None / refused
        let uncal = evaluate_capture_glare_and_scale(CapturePreflightInput {
            luma_samples: Some(vec![110; 200]),
            bit_depth: Some(8),
            calibration_reference: None,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(uncal.um_per_px, None);
        assert_eq!(uncal.calibration_status, "refused");
        assert_eq!(uncal.calibration_source, "uncalibrated");
    }

    #[test]
    fn serde_digit_boundary_enum_names_match_ts_wire_contract() {
        for (val, expected_json) in [
            (IosPencilGenerationV2::ApplePencil1, r#""apple_pencil_1""#),
            (IosPencilGenerationV2::ApplePencil2, r#""apple_pencil_2""#),
        ] {
            let encoded = serde_json::to_string(&val).unwrap();
            assert_eq!(encoded, expected_json);
            let decoded: IosPencilGenerationV2 = serde_json::from_str(expected_json).unwrap();
            assert_eq!(decoded, val);
        }

        for (val, expected_json) in [
            (Plate96SpanAxis::WellSpan12Cols, r#""well_span_12_cols""#),
            (Plate96SpanAxis::WellSpan8Rows, r#""well_span_8_rows""#),
        ] {
            let encoded = serde_json::to_string(&val).unwrap();
            assert_eq!(encoded, expected_json);
            let decoded: Plate96SpanAxis = serde_json::from_str(expected_json).unwrap();
            assert_eq!(decoded, val);
        }

        let petri_json = r#"{"kind":"petri_dish_90mm","measuredDiameterPx":1800.0}"#;
        let petri: CaptureCalibrationReference = serde_json::from_str(petri_json).unwrap();
        assert_eq!(
            serde_json::to_value(&petri).unwrap()["kind"],
            serde_json::json!("petri_dish_90mm")
        );

        let plate_json = r#"{"kind":"plate_96_well","measuredSpanPx":990.0,"spanAxis":"well_span_12_cols"}"#;
        let plate: CaptureCalibrationReference = serde_json::from_str(plate_json).unwrap();
        let plate_val = serde_json::to_value(&plate).unwrap();
        assert_eq!(plate_val["kind"], serde_json::json!("plate_96_well"));
        assert_eq!(plate_val["spanAxis"], serde_json::json!("well_span_12_cols"));
    }
}
