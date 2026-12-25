//! End-to-end desktop test through Tauri's mock IPC: proves the plugin initializes, every
//! command is routed as `plugin:osi-platform|<name>`, and bridge.ts's camelCase argument
//! names bind to the Rust parameters.
#![cfg(not(target_os = "ios"))]

use base64::Engine;
use serde_json::{json, Value};
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY},
    webview::InvokeRequest,
    Manager, WebviewWindowBuilder,
};

/// Mock contexts carry no plugin ACL manifests, so register this plugin's real permission
/// set (one `allow-<cmd>` per command + `permissions/default.toml`) and grant only
/// `osi-platform:default`: the test fails if the default set misses a command.
fn context_with_plugin_acl() -> tauri::Context<tauri::test::MockRuntime> {
    use std::collections::BTreeMap;
    use tauri::utils::acl::{manifest::Manifest, Permission, PermissionSet};
    let mut permissions = BTreeMap::new();
    for cmd in [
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
    ] {
        let id = format!("allow-{}", cmd.replace('_', "-"));
        let p: Permission =
            serde_json::from_value(json!({"identifier": id, "commands": {"allow": [cmd]}}))
                .unwrap();
        permissions.insert(id, p);
    }
    let default_toml: toml::Value = toml::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/permissions/default.toml"
        ))
        .unwrap(),
    )
    .unwrap();
    let default_perms = default_toml["default"]["permissions"].clone();
    let default: PermissionSet = serde_json::from_value(json!({
        "identifier": "default", "description": "default",
        "permissions": serde_json::to_value(default_perms).unwrap()
    }))
    .unwrap();
    let hub_toml: toml::Value = toml::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/permissions/hub.toml"
        ))
        .unwrap(),
    )
    .unwrap();
    let hub_perms = hub_toml["set"][0]["permissions"].clone();
    let hub_set: PermissionSet = serde_json::from_value(json!({
        "identifier": "hub", "description": "hub",
        "permissions": serde_json::to_value(hub_perms).unwrap()
    }))
    .unwrap();
    let manifest = Manifest {
        default_permission: Some(default),
        permissions,
        permission_sets: BTreeMap::from([("hub".to_string(), hub_set)]),
        global_scope_schema: None,
    };
    let mut ctx = mock_context(noop_assets());
    *ctx.runtime_authority_mut() = tauri::ipc::RuntimeAuthority::new(
        BTreeMap::from([("osi-platform".to_string(), manifest)]),
        Default::default(),
    );
    ctx
}

