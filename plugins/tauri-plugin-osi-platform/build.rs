//! Build script for `tauri-plugin-osi-platform`.
//!
//! * Generates the ACL permission set (`allow-<command>` / `deny-<command>`) for all 20
//!   `plugin:osi-platform|*` commands from `STUDIO_CONTRACT.md` section 4.
//! * With `ios_path("ios")`, `tauri-plugin` compiles and links the Swift Package in `ios/`
//!   (product `tauri-plugin-osi-platform`) whenever the target OS is iOS.
//! * Adds the usage-description keys the native bridges need to the host's generated
//!   `Info.plist` (only when the Tauri CLI drives the build and only if the host has not
//!   already declared its own strings).

const COMMANDS: &[&str] = &[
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
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .try_build()
        .expect("failed to build tauri-plugin-osi-platform");

    #[cfg(target_os = "macos")]
    {
        if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
            tauri_plugin::mobile::update_info_plist(|plist| {
                let defaults: [(&str, &str); 2] = [
                    (
                        "NSCameraUsageDescription",
                        "Open Science Infra uses the camera to capture gels, blots and plates as lossless RAW/TIFF/PNG lab images.",
                    ),
                    (
                        "NSPhotoLibraryAddUsageDescription",
                        "Open Science Infra can save exported figures, images and videos to your photo library.",
                    ),
                ];
                for (key, value) in defaults {
                    if !plist.contains_key(key) {
                        plist.insert(key.into(), value.into());
                    }
                }
            })
            .expect("failed to update the host Info.plist");
        }
    }
}
