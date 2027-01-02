//! Cross-file contract checks: the command list in build.rs, the invoke handler, the default
//! permission set, STUDIO_CONTRACT.md section 4, the Swift selectors and the bridge.ts JSON
//! shapes must all agree.

use std::{collections::BTreeSet, fs, path::Path};

use serde_json::json;

use crate::{models::*, native};

const MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");

fn read(rel: &str) -> String {
    fs::read_to_string(Path::new(MANIFEST_DIR).join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn quoted_in(src: &str, start: &str, end: &str) -> BTreeSet<String> {
    let begin = src
        .find(start)
        .unwrap_or_else(|| panic!("{start} not found"))
        + start.len();
    let body = &src[begin..];
    let body = &body[..body.find(end).unwrap()];
    body.split('"')
        .skip(1)
        .step_by(2)
        .map(str::to_string)
        .collect()
}

fn build_rs_commands() -> BTreeSet<String> {
    quoted_in(&read("build.rs"), "const COMMANDS: &[&str] = &[", "];")
}

#[test]
fn build_rs_lists_exactly_the_contract_commands() {
    let expected: BTreeSet<String> = [
        "get_system_info",
        "set_strict_offline",
        "pick_files",
        "pick_folder",
        "save_or_share_file",
        "vault_list",
        "vault_read_bytes",
        "vault_write_bytes",
        "write_clipboard_multi_uti",
        "capture_lab_image",
        "video_export_probe",
        "video_export_start",
        "video_export_push_frame",
        "video_export_finish",
        "video_export_cancel",
        "create_handoff",
        "consume_handoff",
        "list_handoffs",
        "trigger_haptic",
        "ensure_odr_pack",
        "live_v2_sign_envelope",
        "live_v2_verify_envelope",
        "create_ios_pairing_challenge",
        "verify_ios_pairing_ack",
        "validate_pencil_stroke_batch",
        "rectify_quad_homography_params",
        "evaluate_capture_glare_and_scale",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    assert_eq!(build_rs_commands(), expected);
}

#[test]
fn contract_section_4_matches_build_rs_when_available() {
    let path = Path::new(MANIFEST_DIR).join("../../STUDIO_CONTRACT.md");
    let Ok(contract) = fs::read_to_string(&path) else {
        eprintln!("STUDIO_CONTRACT.md not found next to the plugin; skipping");
        return;
    };
    let documented: BTreeSet<String> = contract
        .split("plugin:osi-platform\\|")
        .skip(1)
        .map(|rest| rest.split('`').next().unwrap().to_string())
        .collect();
    assert_eq!(documented, build_rs_commands());
}

#[test]
fn invoke_handler_registers_every_command() {
    let lib = read("src/lib.rs");
    let handler: BTreeSet<String> = {
        let start = lib.find("generate_handler![").unwrap();
        let body = &lib[start..lib[start..].find("])").unwrap() + start];
        body.split("commands::")
            .skip(1)
            .map(|s| s.split(',').next().unwrap().trim().to_string())
            .collect()
    };
    assert_eq!(handler, build_rs_commands());
}

#[test]
fn default_permission_excludes_strict_offline_and_union_with_hub_covers_all_commands() {
    let default_allowed = quoted_in(&read("permissions/default.toml"), "permissions = [", "]");
    assert!(
        !default_allowed.contains("allow-set-strict-offline"),
        "default studio permission set must NOT grant allow-set-strict-offline"
    );
    let hub_allowed = quoted_in(&read("permissions/hub.toml"), "permissions = [", "]");
    assert!(
        hub_allowed.contains("allow-set-strict-offline"),
        "hub permission set must grant allow-set-strict-offline"
    );
    let combined: BTreeSet<String> = default_allowed.union(&hub_allowed).cloned().collect();
    let expected: BTreeSet<String> = build_rs_commands()
        .iter()
        .map(|c| format!("allow-{}", c.replace('_', "-")))
        .collect();
    assert_eq!(combined, expected);
}

#[test]
fn every_native_command_has_a_swift_selector() {
    let swift = read("ios/Sources/OsiPlatformPlugin.swift");
    for name in native::cmd::ALL {
        let needle = format!("@objc public func {name}(_ invoke: Invoke)");
        assert!(swift.contains(&needle), "missing Swift selector: {needle}");
    }
    let init = "@_cdecl(\"init_plugin_osi_platform\")";
    assert!(swift.contains(init), "Swift must export {init}");
    for (native_event, _) in native::NATIVE_EVENTS {
        let trigger = format!("trigger(\"{native_event}\"");
        let found = fs::read_dir(Path::new(MANIFEST_DIR).join("ios/Sources"))
            .unwrap()
            .flatten()
            .any(|f| {
                fs::read_to_string(f.path())
                    .unwrap_or_default()
                    .contains(&trigger)
            });
        assert!(found, "no Swift source triggers {native_event}");
    }
}

#[test]
fn swift_package_product_matches_crate_name() {
    let pkg = read("ios/Package.swift");
    assert!(pkg.contains("name: \"tauri-plugin-osi-platform\""));
    assert!(pkg.contains("path: \"../.tauri/tauri-api\""));
    assert!(pkg.contains("type: .static"));
}

// --- bridge.ts wire shapes ------------------------------------------------------------------

#[test]
fn system_info_serializes_with_bridge_ts_keys() {
    let info = SystemInfo {
        device_class: "ipad".into(),
        os_version: "18.2".into(),
        memory_tier_mb: 8192,
        safe_area_insets: SafeAreaInsets {
            top: 24.0,
            right: 0.0,
            bottom: 20.0,
            left: 0.0,
        },
        vault_root: "/v".into(),
        strict_offline: true,
        apple_pencil_supported: true,
    };
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        json!({
            "deviceClass": "ipad", "osVersion": "18.2", "memoryTierMb": 8192,
            "safeAreaInsets": {"top": 24.0, "right": 0.0, "bottom": 20.0, "left": 0.0},
            "vaultRoot": "/v", "strictOffline": true, "applePencilSupported": true
        })
    );
}

#[test]
fn bridge_ts_requests_deserialize() {
    let input: CreateHandoffInput = serde_json::from_value(json!({
        "fromStudio": "pstash", "toStudio": "figsmith", "mimeType": "image/svg+xml",
        "label": "map", "fileName": "a.svg", "bytesBase64": "PHN2Zy8+"
    }))
    .unwrap();
    assert_eq!(input.metadata, None);

    let req: VideoExportStartRequest = serde_json::from_value(json!({
        "width": 1920, "height": 1080, "fps": 30, "format": "hevc", "suggestedName": "t"
    }))
    .unwrap();
    assert_eq!(req.format, VideoFormat::Hevc);
    assert_eq!(req.total_frames, None);
    for f in ["mp4", "hevc", "gif", "webp"] {
        assert!(serde_json::from_value::<VideoFormat>(json!(f)).is_ok());
    }
    assert!(serde_json::from_value::<VideoFormat>(json!("avi")).is_err());

    for s in [
        "light",
        "medium",
        "heavy",
        "selection",
        "success",
        "warning",
    ] {
        assert!(
            serde_json::from_value::<HapticStyle>(json!(s)).is_ok(),
            "{s}"
        );
    }

    let opts: LabImageCaptureOptions = serde_json::from_value(json!({
        "format": "dng", "lockExposure": true, "showAlignmentGrid": false, "label": "gel"
    }))
    .unwrap();
    assert_eq!(opts.format, Some(LabImageFormat::Dng));
    let empty: LabImageCaptureOptions = serde_json::from_value(json!({})).unwrap();
    assert_eq!(empty, LabImageCaptureOptions::default());

    let clip: MultiUtiClipboardPayload = serde_json::from_value(json!({
        "pdfBase64": "JVBERg==", "svgString": "<svg/>", "pngBase64": "iVBORw==",
        "plainText": "t", "customUti": "com.x.y", "customDataBase64": "e30="
    }))
    .unwrap();
    assert_eq!(clip.custom_uti.as_deref(), Some("com.x.y"));
}

#[test]
fn bridge_ts_responses_serialize() {
    let payload = HandoffPayload {
        schema_version: Some("osi-handoff-v2".into()),
        handoff_id: "id".into(),
        from_studio: "a".into(),
        to_studio: "b".into(),
        from_app: Some("a".into()),
        to_app: Some("b".into()),
        mime_type: "text/csv".into(),
        label: "l".into(),
        artifact_id: Some("01941234-5678-7abc-8def-0123456789ab".into()),
        file_name: "f.csv".into(),
        file_path: "/v/Handoff/id/payload/f.csv".into(),
        created_at_iso: "2026-12-22T00:00:00Z".into(),
        metadata: None,
        size_bytes: 1,
        consumed_at_iso: None,
        protocol: Some("osi-handoff-v2".into()),
        payload_contract: Some("osi.table/1".into()),
        raw_sha256: Some("a".repeat(64)),
        sha256: Some("a".repeat(64)),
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
    };
    let v = serde_json::to_value(&payload).unwrap();
    for key in [
        "handoffId",
        "fromStudio",
        "toStudio",
        "mimeType",
        "label",
        "fileName",
        "filePath",
        "createdAtIso",
    ] {
        assert!(v.get(key).is_some(), "missing {key}");
    }
    assert!(
        v.get("metadata").is_none(),
        "absent metadata is omitted, as in the TS optional"
    );

    assert_eq!(
        serde_json::to_value(VideoExportCapabilities::unavailable()).unwrap(),
        json!({"available": false, "backend": "unavailable",
               "encoders": {"h264": false, "hevc": false, "gif": false, "webp": false}})
    );
    assert_eq!(
        serde_json::to_value(OdrPackResult {
            tag: "t".into(),
            ready: false,
            mount_path: None
        })
        .unwrap(),
        json!({"tag": "t", "ready": false, "mountPath": null})
    );
    assert_eq!(
        serde_json::to_value(VideoExportFinishResult {
            path: "p".into(),
            size_bytes: 2,
            duration_sec: 1.5
        })
        .unwrap(),
        json!({"path": "p", "sizeBytes": 2, "durationSec": 1.5})
    );
    assert_eq!(
        serde_json::to_value(VaultReadResult {
            bytes_base64: "AA==".into(),
            size_bytes: 1
        })
        .unwrap(),
        json!({"bytesBase64": "AA==", "sizeBytes": 1})
    );
}

#[test]
fn native_wire_keys_match_swift_decodables() {
    // Keys the Swift `Decodable` structs in OsiPlatformPlugin.swift declare.
    let v = serde_json::to_value(native::VideoStartRequest {
        session_id: "s".into(),
        width: 2,
        height: 2,
        fps: 30.0,
        format: VideoFormat::Mp4,
        output_path: "/o".into(),
    })
    .unwrap();
    assert_eq!(
        v,
        json!({"sessionId": "s", "width": 2, "height": 2, "fps": 30.0, "format": "mp4", "outputPath": "/o"})
    );
    let v = serde_json::to_value(native::PickFilesRequest {
        extensions: vec!["gb".into()],
        multiple: true,
        staging_dir: "/s".into(),
    })
    .unwrap();
    assert_eq!(
        v,
        json!({"extensions": ["gb"], "multiple": true, "stagingDir": "/s"})
    );
    let staged: native::StagedFiles = serde_json::from_value(json!({
        "files": [{"path": "/s/a/x.gb", "name": "x.gb", "isDirectory": false}]
    }))
    .unwrap();
    assert_eq!(staged.files[0].name, "x.gb");
    let cap: native::CaptureResponse = serde_json::from_value(json!({"capture": null})).unwrap();
    assert!(cap.capture.is_none());
    let v = serde_json::to_value(native::OdrRequest {
        tag: "t".into(),
        allow_download: false,
    })
    .unwrap();
    assert_eq!(v, json!({"tag": "t", "allowDownload": false}));
}

#[test]
fn live_v2_wire_shapes_match_pixelogy_contract_1_to_1() {
    use crate::live_v2::*;

    // Exact Pixelogy `IosQrPairingChallengeV2` camelCase keys
    let created = create_ios_pairing_challenge(
        CreateIosPairingChallengeInput {
            session_id: Some("ios_contract_001".into()),
            ws_url: Some("ws://127.0.0.1:47881/osi-live-v2".into()),
            ttl_ms: Some(120_000),
            now_ms: Some(1_760_000_000_000),
            allowed_tools: None,
        },
        true,
    )
    .unwrap();
    let ch_val = serde_json::to_value(&created.challenge).unwrap();
    for key in [
        "kind",
        "protocol",
        "sessionId",
        "wsUrl",
        "pairingCode",
        "hmacSecretB64Url",
        "issuedAtIso",
        "expiresAtIso",
        "allowedTools",
    ] {
        assert!(ch_val.get(key).is_some(), "missing challenge key {key}");
    }
    assert_eq!(ch_val["kind"], "ios.qr_pairing_challenge.v2");
    assert_eq!(ch_val["protocol"], "osi-live-v2");
    assert_eq!(
        ch_val["allowedTools"],
        json!([
            "sam2_box",
            "sam2_point",
            "split_knife",
            "merge_lasso",
            "neurite_trace",
            "roi_polygon"
        ])
    );

    // Exact Pixelogy `IosQrPairingAckV2` deserialization
    let ack: IosQrPairingAckV2 = serde_json::from_value(json!({
        "kind": "ios.qr_pairing_ack.v2",
        "sessionId": "ios_contract_001",
        "deviceName": "iPad Pro 13",
        "iosAppVersion": "0.2.0",
        "pencilGeneration": "apple_pencil_pro",
        "pairingCodeSha256": crate::handoff::sha256_hex(created.challenge.pairing_code.as_bytes()),
        "acceptedAtIso": "2025-10-09T08:53:25.000Z"
    }))
    .unwrap();
    let verified = verify_ios_pairing_ack(
        &created.challenge,
        &ack,
        Some(1_760_000_005_000),
        true,
    )
    .unwrap();
    assert_eq!(verified.session_id, "ios_contract_001");

    // Exact Pixelogy `IosPencilStrokeV2` deserialization
    let stroke: IosPencilStrokeV2 = serde_json::from_value(json!({
        "kind": "ios.pencil_stroke.v2",
        "sessionId": "ios_contract_001",
        "imageId": "gel-img-1",
        "imageSha256": "c".repeat(64),
        "strokeId": "stroke-42",
        "seq": 3,
        "phase": "ended",
        "tool": "neurite_trace",
        "labelClassId": 4,
        "points": [{
            "xNorm": 0.5,
            "yNorm": 0.25,
            "pressure": 0.72,
            "altitudeRad": 1.15,
            "azimuthRad": 2.1,
            "timestampMs": 144.5
        }]
    }))
    .unwrap();
    let metrics = validate_pencil_stroke(&stroke, Some(&verified.allowed_tools)).unwrap();
    assert_eq!(metrics.tool, IosPencilToolV2::NeuriteTrace);
}