fn invoke<W: AsRef<tauri::Webview<tauri::test::MockRuntime>>>(
    webview: &W,
    cmd: &str,
    args: Value,
) -> Result<Value, Value> {
    let res = get_ipc_response(
        webview,
        InvokeRequest {
            cmd: format!("plugin:osi-platform|{cmd}"),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )?;
    Ok(match res {
        InvokeResponseBody::Json(s) => serde_json::from_str(&s).unwrap(),
        InvokeResponseBody::Raw(_) => panic!("unexpected raw response"),
    })
}

#[test]
fn commands_round_trip_through_ipc() {
    let vault = tempfile::tempdir().unwrap();
    std::env::set_var(
        tauri_plugin_osi_platform::VAULT_ROOT_ENV,
        vault.path().join("OSI-Vault"),
    );
    let app = mock_builder()
        .plugin(tauri_plugin_osi_platform::init())
        .build(context_with_plugin_acl())
        .expect("app builds with the plugin");
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("osi-test")
            .window("main")
            .permission("osi-platform:default")
            .permission("osi-platform:hub"),
    )
    .expect("capability resolves against the plugin manifest");
    let w = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let b64 = base64::engine::general_purpose::STANDARD;

    let info = invoke(&w, "get_system_info", json!({})).expect("get_system_info");
    assert_eq!(info["deviceClass"], "desktop");
    assert_eq!(info["strictOffline"], false);
    assert!(info["vaultRoot"].as_str().unwrap().ends_with("OSI-Vault"));

    assert_eq!(
        invoke(&w, "set_strict_offline", json!({"enabled": true})).unwrap(),
        json!(true)
    );
    assert_eq!(
        invoke(&w, "get_system_info", json!({})).unwrap()["strictOffline"],
        true
    );

    let written = invoke(
        &w,
        "vault_write_bytes",
        json!({"studioSlug": "pstash", "relativeName": "pUC19.gb", "bytesBase64": b64.encode("LOCUS")}),
    )
    .expect("vault_write_bytes");
    assert_eq!(written["name"], "pUC19.gb");
    let read = invoke(&w, "vault_read_bytes", json!({"path": written["path"]})).unwrap();
    assert_eq!(
        read,
        json!({"bytesBase64": b64.encode("LOCUS"), "sizeBytes": 5})
    );
    let listed = invoke(&w, "vault_list", json!({"studioSlug": "pstash"})).unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    let err = invoke(
        &w,
        "vault_write_bytes",
        json!({"studioSlug": "pstash", "relativeName": "../escape", "bytesBase64": ""}),
    )
    .unwrap_err();
    assert!(err.as_str().unwrap().contains("invalid path"), "{err}");

    let handoff = invoke(
        &w,
        "create_handoff",
        json!({"input": {"fromStudio": "pstash", "toStudio": "figsmith", "mimeType": "image/svg+xml",
                         "label": "map", "fileName": "map.svg", "bytesBase64": b64.encode("<svg><script>alert(1)</script><rect width=\"5\" height=\"5\"/></svg>"),
                         "metadata": {"k": 1}}}),
    )
    .expect("create_handoff");
    let id = handoff["handoffId"].as_str().unwrap();
    let inbox = invoke(&w, "list_handoffs", json!({"toStudio": "figsmith"})).unwrap();
    assert_eq!(inbox[0]["handoffId"], id);
    let consumed = invoke(&w, "consume_handoff", json!({"handoffId": id})).unwrap();
    let expected_sanitized = tauri_plugin_osi_platform::svg_firewall::sanitize_svg(
        b"<svg><script>alert(1)</script><rect width=\"5\" height=\"5\"/></svg>",
    )
    .unwrap()
    .clean;
    assert_eq!(consumed["bytesBase64"], b64.encode(&expected_sanitized));
    assert!(!expected_sanitized.contains("<script"));

    let caps = invoke(&w, "video_export_probe", json!({})).unwrap();
    assert_eq!(caps["available"], false);
    let err = invoke(
        &w,
        "video_export_start",
        json!({"request": {"width": 64, "height": 64, "fps": 30, "format": "mp4", "suggestedName": "t"}}),
    )
    .unwrap_err();
    assert!(err.as_str().unwrap().contains("not available"), "{err}");
    assert_eq!(
        invoke(&w, "video_export_cancel", json!({"sessionId": "nope"})).unwrap(),
        Value::Null
    );

    assert_eq!(
        invoke(&w, "trigger_haptic", json!({"style": "success"})).unwrap(),
        Value::Null
    );
    let odr = invoke(&w, "ensure_odr_pack", json!({"tag": "figsmith-icons-full"})).unwrap();
    assert_eq!(
        odr,
        json!({"tag": "figsmith-icons-full", "ready": false, "mountPath": null})
    );

    // Native-only commands answer honestly on desktop instead of faking results.
    for (cmd, args) in [
        (
            "pick_files",
            json!({"extensions": ["gb"], "multiple": true}),
        ),
        ("pick_folder", json!({"purpose": null})),
        ("capture_lab_image", json!({"options": {}})),
        (
            "write_clipboard_multi_uti",
            json!({"payload": {"plainText": "x"}}),
        ),
        (
            "save_or_share_file",
            json!({"suggestedName": "a.csv", "bytesBase64": b64.encode("a"), "mimeType": "text/csv", "anchorRect": null}),
        ),
    ] {
        let err = invoke(&w, cmd, args).unwrap_err();
        assert!(
            err.as_str()
                .unwrap()
                .contains("not available on this platform"),
            "{cmd}: {err}"
        );
    }

    // Studio webviews cannot impersonate another studio's Vault folder, spoof handoff source,
    // or toggle Strict Offline Mode (P0-OSI-4 & P0-OSI-5).
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("studio-test")
            .window("studio-flowcyto")
            .permission("osi-platform:default"),
    )
    .expect("studio capability resolves");
    let studio_win = WebviewWindowBuilder::new(
        &app,
        "studio-flowcyto",
        tauri::WebviewUrl::App("studios/flowcyto/index.html".into()),
    )
    .build()
    .unwrap();

    // Allowed: writing to own studio folder
    let own_write = invoke(
        &studio_win,
        "vault_write_bytes",
        json!({"studioSlug": "flowcyto", "relativeName": "run1.fcs", "bytesBase64": b64.encode("FCS")}),
    );
    assert!(own_write.is_ok(), "own write failed: {own_write:?}");

    // Denied: cross-studio vault write
    let cross_write = invoke(
        &studio_win,
        "vault_write_bytes",
        json!({"studioSlug": "pstash", "relativeName": "hijack.gb", "bytesBase64": b64.encode("BAD")}),
    )
    .unwrap_err();
    assert!(
        cross_write.as_str().unwrap().contains("permission denied"),
        "expected cross-studio denial, got: {cross_write}"
    );

    // Denied: handoff source spoofing
    let spoof_handoff = invoke(
        &studio_win,
        "create_handoff",
        json!({"input": {"fromStudio": "pstash", "toStudio": "figsmith", "mimeType": "text/csv",
                         "label": "spoof", "fileName": "spoof.csv", "bytesBase64": b64.encode("a,b")}}),
    )
    .unwrap_err();
    assert!(
        spoof_handoff.as_str().unwrap().contains("permission denied"),
        "expected handoff spoof denial, got: {spoof_handoff}"
    );

    // Denied: studio sub-app cannot call set_strict_offline (neither ACL nor runtime allows it)
    let studio_offline = invoke(&studio_win, "set_strict_offline", json!({"enabled": false}));
    assert!(
        studio_offline.is_err(),
        "studio must not be permitted to toggle Strict Offline Mode"
    );

    // Denied: cross-studio vault read, vault list, handoff consumption, and direct reviews write
    let cross_read = invoke(
        &studio_win,
        "vault_read_bytes",
        json!({"path": written["path"]}),
    )
    .unwrap_err();
    assert!(
        cross_read.as_str().unwrap().contains("permission denied"),
        "expected cross-studio read denial, got: {cross_read}"
    );
    let cross_list = invoke(&studio_win, "vault_list", json!({"studioSlug": "pstash"})).unwrap_err();
    assert!(
        cross_list.as_str().unwrap().contains("permission denied"),
        "expected cross-studio list denial, got: {cross_list}"
    );
    let cross_consume = invoke(&studio_win, "consume_handoff", json!({"handoffId": id})).unwrap_err();
    assert!(
        cross_consume.as_str().unwrap().contains("permission denied"),
        "expected cross-studio handoff consume denial, got: {cross_consume}"
    );
    let studio_reviews = invoke(
        &studio_win,
        "vault_write_bytes",
        json!({"studioSlug": "reviews", "relativeName": "a1/review.json", "bytesBase64": b64.encode("{}")}),
    )
    .unwrap_err();
    assert!(
        studio_reviews.as_str().unwrap().contains("permission denied"),
        "expected studio reviews write denial, got: {studio_reviews}"
    );

    // Hub Contact Sheet QC review write into `reviews` succeeds cleanly
    let hub_review = invoke(
        &w,
        "vault_write_bytes",
        json!({"studioSlug": "reviews", "relativeName": "a1/review.json", "bytesBase64": b64.encode("{\"decision\":\"approved\"}")}),
    )
    .expect("Hub must be permitted to persist Contact Sheet QC reviews");
    assert!(hub_review["path"].as_str().unwrap().contains("Reviews"));

    // CytoCount studio writes cleanly into CellCounts/
    let cyto_write = invoke(
        &w,
        "vault_write_bytes",
        json!({"studioSlug": "cytocount", "relativeName": "slide1.heic", "bytesBase64": b64.encode("HEIC")}),
    )
    .expect("cytocount vault write");
    assert!(cyto_write["path"].as_str().unwrap().contains("CellCounts"));

    // Studio get_system_info redacts host OS vault path to "OSI-Vault", and studio share sheet is
    // refused under Strict Offline Mode before hitting UIKit/desktop share backend.
    let studio_info = invoke(&studio_win, "get_system_info", json!({})).unwrap();
    assert_eq!(studio_info["vaultRoot"], "OSI-Vault");
    let studio_share_blocked = invoke(
        &studio_win,
        "save_or_share_file",
        json!({"suggestedName": "leak.csv", "bytesBase64": b64.encode("a"), "mimeType": "text/csv", "anchorRect": null}),
    )
    .unwrap_err();
    assert!(
        studio_share_blocked
            .as_str()
            .unwrap()
            .contains("permission denied"),
        "expected strict-offline studio share denial, got: {studio_share_blocked}"
    );

    // Hub `consume_handoff` above did NOT forge `receipts/figsmith.json`; raw `vault_read_bytes` on
    // `Handoff/<id>/payload/map.svg` is blocked even for `studio-figsmith`, while `consume_handoff`
    // by `studio-figsmith` succeeds and stamps `consumedAtIso`.
    assert!(consumed["payload"]["consumedAtIso"].is_null());
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("studio-figsmith-test")
            .window("studio-figsmith")
            .permission("osi-platform:default"),
    )
    .unwrap();
    let figsmith_win = WebviewWindowBuilder::new(
        &app,
        "studio-figsmith",
        tauri::WebviewUrl::App("studios/figsmith/index.html".into()),
    )
    .build()
    .unwrap();
    let raw_handoff_read = invoke(
        &figsmith_win,
        "vault_read_bytes",
        json!({"path": handoff["filePath"]}),
    )
    .unwrap_err();
    assert!(
        raw_handoff_read
            .as_str()
            .unwrap()
            .contains("permission denied"),
        "studio raw read of Handoff/<id>/payload/* must be denied: {raw_handoff_read}"
    );
    let fig_consumed = invoke(&figsmith_win, "consume_handoff", json!({"handoffId": id})).unwrap();
    assert!(fig_consumed["payload"]["consumedAtIso"].is_string());
}
