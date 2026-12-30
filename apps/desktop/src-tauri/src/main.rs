#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_embed;
mod desktop_prefs;
#[cfg(feature = "standalone-sidecar")]
mod sidecar;

use std::collections::HashMap;
#[cfg(not(feature = "standalone-sidecar"))]
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use desktop_prefs::{
    close_decision, normalize_close_behavior, parse_confirm_close_action, CloseDecision,
    ConfirmCloseAction, DesktopPrefs, DesktopPrefsState, WidgetAction, CLOSE_BEHAVIOR_ASK,
    DESKTOP_CLOSE_REQUEST_EVENT, DESKTOP_SHUTDOWN_REMINDER_EVENT,
};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, Url, WebviewWindow,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
use tauri_plugin_notification::NotificationExt;

const WIDGET_COLLAPSED_W: f64 = 76.0;
const WIDGET_COLLAPSED_H: f64 = 76.0;
const WIDGET_EXPANDED_W: f64 = 384.0;
const WIDGET_EXPANDED_H: f64 = 584.0;
const WIDGET_EDGE_MARGIN: f64 = 12.0;

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
struct SingleInstanceGuard {
    #[cfg(target_os = "windows")]
    handle: isize,
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        if self.handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(
                    self.handle as windows_sys::Win32::Foundation::HANDLE,
                );
            }
        }
    }
}

#[cfg(target_os = "windows")]
struct SingleInstanceState(Mutex<Option<SingleInstanceGuard>>);

#[cfg(target_os = "windows")]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Ensures only one Personal Workbench instance runs per edition. If another
/// instance already owns the named mutex, restores/foregrounds its window and
/// returns `None` so the new process exits quietly.
#[cfg(target_os = "windows")]
fn acquire_single_instance_or_wake() -> Option<SingleInstanceGuard> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    #[cfg(feature = "standalone-sidecar")]
    const MUTEX_NAME: &str = r"Local\PersonalWorkbenchV3_Standalone";
    #[cfg(not(feature = "standalone-sidecar"))]
    const MUTEX_NAME: &str = r"Local\PersonalWorkbenchV3_Cloud";

    let wide_name = to_wide(MUTEX_NAME);
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, wide_name.as_ptr());
        if handle.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            CloseHandle(handle);
            // A second process must never restore the widget outside the pairing gate.
            {
                let wide_title = to_wide("个人工作台");
                let hwnd = FindWindowW(std::ptr::null(), wide_title.as_ptr());
                if !hwnd.is_null() {
                    ShowWindow(hwnd, SW_RESTORE);
                    let _ = SetForegroundWindow(hwnd);
                }
            }
            return None;
        }
        Some(SingleInstanceGuard {
            handle: handle as isize,
        })
    }
}

/// Registers the portable HKCU AppUserModelId entry so Windows toast
/// notifications work without an installer / Start Menu shortcut.
#[cfg(target_os = "windows")]
fn find_aumid_icon_path(app: &AppHandle) -> Option<String> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("icon.png"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("icon.png"));
        }
    }
    candidates
        .into_iter()
        .find(|path| path.exists())
        .map(|path| {
            let raw = path.to_string_lossy().to_string();
            if let Some(stripped) = raw.strip_prefix(r"\\?\") {
                stripped.to_string()
            } else {
                raw
            }
        })
}

#[cfg(target_os = "windows")]
fn ensure_windows_aumid_registered(app: &AppHandle) {
    use std::sync::Once;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    static REGISTER_ONCE: Once = Once::new();

    REGISTER_ONCE.call_once(|| {
        let config = app.config();
        let identifier = config.identifier.as_str();
        if identifier.is_empty() {
            return;
        }
        let product_name = config
            .product_name
            .clone()
            .unwrap_or_else(|| "Personal Workbench".to_string());

        let subkey = to_wide(&format!("Software\\Classes\\AppUserModelId\\{identifier}"));
        let mut hkey: HKEY = std::ptr::null_mut();
        let mut disposition: u32 = 0;
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                std::ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                std::ptr::null(),
                &mut hkey,
                &mut disposition,
            )
        };
        if status != 0 || hkey.is_null() {
            return;
        }

        let set_value = |name: &str, value: &str| {
            let wide_name = to_wide(name);
            let wide_value = to_wide(value);
            let byte_len = (wide_value.len() * std::mem::size_of::<u16>()) as u32;
            unsafe {
                RegSetValueExW(
                    hkey,
                    wide_name.as_ptr(),
                    0,
                    REG_SZ,
                    wide_value.as_ptr() as *const u8,
                    byte_len,
                );
            }
        };

        set_value("DisplayName", &product_name);
        if let Some(icon_path) = find_aumid_icon_path(app) {
            set_value("IconUri", &icon_path);
        }

        unsafe {
            RegCloseKey(hkey);
        }
    });
}

#[derive(Default)]
struct NotificationDedupeState {
    recent: Mutex<HashMap<String, Instant>>,
}

#[derive(Default)]
struct TrustedOriginsState {
    #[cfg(feature = "standalone-sidecar")]
    active_sidecar_origin: Mutex<Option<String>>,
    #[cfg(feature = "standalone-sidecar")]
    last_sidecar_origin: Mutex<Option<String>>,
    #[cfg(not(feature = "standalone-sidecar"))]
    paired_cloud_origin: Mutex<Option<String>>,
    #[cfg(not(feature = "standalone-sidecar"))]
    granted_cloud_origins: Mutex<HashSet<String>>,
    #[cfg(not(feature = "standalone-sidecar"))]
    revoked_cloud_origins: Mutex<HashSet<String>>,
    #[cfg(not(feature = "standalone-sidecar"))]
    main_shell_url: Mutex<Option<String>>,
}

