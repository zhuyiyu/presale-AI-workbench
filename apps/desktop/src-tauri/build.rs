fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_desktop_mode",
            "check_sidecar_health",
            "restart_sidecar",
            "open_main_window",
            "send_desktop_notification",
            "send_shutdown_reminder",
            "set_widget_visible",
            "get_widget_visible",
            "set_close_behavior",
            "get_close_behavior",
            "get_desktop_prefs",
            "confirm_desktop_close",
            "set_widget_pinned",
            "set_widget_collapsed",
            "start_widget_drag",
        ]),
    ))
    .expect("failed to run tauri-build");
}
