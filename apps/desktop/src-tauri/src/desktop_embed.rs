use tauri::WebviewWindow;

/// Keeps the widget as a standard top-level borderless transparent window on Windows.
/// Note: Reparenting a DirectComposition/WebView2 transparent window into `WorkerW` via
/// `SetParent` breaks visibility on Windows 11 24H2+ (build 26100 raised desktop), causing
/// the floating orb/card to render invisibly behind the wallpaper until detached.
/// Keeping it as a clean top-level `skipTaskbar` window guarantees immediate visibility and
/// crisp alpha-blended rounded corners across Windows 10 and Windows 11 22H2–24H2+.
#[cfg(target_os = "windows")]
pub fn attach_widget_to_desktop_layer(window: &WebviewWindow) -> bool {
    let _ = window.set_always_on_top(false);
    true
}

#[cfg(not(target_os = "windows"))]
pub fn attach_widget_to_desktop_layer(_window: &WebviewWindow) -> bool {
    false
}

/// Switches widget between always-on-top pinned mode and normal floating mode.
pub fn set_widget_pin_state(window: &WebviewWindow, pinned: bool) -> Result<(), String> {
    window
        .set_always_on_top(pinned)
        .map_err(|e| e.to_string())?;
    Ok(())
}