#[cfg(feature = "standalone-sidecar")]
static SIDECAR_CAP_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(feature = "standalone-sidecar")]
fn register_sidecar_capability(app: &AppHandle, port: u16) -> Result<(), String> {
    let gen = SIDECAR_CAP_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut builder = tauri::ipc::CapabilityBuilder::new(format!("standalone-sidecar-{port}-{gen}"))
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .windows(["widget", "main"]);
    for perm in [
        "core:default",
        "core:event:allow-listen",
        "core:event:allow-unlisten",
        "allow-desktop-commands",
        "core:window:allow-show",
        "core:window:allow-hide",
        "core:window:allow-set-focus",
        "core:window:allow-set-size",
        "core:window:allow-start-dragging",
        "core:window:allow-set-position",
        "core:window:allow-set-always-on-top",
        "autostart:allow-enable",
        "autostart:allow-disable",
        "autostart:allow-is-enabled",
        "global-shortcut:allow-register",
        "global-shortcut:allow-unregister",
        "notification:default",
    ] {
        builder = builder.permission(perm);
    }
    app.add_capability(builder)
        .map_err(|e| format!("Failed to register sidecar capability: {e}"))
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
const CLOUD_PAIRING_CHANGED_EVENT: &str = "wb://pairing-changed";
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
static CLOUD_CAP_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
const CLOUD_REMOTE_ALLOW_PERMISSIONS: [&str; 3] = [
    "allow-cloud-thin-remote",
    "core:event:allow-listen",
    "core:event:allow-unlisten",
];
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
const CLOUD_REMOTE_DENY_PERMISSIONS: [&str; 3] = [
    "deny-cloud-thin-remote",
    "core:event:deny-listen",
    "core:event:deny-unlisten",
];

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn add_cloud_remote_capability(
    app: &AppHandle,
    prefix: &str,
    origin: &str,
    permissions: &[&str],
) -> Result<(), String> {
    let gen = CLOUD_CAP_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut builder = tauri::ipc::CapabilityBuilder::new(format!("{prefix}-{gen}"))
        .local(false)
        .remote(origin.to_string())
        .windows(["main"]);
    for perm in permissions {
        builder = builder.permission(*perm);
    }
    app.add_capability(builder)
        .map_err(|e| format!("Failed to register cloud capability: {e}"))
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn is_cloud_origin_revoked(app: &AppHandle, origin: &str) -> bool {
    app.try_state::<TrustedOriginsState>()
        .and_then(|state| {
            state
                .revoked_cloud_origins
                .lock()
                .ok()
                .map(|guard| guard.contains(origin))
        })
        .unwrap_or(false)
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn ensure_cloud_origin_capability(app: &AppHandle, origin: &str) -> Result<bool, String> {
    let state = app
        .try_state::<TrustedOriginsState>()
        .ok_or("Trusted origin state unavailable")?;
    if is_cloud_origin_revoked(app, origin) {
        return Ok(false);
    }
    {
        let granted = state
            .granted_cloud_origins
            .lock()
            .map_err(|_| "Cloud origin state lock poisoned")?;
        if granted.contains(origin) {
            return Ok(true);
        }
    }
    add_cloud_remote_capability(
        app,
        "cloud-thin-remote",
        origin,
        &CLOUD_REMOTE_ALLOW_PERMISSIONS,
    )?;
    let mut granted = state
        .granted_cloud_origins
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?;
    granted.insert(origin.to_string());
    Ok(true)
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn revoke_cloud_origin_capability(app: &AppHandle, origin: &str) -> Result<(), String> {
    let state = app
        .try_state::<TrustedOriginsState>()
        .ok_or("Trusted origin state unavailable")?;
    if is_cloud_origin_revoked(app, origin) {
        let mut granted = state
            .granted_cloud_origins
            .lock()
            .map_err(|_| "Cloud origin state lock poisoned")?;
        granted.remove(origin);
        return Ok(());
    }
    add_cloud_remote_capability(
        app,
        "cloud-thin-revoked",
        origin,
        &CLOUD_REMOTE_DENY_PERMISSIONS,
    )?;
    {
        let mut revoked = state
            .revoked_cloud_origins
            .lock()
            .map_err(|_| "Cloud origin state lock poisoned")?;
        revoked.insert(origin.to_string());
    }
    {
        let mut granted = state
            .granted_cloud_origins
            .lock()
            .map_err(|_| "Cloud origin state lock poisoned")?;
        granted.remove(origin);
    }
    Ok(())
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn collect_cloud_runtime_recovery_origins(
    paired_origin: Option<&str>,
    granted_origins: &[String],
    target_origin: &str,
) -> Vec<String> {
    let mut origins: Vec<String> = Vec::new();
    if let Some(paired) = paired_origin.map(str::trim).filter(|s| !s.is_empty()) {
        origins.push(paired.to_string());
    }
    for origin in granted_origins
        .iter()
        .map(|origin| origin.trim())
        .filter(|origin| !origin.is_empty())
    {
        origins.push(origin.to_string());
    }
    origins.push(target_origin.trim().to_string());
    origins.sort();
    origins.dedup();
    origins
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
#[derive(Debug, PartialEq, Eq)]
enum CloudRecoveryOutcome {
    Restarted,
    ExitUnconfirmed(String),
    Unavailable(String),
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn run_cloud_recovery<R, C, T, S, P>(
    origins: &[String],
    mut revoke: R,
    mut confirm_revoked: C,
    mut clear_trust: T,
    mut return_to_shell: S,
    mut restart: P,
) -> CloudRecoveryOutcome
where
    R: FnMut(&str) -> Result<(), String>,
    C: FnMut(&str) -> Result<(), String>,
    T: FnMut() -> Result<(), String>,
    S: FnMut() -> Result<(), String>,
    P: FnMut() -> Result<(), String>,
{
    for origin in origins {
        if let Err(e) = revoke(origin) {
            return CloudRecoveryOutcome::ExitUnconfirmed(format!(
                "撤销运行来源 {origin} 失败: {e}"
            ));
        }
        if let Err(e) = confirm_revoked(origin) {
            return CloudRecoveryOutcome::ExitUnconfirmed(format!(
                "无法确认运行来源 {origin} 已撤销: {e}"
            ));
        }
    }
    if let Err(e) = clear_trust() {
        return CloudRecoveryOutcome::ExitUnconfirmed(format!(
            "无法确认清除运行信任: {e}"
        ));
    }
    if let Err(e) = return_to_shell() {
        return CloudRecoveryOutcome::Unavailable(format!(
            "安全恢复失败，配对不可用，请重新配对: {e}"
        ));
    }
    match restart() {
        Ok(()) => CloudRecoveryOutcome::Restarted,
        Err(e) => CloudRecoveryOutcome::Unavailable(format!(
            "{e}（配对不可用，请重新配对）"
        )),
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn snapshot_cloud_recovery_origins(
    app: &AppHandle,
    target_origin: &str,
) -> Result<Vec<String>, String> {
    let state = app
        .try_state::<TrustedOriginsState>()
        .ok_or("Trusted origin state unavailable")?;
    let paired_origin = state
        .paired_cloud_origin
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?
        .clone();
    let granted_origins: Vec<String> = state
        .granted_cloud_origins
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?
        .iter()
        .cloned()
        .collect();
    Ok(collect_cloud_runtime_recovery_origins(
        paired_origin.as_deref(),
        &granted_origins,
        target_origin,
    ))
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn confirm_cloud_origin_revoked(app: &AppHandle, origin: &str) -> Result<(), String> {
    let state = app
        .try_state::<TrustedOriginsState>()
        .ok_or("Trusted origin state unavailable")?;
    let revoked = state
        .revoked_cloud_origins
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?
        .contains(origin);
    let granted = state
        .granted_cloud_origins
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?
        .contains(origin);
    if revoked && !granted {
        Ok(())
    } else {
        Err(format!("revoked={revoked}, granted={granted}"))
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn clear_cloud_runtime_trust(app: &AppHandle) -> Result<(), String> {
    let state = app
        .try_state::<TrustedOriginsState>()
        .ok_or("Trusted origin state unavailable")?;
    let mut paired_origin = state
        .paired_cloud_origin
        .lock()
        .map_err(|_| "Cloud origin state lock poisoned")?;
    *paired_origin = None;
    if paired_origin.is_none() {
        Ok(())
    } else {
        Err("运行信任仍指向已配对来源".to_string())
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn return_cloud_recovery_to_shell(app: &AppHandle) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    match main_shell_url(app) {
        Some(shell_url) => {
            if app.get_webview_window("main").is_none() {
                errors.push("主窗口不可用".to_string());
            } else if let Err(e) = navigate_main_to_url(app, &shell_url) {
                errors.push(format!("主窗返回本地壳失败: {e}"));
            }
        }
        None => errors.push("本地壳地址不可用".to_string()),
    }
    if let Some(widget) = app.get_webview_window("widget") {
        if let Err(e) = widget.hide() {
            errors.push(format!("隐藏悬浮窗失败: {e}"));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn recover_revoked_pairing_and_restart(
    app: &AppHandle,
    target_origin: &str,
) -> Result<(), String> {
    let origins = match snapshot_cloud_recovery_origins(app, target_origin) {
        Ok(origins) => origins,
        Err(e) => {
            eprintln!("[workbench-desktop] cloud pairing recovery cannot inspect runtime origins: {e}");
            app.exit(1);
            return Err(format!("无法确认当前运行来源，已退出应用: {e}"));
        }
    };
    let outcome = run_cloud_recovery(
        &origins,
        |origin| revoke_cloud_origin_capability(app, origin),
        |origin| confirm_cloud_origin_revoked(app, origin),
        || clear_cloud_runtime_trust(app),
        || return_cloud_recovery_to_shell(app),
        || restart_cloud_app(app),
    );
    match outcome {
        CloudRecoveryOutcome::Restarted => Ok(()),
        CloudRecoveryOutcome::ExitUnconfirmed(reason) => {
            eprintln!("[workbench-desktop] cloud pairing recovery cannot confirm revocation: {reason}");
            app.exit(1);
            Err(format!("无法确认撤销当前运行来源，已退出应用: {reason}"))
        }
        CloudRecoveryOutcome::Unavailable(reason) => Err(reason),
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn set_paired_cloud_origin(app: &AppHandle, origin: Option<String>) {
    if let Some(state) = app.try_state::<TrustedOriginsState>() {
        if let Ok(mut guard) = state.paired_cloud_origin.lock() {
            *guard = origin;
        }
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn current_paired_cloud_origin(app: &AppHandle) -> Option<String> {
    app.try_state::<TrustedOriginsState>()
        .and_then(|state| {
            state
                .paired_cloud_origin
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
        })
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn emit_widget_pairing_changed(app: &AppHandle) {
    if let Err(e) = app.emit_to("widget", CLOUD_PAIRING_CHANGED_EVENT, ()) {
        eprintln!("[workbench-desktop] failed to emit pairing change event: {e}");
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn navigate_main_to_url(app: &AppHandle, url: &Url) -> Result<(), String> {
    let Some(main) = app.get_webview_window("main") else {
        return Ok(());
    };
    main.navigate(url.clone()).map_err(|e| e.to_string())
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn navigate_main_to_origin(app: &AppHandle, origin: &str) -> Result<(), String> {
    let url = Url::parse(&format!("{origin}/")).map_err(|e| e.to_string())?;
    navigate_main_to_url(app, &url)
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn normalize_shell_root_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    if !is_shell_origin(&url) {
        return None;
    }
    url.join("/").ok()
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn default_main_shell_url(use_https_scheme: bool) -> Url {
    #[cfg(target_os = "windows")]
    let raw = if use_https_scheme {
        "https://tauri.localhost/"
    } else {
        "http://tauri.localhost/"
    };
    #[cfg(not(target_os = "windows"))]
    let raw = {
        let _ = use_https_scheme;
        "tauri://localhost/"
    };
    Url::parse(raw).expect("valid default shell URL")
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn resolve_main_shell_url(
    captured: Option<&str>,
    main_url: Option<&str>,
    widget_url: Option<&str>,
    use_https_scheme: bool,
) -> Url {
    captured
        .and_then(normalize_shell_root_url)
        .or_else(|| main_url.and_then(normalize_shell_root_url))
        .or_else(|| widget_url.and_then(normalize_shell_root_url))
        .unwrap_or_else(|| default_main_shell_url(use_https_scheme))
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn main_shell_url(app: &AppHandle) -> Option<Url> {
    let captured = app.try_state::<TrustedOriginsState>().and_then(|state| {
        state
            .main_shell_url
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    });
    let main_url = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .map(|u| u.to_string());
    let widget_url = app
        .get_webview_window("widget")
        .and_then(|w| w.url().ok())
        .map(|u| u.to_string());
    let use_https_scheme = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .map(|w| w.use_https_scheme)
        .unwrap_or(false);
    Some(resolve_main_shell_url(
        captured.as_deref(),
        main_url.as_deref(),
        widget_url.as_deref(),
        use_https_scheme,
    ))
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn read_pairing_raw() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        match pairing_entry()?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("读取系统凭据库失败: {e}")),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前平台不支持系统凭据库".to_string())
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn write_pairing_raw(raw: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        pairing_entry()?
            .set_password(raw)
            .map_err(|e| format!("写入系统凭据库失败: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = raw;
        Err("当前平台不支持系统凭据库".to_string())
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn delete_pairing_raw() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        match pairing_entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("清除系统凭据库失败: {e}")),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前平台不支持系统凭据库".to_string())
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn restore_pairing_raw(previous: &Option<String>) -> Result<(), String> {
    match previous {
        Some(raw) => write_pairing_raw(raw),
        None => delete_pairing_raw(),
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn restore_prefs_url(app: &AppHandle, url: Option<String>) -> Result<(), String> {
    app.try_state::<DesktopPrefsState>()
        .ok_or("桌面偏好状态未初始化")?
        .update(|p| p.paired_server_url = url)?;
    Ok(())
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn rollback_error(primary: String, prefs: Result<(), String>, cred: Result<(), String>) -> String {
    match (prefs, cred) {
        (Ok(()), Ok(())) => primary,
        (prefs_res, cred_res) => {
            let mut parts = vec![primary];
            if let Err(e) = prefs_res {
                parts.push(format!("回滚偏好失败: {e}"));
            }
            if let Err(e) = cred_res {
                parts.push(format!("回滚凭据失败: {e}"));
            }
            parts.join("；")
        }
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn restart_cloud_app(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let env = app.env();
        let path = tauri::process::current_binary(&env)
            .map_err(|e| format!("获取程序路径失败，未重启: {e}"))?;
        let args: Vec<std::ffi::OsString> = env.args_os.iter().skip(1).cloned().collect();
        // Release the single-instance mutex before spawning so the child can acquire it.
        if let Some(state) = app.try_state::<SingleInstanceState>() {
            if let Ok(mut guard) = state.0.lock() {
                guard.take();
            }
        }
        match std::process::Command::new(&path).args(&args).spawn() {
            Ok(_) => {
                app.exit(0);
                Ok(())
            }
            Err(e) => {
                let reacquired = acquire_single_instance_or_wake();
                let restored = reacquired.is_some();
                if let (Some(g), Some(state)) = (reacquired, app.try_state::<SingleInstanceState>()) {
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(g);
                    }
                }
                if restored {
                    Err(format!("重启启动新进程失败，当前实例继续运行: {e}"))
                } else {
                    Err(format!("重启启动新进程失败且单实例锁未能恢复: {e}"))
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("当前平台不支持自动重启".to_string())
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
#[derive(Debug, PartialEq, Eq)]
enum CloudStartupPlan {
    Unpaired,
    Restore { server_url: String, origin: String },
    Reset { reason: String },
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn plan_cloud_startup_restore(
    paired_url: Option<&str>,
    cred_read: &Result<Option<String>, String>,
) -> CloudStartupPlan {
    if paired_url.is_none() {
        return CloudStartupPlan::Unpaired;
    }
    match cred_read {
        Ok(raw) => match desktop_prefs::validate_cloud_pairing(paired_url, raw.as_deref()) {
            Ok((binding, origin)) => CloudStartupPlan::Restore {
                server_url: binding.server_url,
                origin,
            },
            Err(e) => CloudStartupPlan::Reset {
                reason: format!("启动配对校验失败: {e}"),
            },
        },
        Err(e) => CloudStartupPlan::Reset {
            reason: format!("启动凭据读取失败: {e}"),
        },
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn run_cloud_startup_restore<G, N, R>(
    plan: CloudStartupPlan,
    mut grant: G,
    mut navigate: N,
    mut reset: R,
) -> Result<(), String>
where
    G: FnMut(&str, &str) -> Result<(), String>,
    N: FnMut(&str) -> Result<(), String>,
    R: FnMut(&str) -> Result<(), String>,
{
    match plan {
        CloudStartupPlan::Unpaired => Ok(()),
        CloudStartupPlan::Reset { reason } => reset(&reason),
        CloudStartupPlan::Restore {
            server_url,
            origin,
        } => {
            let attempt = grant(&server_url, &origin).and_then(|_| navigate(&origin));
            match attempt {
                Ok(()) => Ok(()),
                Err(e) => reset(&format!("启动恢复未完成: {e}")),
            }
        }
    }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn restore_cloud_pairing_on_startup(app: &AppHandle) -> Result<(), String> {
    let prefs_state = app
        .try_state::<DesktopPrefsState>()
        .ok_or("桌面偏好状态未初始化")?;
    let prefs = prefs_state.snapshot();
    let plan = plan_cloud_startup_restore(prefs.paired_server_url.as_deref(), &read_pairing_raw());
    run_cloud_startup_restore(
        plan,
        |_, origin| {
            if !ensure_cloud_origin_capability(app, origin)? {
                return Err("配对来源权限已被拒绝，无法在当前进程恢复".to_string());
            }
            set_paired_cloud_origin(app, Some(origin.to_string()));
            Ok(())
        },
        |origin| navigate_main_to_origin(app, origin),
        |reason| {
            eprintln!("[workbench-desktop] cloud startup pairing recovery reset: {reason}");
            // Revoke any capability granted during this attempt before returning to shell.
            let origin = prefs
                .paired_server_url
                .as_deref()
                .and_then(|u| desktop_prefs::cloud_pairing_origin(u).ok());
            let mut errors: Vec<String> = Vec::new();
            if let Some(o) = origin.as_deref() {
                if let Err(e) = revoke_cloud_origin_capability(app, o) {
                    errors.push(format!("撤销恢复来源权限失败: {e}"));
                }
            }
            set_paired_cloud_origin(app, None);
            if let Err(e) = restore_prefs_url(app, None) {
                errors.push(format!("清空配对偏好失败: {e}"));
            }
            if let Err(e) = delete_pairing_raw() {
                errors.push(format!("清理配对凭据失败: {e}"));
            }
            if let Some(shell_url) = main_shell_url(app) {
                if let Err(e) = navigate_main_to_url(app, &shell_url) {
                    errors.push(format!("主窗返回配对引导失败: {e}"));
                }
            }
            apply_widget_window_visibility(app, prefs.widget_visible);
            emit_widget_pairing_changed(app);
            if errors.is_empty() {
                Ok(())
            } else {
                Err(format!(
                    "启动配对恢复失败（{reason}），且一致性清理未完成：{}",
                    errors.join("；")
                ))
            }
        },
    )
}

#[cfg(feature = "standalone-sidecar")]
struct SidecarState {
    handle: Mutex<Option<sidecar::SidecarHandle>>,
    shutting_down: std::sync::atomic::AtomicBool,
}

#[cfg(feature = "standalone-sidecar")]
impl Default for SidecarState {
    fn default() -> Self {
        Self {
            handle: Mutex::new(None),
            shutting_down: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

#[cfg(feature = "standalone-sidecar")]
fn url_origin(url: &Url) -> Option<String> {
    let scheme = url.scheme();
    let host = url.host_str()?;
    if host.is_empty() {
        return None;
    }
    match url.port() {
        Some(port) => Some(format!("{scheme}://{host}:{port}")),
        None => Some(format!("{scheme}://{host}")),
    }
}

fn is_shell_origin(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

#[cfg(feature = "standalone-sidecar")]
fn shutdown_sidecar_once(app: &AppHandle) {
    if let Some(state) = app.try_state::<SidecarState>() {
        state.shutting_down.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut guard) = state.handle.lock() {
            if let Some(handle) = guard.take() {
                handle.shutdown();
            }
        }
    }
    set_active_sidecar_origin(app, None);
}

#[cfg(not(feature = "standalone-sidecar"))]
fn shutdown_sidecar_once(_app: &AppHandle) {}

#[cfg(feature = "standalone-sidecar")]
fn navigate_windows_to_sidecar(
    app: &AppHandle,
    base_url: &str,
    only_if_origin_differs: Option<&str>,
) -> Result<(), String> {
    let mut errors = Vec::new();
    for (label, target) in [
        ("widget", format!("{base_url}/widget")),
        ("main", format!("{base_url}/")),
    ] {
        let url = match Url::parse(&target) {
            Ok(u) => u,
            Err(e) => {
                errors.push(format!("{label}: invalid URL {target}: {e}"));
                continue;
            }
        };
        let Some(win) = app.get_webview_window(label) else {
            errors.push(format!("{label}: window not found"));
            continue;
        };
        if let Some(expected_origin) = only_if_origin_differs {
            let current_origin = win.url().ok().and_then(|u| url_origin(&u));
            if current_origin.as_deref() == Some(expected_origin) {
                continue;
            }
        }
        if let Err(e) = win.navigate(url) {
            errors.push(format!("{label}: navigate failed: {e}"));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Failed to navigate windows to sidecar: {}",
            errors.join("; ")
        ))
    }
}

/// Resolves the active monitor work area in logical pixels plus its scale factor.
fn monitor_work_area_logical(win: &WebviewWindow) -> Option<(f64, f64, f64, f64, f64)> {
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())?;
    let wa = monitor.work_area();
    let scale = monitor.scale_factor().max(0.5);
    Some((
        wa.position.x as f64 / scale,
        wa.position.y as f64 / scale,
        wa.size.width as f64 / scale,
        wa.size.height as f64 / scale,
        scale,
    ))
}

/// Docks the floating widget along the right edge of the monitor work area.
fn dock_widget_right_edge(win: &WebviewWindow, w: f64, h: f64) {
    let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
    if let Some((wa_x, wa_y, wa_w, wa_h, _scale)) = monitor_work_area_logical(win) {
        let x = (wa_x + wa_w - w - WIDGET_EDGE_MARGIN).max(wa_x);
        let y = (wa_y + (wa_h - h) * 0.20).clamp(wa_y, (wa_y + wa_h - h).max(wa_y));
        let _ = win.set_position(Position::Logical(LogicalPosition::new(x, y)));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopModeInfo {
    mode: String,
    standalone_url: Option<String>,
    handshake_secret: Option<String>,
}

#[tauri::command]
fn get_desktop_mode(app: AppHandle, window: WebviewWindow) -> DesktopModeInfo {
    let label = window.label();
    let is_allowed_window = label == "main" || label == "widget";

    #[cfg(feature = "standalone-sidecar")]
    {
        if !is_allowed_window {
            return DesktopModeInfo {
                mode: "standalone-sidecar".to_string(),
                standalone_url: None,
                handshake_secret: None,
            };
        }
        let caller_origin = window.url().ok().and_then(|u| url_origin(&u));
        if let Some(state) = app.try_state::<SidecarState>() {
            if let Ok(guard) = state.handle.lock() {
                if let Some(handle) = guard.as_ref() {
                    let expected = handle.exact_origin();
                    if caller_origin.as_deref() == Some(expected.as_str()) {
                        return DesktopModeInfo {
                            mode: "standalone-sidecar".to_string(),
                            standalone_url: Some(handle.base_url()),
                            handshake_secret: Some(handle.handshake_secret().to_string()),
                        };
                    }
                }
            }
        }
        return DesktopModeInfo {
            mode: "standalone-sidecar".to_string(),
            standalone_url: None,
            handshake_secret: None,
        };
    }

    #[cfg(not(feature = "standalone-sidecar"))]
    {
        let _ = (app, is_allowed_window);
        DesktopModeInfo {
            mode: "cloud-thin".to_string(),
            standalone_url: None,
            handshake_secret: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarCheckResult {
    alive: bool,
    port: Option<u16>,
    pid: Option<u32>,
    job_bound: Option<bool>,
    shutting_down: bool,
}

#[cfg(feature = "standalone-sidecar")]
impl From<sidecar::SidecarHealthStatus> for SidecarCheckResult {
    fn from(s: sidecar::SidecarHealthStatus) -> Self {
        Self { alive: s.alive, port: Some(s.port), pid: Some(s.pid), job_bound: Some(s.job_bound), shutting_down: s.shutting_down }
    }
}

#[cfg(feature = "standalone-sidecar")]
fn set_active_sidecar_origin(app: &AppHandle, origin: Option<String>) {
    if let Some(origins) = app.try_state::<TrustedOriginsState>() {
        if let Ok(mut og) = origins.active_sidecar_origin.lock() {
            *og = origin.clone();
        }
        if let Some(active) = origin {
            if let Ok(mut lg) = origins.last_sidecar_origin.lock() {
                *lg = Some(active);
            }
        }
    }
}

#[cfg(feature = "standalone-sidecar")]
fn is_trusted_sidecar_caller(app: &AppHandle, window: &WebviewWindow) -> bool {
    let label = window.label();
    if label != "main" && label != "widget" {
        return false;
    }
    let Ok(url) = window.url() else {
        return false;
    };
    if is_shell_origin(&url) {
        return true;
    }
    let Some(origin) = url_origin(&url) else {
        return false;
    };
    let Some(origins) = app.try_state::<TrustedOriginsState>() else {
        return false;
    };
    let active = origins
        .active_sidecar_origin
        .lock()
        .ok()
        .and_then(|g| g.clone());
    if let Some(active_origin) = active {
        return active_origin == origin;
    }
    let last = origins
        .last_sidecar_origin
        .lock()
        .ok()
        .and_then(|g| g.clone());
    last.as_deref() == Some(origin.as_str())
}

#[tauri::command]
fn check_sidecar_health(app: AppHandle, window: WebviewWindow) -> SidecarCheckResult {
    #[cfg(feature = "standalone-sidecar")]
    {
        if !is_trusted_sidecar_caller(&app, &window) {
            return SidecarCheckResult { alive: false, port: None, pid: None, job_bound: None, shutting_down: false };
        }
        if let Some(state) = app.try_state::<SidecarState>() {
            let shutting_down = state.shutting_down.load(std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut guard) = state.handle.lock() {
                if let Some(handle) = guard.as_ref() {
                    let status = handle.health_status();
                    if !status.alive {
                        let _ = guard.take();
                        set_active_sidecar_origin(&app, None);
                    }
                    return status.into();
                }
            }
            return SidecarCheckResult { alive: false, port: None, pid: None, job_bound: None, shutting_down };
        }
    }
    #[cfg(not(feature = "standalone-sidecar"))]
    let _ = (app, window);
    SidecarCheckResult { alive: false, port: None, pid: None, job_bound: None, shutting_down: false }
}

#[tauri::command]
fn restart_sidecar(app: AppHandle, window: WebviewWindow) -> Result<SidecarCheckResult, String> {
    #[cfg(feature = "standalone-sidecar")]
    {
        if !is_trusted_sidecar_caller(&app, &window) {
            return Err("Untrusted caller origin".to_string());
        }
        let state = app.try_state::<SidecarState>().ok_or("Sidecar state unavailable")?;
        if state.shutting_down.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("Application is shutting down".to_string());
        }
        let mut guard = state.handle.lock().map_err(|_| "Sidecar state lock poisoned")?;
        if let Some(existing) = guard.as_ref() {
            let status = existing.health_status();
            if status.alive {
                let (base_url, origin) = (existing.base_url(), existing.exact_origin());
                drop(guard);
                navigate_windows_to_sidecar(&app, &base_url, Some(&origin))?;
                return Ok(status.into());
            }
        }
        if let Some(dead) = guard.take() {
            dead.shutdown();
        }
        set_active_sidecar_origin(&app, None);
        let handle = sidecar::spawn_embedded_sidecar(&app)?;
        let (base_url, origin, status) = (handle.base_url(), handle.exact_origin(), handle.health_status());
        if let Err(e) = register_sidecar_capability(&app, status.port) {
            handle.shutdown();
            return Err(e);
        }
        set_active_sidecar_origin(&app, Some(origin));
        *guard = Some(handle);
        drop(guard);
        navigate_windows_to_sidecar(&app, &base_url, None)?;
        return Ok(status.into());
    }
    #[cfg(not(feature = "standalone-sidecar"))]
    {
        let _ = (app, window);
        Err("Not supported in cloud-thin mode".to_string())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickLocalAgentResult { display_name: String }

#[tauri::command]
async fn pick_local_agent_program(app: AppHandle, window: WebviewWindow, driver_id: String) -> Result<Option<PickLocalAgentResult>, String> {
    #[cfg(feature = "standalone-sidecar")]
    {
        use tauri_plugin_dialog::DialogExt;
        if !is_trusted_sidecar_caller(&app, &window) { return Err("Untrusted caller origin".to_string()); }
        if !sidecar::is_allowed_cli_driver(&driver_id) { return Err("不支持的本机程序类型".to_string()); }
        let mut builder = app.dialog().file().set_parent(&window).set_title("选择本机程序");
        #[cfg(target_os = "windows")] { builder = builder.add_filter("可执行程序", &["exe", "cmd", "bat"]); }
        let Some(file_path) = builder.blocking_pick_file() else { return Ok(None); };
        let path = file_path.into_path().map_err(|_| "无法读取所选程序路径".to_string())?;
        let state = app.try_state::<SidecarState>().ok_or("本地服务不可用")?;
        let guard = state.handle.lock().map_err(|_| "本地服务状态锁异常")?;
        let handle = guard.as_ref().ok_or("本地服务尚未启动")?;
        Ok(Some(PickLocalAgentResult { display_name: handle.approve_local_agent_program(&driver_id, &path)? }))
    }
    #[cfg(not(feature = "standalone-sidecar"))]
    { let _ = (app, window, driver_id); Err("仅单机桌面版支持选择本机程序".to_string()) }
}

#[tauri::command]
fn clear_local_agent_program(app: AppHandle, window: WebviewWindow, driver_id: String) -> Result<(), String> {
    #[cfg(feature = "standalone-sidecar")]
    {
        if !is_trusted_sidecar_caller(&app, &window) { return Err("Untrusted caller origin".to_string()); }
        if !sidecar::is_allowed_cli_driver(&driver_id) { return Err("不支持的本机程序类型".to_string()); }
        let state = app.try_state::<SidecarState>().ok_or("本地服务不可用")?;
        let guard = state.handle.lock().map_err(|_| "本地服务状态锁异常")?;
        guard.as_ref().ok_or("本地服务尚未启动")?.clear_local_agent_program(&driver_id)
    }
    #[cfg(not(feature = "standalone-sidecar"))]
    { let _ = (app, window, driver_id); Err("仅单机桌面版支持移除本机程序".to_string()) }
}

#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
const PAIRING_CRED_SERVICE: &str = "com.personalworkbench.desktop.pairing";
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
const PAIRING_CRED_ACCOUNT: &str = "cloud-thin-pairing";
#[cfg(not(feature = "standalone-sidecar"))]
fn canonical_url_origin(url: &Url) -> Option<String> {
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        None
    } else {
        Some(origin)
    }
}
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn ensure_shell_caller(window: &WebviewWindow) -> Result<(), String> {
    let ok = (window.label() == "main" || window.label() == "widget") && window.url().ok().map(|u| is_shell_origin(&u)).unwrap_or(false);
    if ok { Ok(()) } else { Err("仅桌面壳页面可访问配对凭据".to_string()) }
}
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn is_trusted_cloud_caller(app: &AppHandle, window: &WebviewWindow) -> bool {
    let label = window.label();
    if label != "main" && label != "widget" {
        return false;
    }
    let Ok(url) = window.url() else {
        return false;
    };
    if is_shell_origin(&url) {
        return true;
    }
    let Some(origin) = canonical_url_origin(&url) else {
        return false;
    };
    current_paired_cloud_origin(app).as_deref() == Some(origin.as_str())
}
fn ensure_trusted_cloud_caller(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    {
        if !is_trusted_cloud_caller(app, window) {
            return Err("Untrusted caller origin".to_string());
        }
    }
    #[cfg(any(feature = "standalone-sidecar", not(feature = "cloud-thin")))]
    { let _ = (app, window); }
    Ok(())
}
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar"), target_os = "windows"))]
fn pairing_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(PAIRING_CRED_SERVICE, PAIRING_CRED_ACCOUNT).map_err(|e| format!("初始化系统凭据库失败: {e}"))
}
#[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
fn persisted_cloud_origin(address: Option<&str>, raw: Option<&str>) -> Option<String> {
    desktop_prefs::validate_cloud_pairing(address, raw).ok().map(|(_, origin)| origin)
}

#[tauri::command]
fn save_pairing_token(window: WebviewWindow, server_url: String, token: String) -> Result<bool, String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    {
        let app = window.app_handle().clone();
        ensure_shell_caller(&window)?;
        let (trimmed_url, trimmed_token) = (server_url.trim(), token.trim());
        let (binding, target_origin) =
            desktop_prefs::validate_cloud_pairing(Some(trimmed_url), Some(trimmed_token))?;
        let prefs_state = app
            .try_state::<DesktopPrefsState>()
            .ok_or("桌面偏好状态未初始化")?;
        let previous = prefs_state.snapshot();
        let previous_url = previous.paired_server_url.clone();
        let previous_raw = read_pairing_raw()?;
        let previous_origin = current_paired_cloud_origin(&app)
            .or_else(|| persisted_cloud_origin(previous_url.as_deref(), previous_raw.as_deref()));

        if let Err(e) = write_pairing_raw(trimmed_token) {
            return Err(e);
        }
        let saved = match prefs_state.update(|p| p.paired_server_url = Some(binding.server_url.clone())) {
            Ok(saved) => saved,
            Err(e) => {
                let rollback = restore_pairing_raw(&previous_raw);
                return Err(rollback_error(e, Ok(()), rollback));
            }
        };
        if is_cloud_origin_revoked(&app, &target_origin) {
            // Keyring and prefs are persisted, but this origin stays denied in the current
            // process and navigation/capabilities stay unchanged. The frontend persists
            // localStorage address + pairing version first, then calls restart_for_pairing.
            return Ok(true);
        }
        if let Err(e) = ensure_cloud_origin_capability(&app, &target_origin) {
            let rb_prefs = restore_prefs_url(&app, previous_url);
            let rb_cred = restore_pairing_raw(&previous_raw);
            return Err(rollback_error(e, rb_prefs, rb_cred));
        }
        if let Some(old_origin) = previous_origin.as_deref() {
            if old_origin != target_origin {
                if let Err(e) = revoke_cloud_origin_capability(&app, old_origin) {
                    let deny_new = revoke_cloud_origin_capability(&app, &target_origin);
                    let rb_prefs = restore_prefs_url(&app, previous_url);
                    let rb_cred = restore_pairing_raw(&previous_raw);
                    let mut primary = e;
                    if let Err(deny_err) = deny_new {
                        primary = format!("{primary}；撤销新来源失败: {deny_err}");
                    }
                    return Err(rollback_error(primary, rb_prefs, rb_cred));
                }
            }
        }
        set_paired_cloud_origin(&app, Some(target_origin.clone()));
        apply_widget_window_visibility(&app, saved.widget_visible);
        if window.label() == "widget" {
            if let Err(e) = navigate_main_to_origin(&app, &target_origin) {
                eprintln!("[workbench-desktop] failed to navigate main after pairing: {e}");
            }
        }
        Ok(false)
    }
    #[cfg(any(feature = "standalone-sidecar", not(feature = "cloud-thin")))]
    { let _ = (window, server_url, token); Err("仅云端轻壳模式支持配对凭据库".to_string()) }
}

#[tauri::command]
fn restart_for_pairing(window: WebviewWindow, recovery: Option<bool>) -> Result<(), String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    {
        ensure_shell_caller(&window)?;
        let app = window.app_handle().clone();
        let prefs = app
            .try_state::<DesktopPrefsState>()
            .ok_or("桌面偏好状态未初始化")?
            .snapshot();
        let raw = read_pairing_raw()?;
        let (_, target_origin) =
            desktop_prefs::validate_cloud_pairing(prefs.paired_server_url.as_deref(), raw.as_deref())
                .map_err(|e| format!("配对凭据与地址未一致持久化，拒绝重启: {e}"))?;
        if recovery == Some(true) {
            return recover_revoked_pairing_and_restart(&app, &target_origin);
        }
        restart_cloud_app(&app)
    }
    #[cfg(any(feature = "standalone-sidecar", not(feature = "cloud-thin")))]
    { let _ = (window, recovery); Err("仅云端轻壳模式支持配对重启".to_string()) }
}

#[tauri::command]
fn load_pairing_token(window: WebviewWindow) -> Result<Option<String>, String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    {
        ensure_shell_caller(&window)?;
        read_pairing_raw()
    }
    #[cfg(any(feature = "standalone-sidecar", not(feature = "cloud-thin")))]
    { let _ = window; Err("仅云端轻壳模式支持配对凭据库".to_string()) }
}

#[tauri::command]
fn clear_pairing_token(window: WebviewWindow) -> Result<(), String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    {
        let app = window.app_handle().clone();
        ensure_shell_caller(&window)?;
        let prefs_state = app
            .try_state::<DesktopPrefsState>()
            .ok_or("桌面偏好状态未初始化")?;
        let previous = prefs_state.snapshot();
        let previous_url = previous.paired_server_url.clone();
        let previous_raw = read_pairing_raw()?;
        let previous_origin = current_paired_cloud_origin(&app)
            .or_else(|| persisted_cloud_origin(previous_url.as_deref(), previous_raw.as_deref()));

        if let Err(e) = delete_pairing_raw() {
            return Err(e);
        }
        if let Err(e) = prefs_state.update(|p| p.paired_server_url = None) {
            let rollback = restore_pairing_raw(&previous_raw);
            return Err(rollback_error(e, Ok(()), rollback));
        }
        if let Some(origin) = previous_origin.as_deref() {
            if let Err(e) = revoke_cloud_origin_capability(&app, origin) {
                let rb_prefs = restore_prefs_url(&app, previous_url);
                let rb_cred = restore_pairing_raw(&previous_raw);
                return Err(rollback_error(e, rb_prefs, rb_cred));
            }
        }
        set_paired_cloud_origin(&app, None);
        apply_widget_window_visibility(&app, false);
        if window.label() == "main" {
            emit_widget_pairing_changed(&app);
        }
        if let Some(shell_url) = main_shell_url(&app) {
            if let Err(e) = navigate_main_to_url(&app, &shell_url) {
                eprintln!("[workbench-desktop] failed to navigate main to shell after unpair: {e}");
            }
        }
        Ok(())
    }
    #[cfg(any(feature = "standalone-sidecar", not(feature = "cloud-thin")))]
    { let _ = window; Err("仅云端轻壳模式支持配对凭据库".to_string()) }
}

#[tauri::command]
fn open_main_window(app: AppHandle, window: WebviewWindow, server_url: Option<String>) -> Result<(), String> {
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    ensure_shell_caller(&window)?;
    #[cfg(not(all(feature = "cloud-thin", not(feature = "standalone-sidecar"))))]
    let _ = &window;
    let result = open_main_window_impl(&app, server_url);
    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    if result.is_ok() && window.label() == "main" {
        emit_widget_pairing_changed(&app);
    }
    result
}

fn open_main_window_impl(app: &AppHandle, server_url: Option<String>) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        return Ok(());
    };

    #[cfg(feature = "standalone-sidecar")]
    {
        let _ = server_url;
        if let Some(state) = app.try_state::<SidecarState>() {
            if let Ok(guard) = state.handle.lock() {
                if let Some(handle) = guard.as_ref() {
                    if let Ok(url) = Url::parse(&format!("{}/", handle.base_url())) {
                        win.navigate(url).map_err(|e| e.to_string())?;
                    }
                }
            }
        }
    }

    #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
    if let Some(raw) = server_url {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let url = Url::parse(trimmed).map_err(|e| format!("Invalid server URL: {e}"))?;
            let target_origin = desktop_prefs::cloud_pairing_origin(trimmed)?;
            let prefs = app
                .try_state::<DesktopPrefsState>()
                .ok_or("桌面偏好状态未初始化")?
                .snapshot();
            let raw_cred = read_pairing_raw()?;
            let (_, paired_origin) = desktop_prefs::validate_cloud_pairing(
                prefs.paired_server_url.as_deref(),
                raw_cred.as_deref(),
            )
            .map_err(|_| "Server URL does not match paired origin".to_string())?;
            if paired_origin != target_origin {
                return Err("Server URL does not match paired origin".to_string());
            }
            if !ensure_cloud_origin_capability(app, &target_origin)? {
                return Err("Pairing origin permission was revoked; restart required".to_string());
            }
            if let Some(previous_origin) = current_paired_cloud_origin(app) {
                if previous_origin != target_origin {
                    revoke_cloud_origin_capability(app, &previous_origin)?;
                }
            }
            set_paired_cloud_origin(app, Some(target_origin));
            win.navigate(url).map_err(|e| e.to_string())?;
        }
    }

    win.show().map_err(|e| e.to_string())?;
    win.unminimize().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

fn send_notification_internal(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    let trimmed_title = title.trim();
    if trimmed_title.is_empty() {
        return Err("Notification title cannot be empty".to_string());
    }

    let title: String = trimmed_title.chars().take(120).collect();
    let body: String = body.trim().chars().take(400).collect();

    if let Some(state) = app.try_state::<NotificationDedupeState>() {
        let key = format!("{title}\0{body}");
        let now = Instant::now();
        if let Ok(mut recent) = state.recent.lock() {
            recent.retain(|_, seen| seen.elapsed() < Duration::from_secs(15));
            if recent.contains_key(&key) {
                return Ok(());
            }
            recent.insert(key, now);
        }
    }

    #[cfg(target_os = "windows")]
    ensure_windows_aumid_registered(app);

    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn send_desktop_notification(app: AppHandle, window: WebviewWindow, title: String, body: String) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    send_notification_internal(&app, &title, &body)
}

/// Off-work ("下班到点") desktop reminder: native toast notification + optional focus of
/// the main workbench window and a `desktop-shutdown-reminder` event for front-end modal hook.
#[tauri::command]
fn send_shutdown_reminder(
    app: AppHandle,
    window: WebviewWindow,
    title: Option<String>,
    body: Option<String>,
    focus_main: Option<bool>,
) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("下班总结提醒")
        .to_string();
    let body = body
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("已到下班时间，可打开工作台完成今日下班总结。")
        .to_string();
    send_notification_internal(&app, &title, &body)?;
    if let Err(e) = app.emit_to("main", DESKTOP_SHUTDOWN_REMINDER_EVENT, ()) {
        eprintln!("[workbench-desktop] failed to emit shutdown reminder event: {e}");
    }
    if focus_main.unwrap_or(false) {
        focus_main_window(&app)?;
    }
    Ok(())
}

fn apply_widget_window_visibility(app: &AppHandle, visible: bool) -> WidgetAction {
    let action = widget_action(app, visible);
    if let Some(win) = app.get_webview_window("widget") {
        let result = if action == WidgetAction::Show { win.show() } else { win.hide() };
        if let Err(e) = result {
            eprintln!("[workbench-desktop] widget visibility update failed: {e}");
        }
    }
    if action == WidgetAction::Pair {
        let _ = focus_main_window(app);
    }
    action
}

fn focus_main_window(app: &AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        return Ok(());
    };
    win.show().map_err(|e| e.to_string())?;
    win.unminimize().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

fn exit_app(app: &AppHandle) {
    shutdown_sidecar_once(app);
    app.exit(0);
}

#[cfg(not(feature = "standalone-sidecar"))]
fn widget_action(app: &AppHandle, visible: bool) -> WidgetAction {
    let address = app.try_state::<DesktopPrefsState>()
        .and_then(|state| state.snapshot().paired_server_url);
    #[cfg(all(target_os = "windows", feature = "cloud-thin"))]
    let raw = pairing_entry().ok().and_then(|entry| entry.get_password().ok());
    #[cfg(not(all(target_os = "windows", feature = "cloud-thin")))]
    let raw: Option<String> = None;
    desktop_prefs::cloud_widget_action(address.as_deref(), raw.as_deref(), visible)
}

#[cfg(feature = "standalone-sidecar")]
fn widget_action(_app: &AppHandle, visible: bool) -> WidgetAction {
    if visible { WidgetAction::Show } else { WidgetAction::Hide }
}

#[tauri::command]
fn set_widget_visible(app: AppHandle, window: WebviewWindow, visible: bool) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let state = app
        .try_state::<DesktopPrefsState>()
        .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
    let saved = state.update(|p| p.widget_visible = visible);
    apply_widget_window_visibility(&app, visible && saved.is_ok());
    saved?;
    Ok(())
}

#[tauri::command]
fn get_widget_visible(app: AppHandle, window: WebviewWindow) -> Result<bool, String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let state = app
        .try_state::<DesktopPrefsState>()
        .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
    Ok(state.snapshot().widget_visible)
}

#[tauri::command]
fn set_close_behavior(app: AppHandle, window: WebviewWindow, behavior: String) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let normalized = normalize_close_behavior(&behavior).to_string();
    let state = app
        .try_state::<DesktopPrefsState>()
        .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
    state.update(|p| p.close_behavior = normalized)?;
    Ok(())
}

#[tauri::command]
fn get_close_behavior(app: AppHandle, window: WebviewWindow) -> Result<String, String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let state = app
        .try_state::<DesktopPrefsState>()
        .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
    Ok(state.snapshot().close_behavior)
}

#[tauri::command]
fn get_desktop_prefs(app: AppHandle, window: WebviewWindow) -> Result<DesktopPrefs, String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let state = app
        .try_state::<DesktopPrefsState>()
        .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
    Ok(state.snapshot())
}

#[tauri::command]
fn confirm_desktop_close(app: AppHandle, window: WebviewWindow, action: String, remember: bool) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let parsed = parse_confirm_close_action(&action)
        .ok_or_else(|| format!("Unsupported desktop close action: {action}"))?;
    if remember {
        let state = app
            .try_state::<DesktopPrefsState>()
            .ok_or_else(|| "桌面偏好状态未初始化".to_string())?;
        let behavior = parsed.close_behavior().to_string();
        state.update(|p| p.close_behavior = behavior)?;
    }
    match parsed {
        ConfirmCloseAction::Exit => {
            exit_app(&app);
            Ok(())
        }
        ConfirmCloseAction::MinimizeToTray => {
            if let Some(win) = app.get_webview_window("main") {
                win.hide().map_err(|e| e.to_string())?;
            }
            Ok(())
        }
    }
}

#[tauri::command]
fn set_widget_pinned(app: AppHandle, window: WebviewWindow, pinned: bool) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    if let Some(win) = app.get_webview_window("widget") {
        desktop_embed::set_widget_pin_state(&win, pinned)?;
    }
    Ok(())
}

#[tauri::command]
fn start_widget_drag(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    if let Some(win) = app.get_webview_window("widget") {
        win.start_dragging().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn set_widget_collapsed(app: AppHandle, window: WebviewWindow, collapsed: bool) -> Result<(), String> {
    ensure_trusted_cloud_caller(&app, &window)?;
    let Some(win) = app.get_webview_window("widget") else {
        return Ok(());
    };

    let (new_w, new_h) = if collapsed {
        (WIDGET_COLLAPSED_W, WIDGET_COLLAPSED_H)
    } else {
        (WIDGET_EXPANDED_W, WIDGET_EXPANDED_H)
    };

    let work_area = monitor_work_area_logical(&win);
    let scale = work_area
        .map(|(_, _, _, _, s)| s)
        .or_else(|| win.scale_factor().ok())
        .unwrap_or(1.0)
        .max(0.5);

    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let sz = win.outer_size().map_err(|e| e.to_string())?;
    let cur_x = pos.x as f64 / scale;
    let cur_y = pos.y as f64 / scale;
    let cur_w = sz.width as f64 / scale;
    let right_edge = cur_x + cur_w;

    let raw_x = right_edge - new_w;
    let raw_y = cur_y;

    let (new_x, new_y) = if let Some((wa_x, wa_y, wa_w, wa_h, _)) = work_area {
        (
            raw_x.clamp(wa_x, (wa_x + wa_w - new_w).max(wa_x)),
            raw_y.clamp(wa_y, (wa_y + wa_h - new_h).max(wa_y)),
        )
    } else {
        (raw_x, raw_y)
    };

    win.set_size(Size::Logical(LogicalSize::new(new_w, new_h)))
        .map_err(|e| e.to_string())?;
    win.set_position(Position::Logical(LogicalPosition::new(new_x, new_y)))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn is_trusted_mic_origin(app: &AppHandle, url: &Url) -> bool {
    if is_shell_origin(url) {
        return true;
    }
    #[cfg(feature = "standalone-sidecar")]
    let Some(origin) = url_origin(url) else {
        return false;
    };
    #[cfg(not(feature = "standalone-sidecar"))]
    let Some(origin) = canonical_url_origin(url) else {
        return false;
    };
    let Some(origins) = app.try_state::<TrustedOriginsState>() else {
        return false;
    };
    #[cfg(feature = "standalone-sidecar")]
    {
        origins
            .active_sidecar_origin
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .as_deref()
            == Some(origin.as_str())
    }
    #[cfg(not(feature = "standalone-sidecar"))]
    {
        origins
            .paired_cloud_origin
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .as_deref()
            == Some(origin.as_str())
    }
}

fn toggle_widget_visibility(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("widget") {
        let next_visible = !win.is_visible().unwrap_or(false);
        if apply_widget_window_visibility(app, next_visible) != WidgetAction::Pair {
            if let Err(e) = app.try_state::<DesktopPrefsState>()
                .ok_or_else(|| "桌面偏好状态未初始化".to_string())
                .and_then(|state| state.update(|p| p.widget_visible = next_visible))
            {
                eprintln!("[workbench-desktop] widget preference update failed: {e}");
            }
        }
    }
}

fn trigger_quick_voice_capture(app: &AppHandle) {
    if apply_widget_window_visibility(app, true) != WidgetAction::Show {
        return;
    }
    if let Some(win) = app.get_webview_window("widget") {
        let _ = win.unminimize();
        let _ = win.set_focus();
        let _ = app.emit_to("widget", "wb://quick-voice-capture", ());
    }
}

fn main() {
    #[cfg(target_os = "windows")]
    let single_instance_state = SingleInstanceState(Mutex::new(match acquire_single_instance_or_wake() {
        Some(guard) => Some(guard),
        None => return,
    }));

    tauri::Builder::default()
        .on_permission_request(|webview, kind| match kind {
            // Backed by WebView2's PermissionRequested event on Windows:
            // allow microphone requests from trusted Workbench origins while
            // respecting OS-level Windows microphone privacy switches.
            PermissionKind::Microphone => match webview.url() {
                Ok(url) if is_trusted_mic_origin(webview.app_handle(), &url) => {
                    PermissionResponse::Allow
                }
                _ => PermissionResponse::Deny,
            },
            _ => PermissionResponse::Default,
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // HKCU user-level autostart — ZERO UAC admin elevation required
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    if shortcut.matches(Modifiers::ALT | Modifiers::SHIFT, Code::KeyW) {
                        toggle_widget_visibility(app);
                    } else if shortcut.matches(Modifiers::ALT | Modifiers::SHIFT, Code::KeyV) {
                        trigger_quick_voice_capture(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            #[cfg(target_os = "windows")]
            app.manage(single_instance_state);
            app.manage(NotificationDedupeState::default());
            app.manage(TrustedOriginsState::default());
            let prefs_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir());
            app.manage(DesktopPrefsState::load_from_dir(&prefs_dir));
            #[cfg(feature = "standalone-sidecar")]
            app.manage(SidecarState::default());

            #[cfg(target_os = "windows")]
            ensure_windows_aumid_registered(app.handle());

            #[cfg(all(feature = "cloud-thin", not(feature = "standalone-sidecar")))]
            {
                if let Some(main_win) = app.get_webview_window("main") {
                    if let Ok(url) = main_win.url() {
                        if let Some(root) = normalize_shell_root_url(url.as_str()) {
                            if let Some(state) = app.try_state::<TrustedOriginsState>() {
                                if let Ok(mut guard) = state.main_shell_url.lock() {
                                    *guard = Some(root.to_string());
                                }
                            }
                        }
                    }
                }
                restore_cloud_pairing_on_startup(app.handle())?;
            }

            // 1. Standalone mode: boot embedded Node 22 Sidecar before showing windows
            #[cfg(feature = "standalone-sidecar")]
            {
                let handle = sidecar::spawn_embedded_sidecar(app.handle())?;
                let (base_url, origin, port) = (
                    handle.base_url(),
                    handle.exact_origin(),
                    handle.health_status().port,
                );
                if let Err(e) = register_sidecar_capability(app.handle(), port) {
                    handle.shutdown();
                    return Err(e.into());
                }
                set_active_sidecar_origin(app.handle(), Some(origin));
                if let Some(state) = app.try_state::<SidecarState>() {
                    if let Ok(mut guard) = state.handle.lock() {
                        *guard = Some(handle);
                    }
                }
                if let Err(e) = navigate_windows_to_sidecar(app.handle(), &base_url, None) {
                    eprintln!("[workbench-desktop] initial sidecar navigation failed: {e}");
                    shutdown_sidecar_once(app.handle());
                    return Err(e.into());
                }
            }

            // 2. Dock widget to right edge, attach desktop layer, then apply launch visibility gate.
            // Floating widget never auto-pops before cloud pairing / connection is configured.
            let prefs = app
                .try_state::<DesktopPrefsState>()
                .map(|state| state.snapshot())
                .unwrap_or_default();
            if let Some(widget_win) = app.get_webview_window("widget") {
                dock_widget_right_edge(&widget_win, WIDGET_COLLAPSED_W, WIDGET_COLLAPSED_H);
                let _ = desktop_embed::attach_widget_to_desktop_layer(&widget_win);
            }

            // 3. Intercept main window close according to persisted close_behavior (ask / exit / tray).
            if let Some(main_win) = app.get_webview_window("main") {
                let app_handle = main_win.app_handle().clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        let behavior = app_handle
                            .try_state::<DesktopPrefsState>()
                            .map(|state| state.snapshot().close_behavior)
                            .unwrap_or_else(|| CLOSE_BEHAVIOR_ASK.to_string());
                        match close_decision(&behavior) {
                            CloseDecision::Exit => {
                                api.prevent_close();
                                exit_app(&app_handle);
                            }
                            CloseDecision::HideToTray => {
                                api.prevent_close();
                                if let Some(win) = app_handle.get_webview_window("main") {
                                    let _ = win.hide();
                                }
                            }
                            CloseDecision::AskUser => {
                                api.prevent_close();
                                let _ = focus_main_window(&app_handle);
                                let payload = serde_json::json!({
                                    "reason": "close_requested",
                                    "source": "main_window_close",
                                    "forceAsk": true,
                                });
                                if let Err(e) = app_handle.emit_to(
                                    "main",
                                    DESKTOP_CLOSE_REQUEST_EVENT,
                                    payload,
                                ) {
                                    eprintln!("[workbench-desktop] close event emit failed: {e}");
                                }
                            }
                        }
                    }
                });
            }

            // Show the main workbench on normal launch, and always when pairing is not yet configured.
            let minimized_autostart = std::env::args().any(|arg| arg == "--minimized");
            let action = apply_widget_window_visibility(app.handle(), prefs.widget_visible);
            if !minimized_autostart && action != WidgetAction::Pair {
                let _ = focus_main_window(app.handle());
            }

            // 4. Register global hotkeys Alt+Shift+W (widget) & Alt+Shift+V (quick voice capture)
            let hotkey = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyW);
            let _ = app.global_shortcut().register(hotkey);
            let voice_hotkey = Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyV);
            let _ = app.global_shortcut().register(voice_hotkey);

            // 5. System tray menu (Open Workbench / Quick Voice Capture / Toggle Widget / Autostart / Quit)
            let open_item = MenuItem::with_id(app, "open_main", "打开完整工作台", true, None::<&str>)?;
            let voice_item = MenuItem::with_id(
                app,
                "quick_voice_capture",
                "极速语音捕获 (Alt+Shift+V)",
                true,
                None::<&str>,
            )?;
            let widget_item =
                MenuItem::with_id(app, "toggle_widget", "显示 / 隐藏悬浮待办 (Alt+Shift+W)", true, None::<&str>)?;
            let autostart_item =
                MenuItem::with_id(app, "toggle_autostart", "切换开机自启（无需管理员）", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出个人工作台", true, None::<&str>)?;

            let tray_menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &voice_item,
                    &widget_item,
                    &autostart_item,
                    &quit_item,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip(format!("个人工作台 {}", app.package_info().version));
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open_main" => {
                        let _ = open_main_window_impl(app, None);
                    }
                    "quick_voice_capture" => {
                        trigger_quick_voice_capture(app);
                    }
                    "toggle_widget" => {
                        toggle_widget_visibility(app);
                    }
                    "toggle_autostart" => {
                        let mgr = app.autolaunch();
                        let enabled = mgr.is_enabled().unwrap_or(false);
                        if enabled {
                            let _ = mgr.disable();
                        } else {
                            let _ = mgr.enable();
                        }
                    }
                    "quit" => {
                        shutdown_sidecar_once(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::DoubleClick { .. }
                    | TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } => {
                        let _ = focus_main_window(tray.app_handle());
                    }
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_desktop_mode,
            check_sidecar_health,
            restart_sidecar,
            pick_local_agent_program,
            clear_local_agent_program,
            save_pairing_token,
            restart_for_pairing,
            load_pairing_token,
            clear_pairing_token,
            open_main_window,
            send_desktop_notification,
            send_shutdown_reminder,
            set_widget_visible,
            get_widget_visible,
            set_close_behavior,
            get_close_behavior,
            get_desktop_prefs,
            confirm_desktop_close,
            set_widget_pinned,
            set_widget_collapsed,
            start_widget_drag
        ])
        .build(tauri::generate_context!())
        .expect("error while building Personal Workbench desktop application")
        .run(|app, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                shutdown_sidecar_once(app);
            }
        });
}

#[cfg(all(test, feature = "cloud-thin", not(feature = "standalone-sidecar")))]
mod cloud_capability_tests {
    use super::{
        collect_cloud_runtime_recovery_origins, default_main_shell_url, normalize_shell_root_url,
        plan_cloud_startup_restore, resolve_main_shell_url, run_cloud_recovery,
        run_cloud_startup_restore, CloudRecoveryOutcome, CloudStartupPlan,
    };
    use std::collections::{BTreeMap, HashSet};
    use tauri::ipc::{CapabilityBuilder, Origin, RuntimeAuthority};
    use tauri::utils::acl::manifest::Manifest;
    use tauri::utils::acl::resolved::Resolved;
    use tauri::utils::acl::{Commands, Permission};
    const COMMANDS: [&str; 5] = [
        "send_desktop_notification",
        "send_shutdown_reminder",
        "set_widget_visible",
        "set_close_behavior",
        "confirm_desktop_close",
    ];
    fn test_authority() -> RuntimeAuthority {
        let mut manifest = Manifest::default();
        for (id, deny) in [("allow-cloud-thin-remote", false), ("deny-cloud-thin-remote", true)] {
            let list = COMMANDS.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            manifest.permissions.insert(id.into(), Permission {
                identifier: id.into(),
                commands: if deny { Commands { allow: Vec::new(), deny: list } } else { Commands { allow: list, deny: Vec::new() } },
                ..Default::default()
            });
        }
        let mut acl = BTreeMap::new();
        acl.insert("__app-acl__".into(), manifest);
        RuntimeAuthority::new(acl, Resolved::default())
    }
    fn remote(url: &str) -> Origin {
        Origin::Remote { url: url.parse().expect("valid remote URL") }
    }
    fn cap(id: &str, origin: &str, permission: &str) -> CapabilityBuilder {
        CapabilityBuilder::new(id).local(false).remote(origin.to_string()).windows(["main"]).permission(permission)
    }
    #[test]
    fn cloud_remote_capability_is_exact_origin_window_and_revocable() {
        let mut authority = test_authority();
        let origin = "http://127.0.0.1:18098";
        authority.add_capability(cap("cloud-allow-test", origin, "allow-cloud-thin-remote")).expect("allow capability");
        let exact = remote("http://127.0.0.1:18098/today?tab=1");
        assert!(authority.resolve_access("send_shutdown_reminder", "main", "main", &exact).is_some());
        assert!(authority.resolve_access("send_shutdown_reminder", "main", "main", &remote("http://127.0.0.1:18099/today")).is_none());
        assert!(authority.resolve_access("send_shutdown_reminder", "widget", "widget", &exact).is_none());
        assert!(authority.resolve_access("save_pairing_token", "main", "main", &exact).is_none());
        authority.add_capability(cap("cloud-deny-test", origin, "deny-cloud-thin-remote")).expect("deny capability");
        for command in COMMANDS {
            assert!(authority.resolve_access(command, "main", "main", &exact).is_none(), "revoked origin still allowed {command}");
        }
    }
    #[test]
    fn cloud_remote_address_switch_and_unpair_revoke_only_old_origin() {
        let mut authority = test_authority();
        let (a, b) = ("http://127.0.0.1:18098", "https://cloud.example.com");
        authority.add_capability(cap("allow-a", a, "allow-cloud-thin-remote")).unwrap();
        authority.add_capability(cap("allow-b", b, "allow-cloud-thin-remote")).unwrap();
        authority.add_capability(cap("deny-a", a, "deny-cloud-thin-remote")).unwrap();
        let cmd = "send_shutdown_reminder";
        assert!(authority.resolve_access(cmd, "main", "main", &remote(a)).is_none());
        assert!(authority.resolve_access(cmd, "main", "main", &remote("https://cloud.example.com/today")).is_some());
        authority.add_capability(cap("deny-b", b, "deny-cloud-thin-remote")).unwrap();
        assert!(authority.resolve_access(cmd, "main", "main", &remote(b)).is_none());
    }

    #[test]
    fn cloud_startup_restore_restores_valid_and_leaves_unpaired_untouched() {
        run_cloud_startup_restore(
            plan_cloud_startup_restore(None, &Ok(None)),
            |_, _| unreachable!(),
            |_| unreachable!(),
            |_| unreachable!(),
        )
        .expect("unpaired startup needs no recovery");

        let raw = r#"{"v":1,"serverUrl":"https://example.com/","token":"test"}"#;
        let plan = plan_cloud_startup_restore(Some("https://example.com"), &Ok(Some(raw.into())));
        let (granted, navigated) = (std::cell::Cell::new(false), std::cell::Cell::new(false));
        run_cloud_startup_restore(
            plan,
            |url, origin| {
                assert_eq!(url, "https://example.com");
                assert_eq!(origin, "https://example.com");
                granted.set(true);
                Ok(())
            },
            |origin| {
                assert_eq!(origin, "https://example.com");
                navigated.set(true);
                Ok(())
            },
            |_| unreachable!("healthy pairing must not reset"),
        )
        .expect("valid pairing restores");
        assert!(granted.get() && navigated.get());
    }

    #[test]
    fn cloud_startup_restore_failure_resets_or_aborts_half_pairing() {
        let raw_a = r#"{"v":1,"serverUrl":"https://example.com","token":"wba_a"}"#;
        let raw_b = r#"{"v":1,"serverUrl":"https://other.example.com","token":"wba_b"}"#;
        let broken_inputs = [
            Err("keyring locked".to_string()),
            Ok(None),
            Ok(Some("not-json".into())),
            Ok(Some(raw_b.into())),
        ];
        for cred in broken_inputs {
            let plan = plan_cloud_startup_restore(Some("https://example.com"), &cred);
            assert!(matches!(plan, CloudStartupPlan::Reset { .. }));
            let mut resets = 0;
            run_cloud_startup_restore(plan, |_, _| unreachable!(), |_| unreachable!(), |reason| {
                assert!(!reason.is_empty());
                resets += 1;
                Ok(())
            })
            .expect("clean reset reaches pairing guide");
            assert_eq!(resets, 1);

            let plan = plan_cloud_startup_restore(Some("https://example.com"), &cred);
            let err = run_cloud_startup_restore(plan, |_, _| unreachable!(), |_| unreachable!(), |_| {
                Err("清理配对凭据失败".to_string())
            })
            .expect_err("cleanup failure must abort startup instead of running half-paired");
            assert!(err.contains("清理配对凭据失败"));
        }

        for fail_step in ["grant", "navigate"] {
            let plan = plan_cloud_startup_restore(Some("https://example.com"), &Ok(Some(raw_a.into())));
            assert!(matches!(plan, CloudStartupPlan::Restore { .. }));
            let mut reset_reason = None;
            run_cloud_startup_restore(
                plan,
                |_, _| if fail_step == "grant" { Err("capability denied".into()) } else { Ok(()) },
                |_| if fail_step == "navigate" { Err("navigation failed".into()) } else { Ok(()) },
                |reason| {
                    reset_reason = Some(reason.to_string());
                    Ok(())
                },
            )
            .expect("grant/navigate failure resets cleanly to pairing guide");
            assert!(reset_reason.unwrap().contains(if fail_step == "grant" { "capability denied" } else { "navigation failed" }));

            let plan = plan_cloud_startup_restore(Some("https://example.com"), &Ok(Some(raw_a.into())));
            assert!(run_cloud_startup_restore(
                plan,
                |_, _| if fail_step == "grant" { Err("capability denied".into()) } else { Ok(()) },
                |_| if fail_step == "navigate" { Err("navigation failed".into()) } else { Ok(()) },
                |_| Err("rollback prefs failed".into()),
            )
            .is_err());
        }
    }

    #[test]
    fn cloud_deferred_restart_keeps_revoked_origin_denied_until_restart() {
        // Simulate A -> unpair (A denied) -> re-pair A deferred: current process must not grant A
        // until the new process builds a fresh authority after localStorage + version persisted.
        let mut authority = test_authority();
        let origin = "https://example.com";
        authority.add_capability(cap("allow-a", origin, "allow-cloud-thin-remote")).unwrap();
        authority.add_capability(cap("deny-a", origin, "deny-cloud-thin-remote")).unwrap();
        let exact = remote("https://example.com/today");
        for command in COMMANDS {
            assert!(authority.resolve_access(command, "main", "main", &exact).is_none());
        }
        // Deferred save_pairing_token performs no grant and keeps deny in force; only a fresh
        // process authority (post-restart startup restore) grants A cleanly again.
        let mut fresh_authority = test_authority();
        fresh_authority.add_capability(cap("allow-a-boot", origin, "allow-cloud-thin-remote")).unwrap();
        assert!(fresh_authority.resolve_access("confirm_desktop_close", "main", "main", &exact).is_some());
        assert!(fresh_authority.resolve_access("restart_for_pairing", "main", "main", &exact).is_none());
        assert!(fresh_authority.resolve_access("save_pairing_token", "main", "main", &exact).is_none());
        assert!(authority.resolve_access("confirm_desktop_close", "main", "main", &exact).is_none());
    }

    #[test]
    fn cloud_runtime_recovery_revokes_current_origins_then_shell_and_restart() {
        let (target, current, extra) = (
            "https://a.example.com",
            "https://b.example.com",
            "https://c.example.com",
        );
        assert_eq!(
            collect_cloud_runtime_recovery_origins(Some(current), &[current.to_string()], target),
            vec![target.to_string(), current.to_string()]
        );
        assert_eq!(
            collect_cloud_runtime_recovery_origins(None, &[], target),
            vec![target.to_string()]
        );
        assert_eq!(
            collect_cloud_runtime_recovery_origins(
                Some(current),
                &[current.to_string(), extra.to_string(), current.to_string()],
                target
            ),
            vec![target.to_string(), current.to_string(), extra.to_string()]
        );

        let origins = collect_cloud_runtime_recovery_origins(
            Some(current),
            &[current.to_string(), extra.to_string()],
            target,
        );
        let log = std::cell::RefCell::new(Vec::<String>::new());
        let revoked = std::cell::RefCell::new(HashSet::<String>::new());
        let granted = std::cell::RefCell::new(HashSet::<String>::from([
            current.to_string(),
            extra.to_string(),
        ]));
        let outcome = run_cloud_recovery(
            &origins,
            |origin| {
                log.borrow_mut().push(format!("revoke:{origin}"));
                revoked.borrow_mut().insert(origin.to_string());
                granted.borrow_mut().remove(origin);
                Ok(())
            },
            |origin| {
                let ok = revoked.borrow().contains(origin) && !granted.borrow().contains(origin);
                log.borrow_mut().push(format!("confirm:{origin}"));
                if ok { Ok(()) } else { Err("not revoked".to_string()) }
            },
            || { log.borrow_mut().push("clear-trust".into()); Ok(()) },
            || { log.borrow_mut().push("shell".into()); Ok(()) },
            || { log.borrow_mut().push("restart".into()); Ok(()) },
        );
        assert_eq!(outcome, CloudRecoveryOutcome::Restarted);
        assert!(granted.borrow().is_empty());
        for origin in [target, current, extra] {
            assert!(revoked.borrow().contains(origin), "{origin}");
        }
        let entries = log.borrow().clone();
        let clear_at = entries.iter().position(|e| e == "clear-trust").unwrap();
        let shell_at = entries.iter().position(|e| e == "shell").unwrap();
        let restart_at = entries.iter().position(|e| e == "restart").unwrap();
        assert!(clear_at < shell_at && shell_at < restart_at);
        for (index, entry) in entries.iter().enumerate() {
            if entry.starts_with("revoke:") || entry.starts_with("confirm:") {
                assert!(index < clear_at, "revocation must precede trust clear: {entry}");
            }
        }
    }

    #[test]
    fn cloud_runtime_recovery_never_grants_in_current_process() {
        let (target, current) = ("https://a.example.com", "https://b.example.com");
        let origins =
            collect_cloud_runtime_recovery_origins(Some(current), &[current.to_string()], target);
        let granted = std::cell::RefCell::new(HashSet::<String>::from([current.to_string()]));
        let events = std::cell::RefCell::new(Vec::<String>::new());
        let outcome = run_cloud_recovery(
            &origins,
            |origin| {
                granted.borrow_mut().remove(origin);
                events.borrow_mut().push("revoke".into());
                Ok(())
            },
            |origin| {
                assert!(!granted.borrow().contains(origin));
                events.borrow_mut().push("confirm".into());
                Ok(())
            },
            || { events.borrow_mut().push("clear".into()); Ok(()) },
            || { events.borrow_mut().push("shell".into()); Ok(()) },
            || { events.borrow_mut().push("restart".into()); Ok(()) },
        );
        assert_eq!(outcome, CloudRecoveryOutcome::Restarted);
        assert!(!granted.borrow().contains(target));
        assert!(events.borrow().iter().all(|event| event != "grant"));
    }

    #[test]
    fn cloud_runtime_recovery_exits_when_revocation_or_trust_clear_cannot_be_confirmed() {
        let origins = vec![
            "https://a.example.com".to_string(),
            "https://b.example.com".to_string(),
        ];
        for fail_step in ["revoke", "confirm", "clear-trust"] {
            let (shell_called, restart_called) = (std::cell::Cell::new(false), std::cell::Cell::new(false));
            let outcome = run_cloud_recovery(
                &origins,
                |origin| {
                    if fail_step == "revoke" && origin == "https://b.example.com" {
                        Err("deny capability failed".to_string())
                    } else { Ok(()) }
                },
                |origin| {
                    if fail_step == "confirm" && origin == "https://b.example.com" {
                        Err("revoked=false, granted=true".to_string())
                    } else { Ok(()) }
                },
                || if fail_step == "clear-trust" { Err("lock poisoned".to_string()) } else { Ok(()) },
                || { shell_called.set(true); Ok(()) },
                || { restart_called.set(true); Ok(()) },
            );
            match outcome {
                CloudRecoveryOutcome::ExitUnconfirmed(reason) => assert!(!reason.is_empty(), "{fail_step}"),
                other => panic!("{fail_step}: expected exit, got {other:?}"),
            }
            assert!(!shell_called.get(), "{fail_step}: must not return to shell before confirming revocation");
            assert!(!restart_called.get(), "{fail_step}: must not restart before confirming revocation");
        }
    }

    #[test]
    fn cloud_runtime_recovery_failure_stays_unavailable_and_prompts_repair() {
        let origins = vec![
            "https://a.example.com".to_string(),
            "https://b.example.com".to_string(),
        ];
        let (shell_called, restart_called) = (std::cell::Cell::new(false), std::cell::Cell::new(false));
        let shell_failure = run_cloud_recovery(
            &origins,
            |_| Ok(()),
            |_| Ok(()),
            || Ok(()),
            || { shell_called.set(true); Err("navigate failed".to_string()) },
            || { restart_called.set(true); Ok(()) },
        );
        match shell_failure {
            CloudRecoveryOutcome::Unavailable(reason) => {
                assert!(reason.contains("配对不可用") && reason.contains("重新配对"), "{reason}");
            }
            other => panic!("expected unavailable on shell failure, got {other:?}"),
        }
        assert!(shell_called.get());
        assert!(!restart_called.get(), "shell failure must not spawn a new process");

        let spawn_failure = run_cloud_recovery(
            &origins,
            |_| Ok(()),
            |_| Ok(()),
            || Ok(()),
            || Ok(()),
            || Err("spawn denied".to_string()),
        );
        match spawn_failure {
            CloudRecoveryOutcome::Unavailable(reason) => {
                assert!(reason.contains("spawn denied"), "{reason}");
                assert!(reason.contains("配对不可用") && reason.contains("重新配对"), "{reason}");
            }
            other => panic!("expected unavailable on spawn failure, got {other:?}"),
        }
    }

    #[test]
    fn cloud_origin_recovery_revokes_running_origin_and_restores_only_in_fresh_authority() {
        let (a, b) = ("https://a.example.com", "https://b.example.com");
        let mut authority = test_authority();
        authority.add_capability(cap("allow-live-b", b, "allow-cloud-thin-remote")).unwrap();
        authority.add_capability(cap("deny-a", a, "deny-cloud-thin-remote")).unwrap();
        assert!(authority.resolve_access("confirm_desktop_close", "main", "main", &remote(b)).is_some());
        assert!(authority.resolve_access("confirm_desktop_close", "main", "main", &remote(a)).is_none());
        authority.add_capability(cap("deny-b-recovery", b, "deny-cloud-thin-remote")).unwrap();
        for command in COMMANDS {
            assert!(authority.resolve_access(command, "main", "main", &remote(b)).is_none());
            assert!(authority.resolve_access(command, "main", "main", &remote(a)).is_none());
        }
        let mut fresh = test_authority();
        fresh.add_capability(cap("allow-a-boot", a, "allow-cloud-thin-remote")).unwrap();
        assert!(fresh.resolve_access("confirm_desktop_close", "main", "main", &remote(a)).is_some());
        assert!(fresh.resolve_access("confirm_desktop_close", "main", "main", &remote(b)).is_none());
    }

    #[test]
    fn cloud_main_shell_url_rejects_about_blank_and_resolves_root() {
        for bad in ["", "about:blank", "http://127.0.0.1:18098/", "https://cloud.example.com/"] {
            assert!(normalize_shell_root_url(bad).is_none(), "unexpectedly accepted {bad}");
        }
        assert_eq!(
            normalize_shell_root_url("http://tauri.localhost/widget?v=1").unwrap().as_str(),
            "http://tauri.localhost/"
        );
        assert_eq!(
            normalize_shell_root_url("https://tauri.localhost/today").unwrap().as_str(),
            "https://tauri.localhost/"
        );
        assert_eq!(
            normalize_shell_root_url("tauri://localhost/widget").unwrap().as_str(),
            "tauri://localhost/"
        );
        // When setup captured about:blank and main navigated to cloud A, resolve via widget or platform default.
        assert_eq!(
            resolve_main_shell_url(
                Some("about:blank"),
                Some("http://127.0.0.1:18098/"),
                Some("http://tauri.localhost/widget"),
                false,
            )
            .as_str(),
            "http://tauri.localhost/"
        );
        assert_eq!(
            resolve_main_shell_url(Some("about:blank"), None, None, false),
            default_main_shell_url(false)
        );
        assert_eq!(
            resolve_main_shell_url(
                Some("tauri://localhost/sub"),
                Some("http://tauri.localhost/"),
                None,
                false,
            )
            .as_str(),
            "tauri://localhost/"
        );
    }
}
