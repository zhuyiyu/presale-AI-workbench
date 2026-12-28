fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_desktop_mode",
                "check_sidecar_health",
                "restart_sidecar",
                "open_main_window",
                "send_desktop_notification",
                "set_widget_pinned",
                "set_widget_collapsed",
                "start_widget_drag",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
