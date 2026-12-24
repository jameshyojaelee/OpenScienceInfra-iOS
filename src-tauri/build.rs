fn main() {
    let app_manifest = tauri_build::AppManifest::new().commands(&[
        "osi_host_enabled_studios",
        "osi_host_drain_pending_open_files",
        "osi_host_open_studio_window",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(app_manifest))
        .expect("failed to run tauri-build");
}
