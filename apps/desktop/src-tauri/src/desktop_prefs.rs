use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

pub const PREFS_FILE_NAME: &str = "desktop-prefs.json";
pub const CLOSE_BEHAVIOR_ASK: &str = "ask";
pub const CLOSE_BEHAVIOR_EXIT: &str = "exit";
pub const CLOSE_BEHAVIOR_TRAY: &str = "tray";

pub const DESKTOP_CLOSE_REQUEST_EVENT: &str = "desktop-close-requested";
pub const DESKTOP_SHUTDOWN_REMINDER_EVENT: &str = "desktop-shutdown-reminder";

/// Mirrors `normalizeDesktopCloseBehavior` in `apps/web/src/lib/desktop-ipc.ts`.
pub fn normalize_close_behavior(raw: &str) -> &'static str {
    match raw.trim() {
        CLOSE_BEHAVIOR_EXIT => CLOSE_BEHAVIOR_EXIT,
        CLOSE_BEHAVIOR_TRAY => CLOSE_BEHAVIOR_TRAY,
        _ => CLOSE_BEHAVIOR_ASK,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    Exit,
    HideToTray,
    AskUser,
}

pub fn close_decision(behavior: &str) -> CloseDecision {
    match normalize_close_behavior(behavior) {
        CLOSE_BEHAVIOR_EXIT => CloseDecision::Exit,
        CLOSE_BEHAVIOR_TRAY => CloseDecision::HideToTray,
        _ => CloseDecision::AskUser,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmCloseAction {
    Exit,
    MinimizeToTray,
}

impl ConfirmCloseAction {
    pub fn close_behavior(self) -> &'static str {
        match self {
            Self::Exit => CLOSE_BEHAVIOR_EXIT,
            Self::MinimizeToTray => CLOSE_BEHAVIOR_TRAY,
        }
    }
}

/// Accepts the exact `action` values sent by `confirmDesktopCloseAction` in `desktop-ipc.ts`.
pub fn parse_confirm_close_action(raw: &str) -> Option<ConfirmCloseAction> {
    match raw.trim() {
        "exit" => Some(ConfirmCloseAction::Exit),
        "minimize_to_tray" | CLOSE_BEHAVIOR_TRAY => Some(ConfirmCloseAction::MinimizeToTray),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopPrefs {
    pub widget_visible: bool,
    pub close_behavior: String,
    pub paired_server_url: Option<String>,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            widget_visible: true,
            close_behavior: CLOSE_BEHAVIOR_ASK.to_string(),
            paired_server_url: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum WidgetAction {
    Pair,
    Hide,
    Show,
}

#[cfg(any(test, not(feature = "standalone-sidecar")))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudPairingBinding {
    pub server_url: String,
    pub token: String,
}

/// Parses and validates the v1 credential envelope bound to a paired cloud URL.
#[cfg(any(test, not(feature = "standalone-sidecar")))]
pub fn parse_cloud_pairing_binding(
    address: Option<&str>,
    raw: Option<&str>,
) -> Option<CloudPairingBinding> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Binding {
        v: u8,
        server_url: String,
        token: String,
    }
    let binding = raw.and_then(|s| serde_json::from_str::<Binding>(s).ok())?;
    let url = address.unwrap_or_default().trim().trim_end_matches('/');
    if binding.v != 1
        || binding.token.trim().is_empty()
        || binding.token.chars().any(char::is_control)
        || binding.server_url.trim().trim_end_matches('/') != url
    {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    Some(CloudPairingBinding {
        server_url: url.to_string(),
        token: binding.token,
    })
}

/// Returns the canonical scheme://host[:port] origin used for runtime ACL matching.
/// Non-loopback http origins are rejected to match the existing open_main_window boundary.
#[cfg(any(test, not(feature = "standalone-sidecar")))]
pub fn cloud_pairing_origin(server_url: &str) -> Result<String, String> {
    let parsed =
        url::Url::parse(server_url.trim()).map_err(|e| format!("Invalid server URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "Unsupported server URL scheme: {}",
            parsed.scheme()
        ));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "Server URL missing valid origin".to_string())?;
    let is_loopback = matches!(host, "127.0.0.1" | "localhost");
    if parsed.scheme() != "https" && !is_loopback {
        return Err("Remote pairing requires https origin".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Server URL must not contain credentials".to_string());
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" {
        return Err("Server URL missing valid origin".to_string());
    }
    Ok(origin)
}

#[cfg(any(test, not(feature = "standalone-sidecar")))]
pub fn validate_cloud_pairing(
    address: Option<&str>,
    raw: Option<&str>,
) -> Result<(CloudPairingBinding, String), String> {
    let binding = parse_cloud_pairing_binding(address, raw)
        .ok_or_else(|| "配对地址或绑定凭据无效".to_string())?;
    let origin = cloud_pairing_origin(&binding.server_url)?;
    Ok((binding, origin))
}

#[cfg(any(test, not(feature = "standalone-sidecar")))]
pub fn cloud_widget_action(
    address: Option<&str>,
    raw: Option<&str>,
    visible: bool,
) -> WidgetAction {
    // Match the v1 credential envelope in offline/sync-queue.ts. A saved URL alone
    // cannot distinguish an active pairing from a failed preferences cleanup.
    if validate_cloud_pairing(address, raw).is_err() {
        WidgetAction::Pair
    } else if visible {
        WidgetAction::Show
    } else {
        WidgetAction::Hide
    }
}

#[derive(Debug)]
pub struct DesktopPrefsState {
    path: PathBuf,
    prefs: Mutex<DesktopPrefs>,
}

impl DesktopPrefsState {
    pub fn load(path: PathBuf) -> Self {
        let mut prefs = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DesktopPrefs>(&raw).ok())
            .unwrap_or_default();
        prefs.close_behavior = normalize_close_behavior(&prefs.close_behavior).to_string();
        Self {
            path,
            prefs: Mutex::new(prefs),
        }
    }

    pub fn load_from_dir(dir: &Path) -> Self {
        Self::load(dir.join(PREFS_FILE_NAME))
    }

    pub fn snapshot(&self) -> DesktopPrefs {
        self.prefs
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn update<F>(&self, f: F) -> Result<DesktopPrefs, String>
    where
        F: FnOnce(&mut DesktopPrefs),
    {
        let mut guard = self
            .prefs
            .lock()
            .map_err(|_| "桌面偏好状态锁异常".to_string())?;
        let previous = guard.clone();
        f(&mut guard);
        guard.close_behavior = normalize_close_behavior(&guard.close_behavior).to_string();
        if let Err(err) = self.persist_locked(&guard) {
            *guard = previous;
            return Err(err);
        }
        Ok(guard.clone())
    }

    fn persist_locked(&self, prefs: &DesktopPrefs) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建桌面偏好目录失败: {e}"))?;
        }
        let body =
            serde_json::to_string_pretty(prefs).map_err(|e| format!("序列化桌面偏好失败: {e}"))?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, body).map_err(|e| format!("写入桌面偏好失败: {e}"))?;
        fs::rename(&tmp, &self.path).map_err(|e| format!("保存桌面偏好失败: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new() -> Self {
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!(
                "wb-desktop-prefs-test-{}-{nanos}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const BOUND: &str = r#"{"v":1,"serverUrl":"https://example.com/","token":"test"}"#;

    #[test]
    fn stale_address_never_authorizes_widget() {
        let url = Some("https://example.com");
        for raw in [
            None,
            Some(""),
            Some("invalid"),
            Some(r#"{"v":1,"serverUrl":"https://example.com","token":" "}"#),
        ] {
            assert_eq!(cloud_widget_action(url, raw, true), WidgetAction::Pair);
        }
        for address in [None, Some(""), Some("https://other.example.com")] {
            assert_eq!(
                cloud_widget_action(address, Some(BOUND), true),
                WidgetAction::Pair
            );
        }
    }

    #[test]
    fn failed_unpair_write_does_not_restore_widget_after_restart() {
        let tmp = TempDirGuard::new();
        let state = DesktopPrefsState::load_from_dir(&tmp.0);
        state
            .update(|p| p.paired_server_url = Some("https://example.com".into()))
            .unwrap();
        // Block the temporary file even on runners with elevated permissions.
        fs::create_dir(state.path.with_extension("json.tmp")).unwrap();
        assert!(state.update(|p| p.paired_server_url = None).is_err());
        let prefs = DesktopPrefsState::load_from_dir(&tmp.0).snapshot();
        assert!(prefs.widget_visible && prefs.paired_server_url.is_some());
        assert_eq!(
            cloud_widget_action(
                prefs.paired_server_url.as_deref(),
                None,
                prefs.widget_visible
            ),
            WidgetAction::Pair
        );
    }

    #[test]
    fn paired_widget_respects_visibility() {
        let url = Some("https://example.com");
        assert_eq!(
            cloud_widget_action(url, Some(BOUND), false),
            WidgetAction::Hide
        );
        assert_eq!(
            cloud_widget_action(url, Some(BOUND), true),
            WidgetAction::Show
        );
    }

    #[test]
    fn defaults_match_web_ipc_fallbacks() {
        let prefs = DesktopPrefs::default();
        assert!(prefs.widget_visible);
        assert_eq!(prefs.close_behavior, "ask");
        assert!(prefs.paired_server_url.is_none());
    }

    #[test]
    fn normalize_and_close_decisions_cover_all_behaviors() {
        assert_eq!(normalize_close_behavior("exit"), "exit");
        assert_eq!(normalize_close_behavior("tray"), "tray");
        assert_eq!(normalize_close_behavior("ask"), "ask");
        assert_eq!(normalize_close_behavior("invalid"), "ask");
        assert_eq!(close_decision("exit"), CloseDecision::Exit);
        assert_eq!(close_decision("tray"), CloseDecision::HideToTray);
        assert_eq!(close_decision("ask"), CloseDecision::AskUser);
        assert_eq!(close_decision("unexpected"), CloseDecision::AskUser);
        assert_eq!(
            parse_confirm_close_action("exit"),
            Some(ConfirmCloseAction::Exit)
        );
        assert_eq!(
            parse_confirm_close_action("minimize_to_tray"),
            Some(ConfirmCloseAction::MinimizeToTray)
        );
        assert_eq!(parse_confirm_close_action("bogus"), None);
        assert_eq!(
            ConfirmCloseAction::MinimizeToTray.close_behavior(),
            CLOSE_BEHAVIOR_TRAY
        );
    }

    #[test]
    fn persistence_roundtrip_and_corrupt_file_fallback() {
        let tmp = TempDirGuard::new();
        let state = DesktopPrefsState::load_from_dir(&tmp.0);
        state
            .update(|p| {
                p.widget_visible = false;
                p.close_behavior = "tray".to_string();
                p.paired_server_url = Some("https://example.com".to_string());
            })
            .unwrap();

        let reloaded = DesktopPrefsState::load_from_dir(&tmp.0);
        let snap = reloaded.snapshot();
        assert!(!snap.widget_visible);
        assert_eq!(snap.close_behavior, "tray");
        assert_eq!(
            snap.paired_server_url.as_deref(),
            Some("https://example.com")
        );

        fs::write(tmp.0.join(PREFS_FILE_NAME), "{not valid json").unwrap();
        let recovered = DesktopPrefsState::load_from_dir(&tmp.0).snapshot();
        assert_eq!(recovered, DesktopPrefs::default());

        fs::write(
            tmp.0.join(PREFS_FILE_NAME),
            r#"{"widgetVisible":false,"closeBehavior":"unknown"}"#,
        )
        .unwrap();
        let normalized = DesktopPrefsState::load_from_dir(&tmp.0).snapshot();
        assert!(!normalized.widget_visible);
        assert_eq!(normalized.close_behavior, "ask");
    }

    #[test]
    fn cloud_pairing_validation_requires_exact_binding_and_safe_origin() {
        let bound = r#"{"v":1,"serverUrl":"https://example.com/","token":"test"}"#;
        let (binding, origin) =
            validate_cloud_pairing(Some("https://example.com"), Some(bound)).unwrap();
        assert_eq!(binding.server_url, "https://example.com");
        assert_eq!(origin, "https://example.com");
        assert!(validate_cloud_pairing(Some("https://other.example.com"), Some(bound)).is_err());
        assert_eq!(
            cloud_pairing_origin("https://example.com:443/path").unwrap(),
            "https://example.com"
        );
        let http_remote = r#"{"v":1,"serverUrl":"http://example.com","token":"test"}"#;
        assert!(validate_cloud_pairing(Some("http://example.com"), Some(http_remote)).is_err());
        let loopback = r#"{"v":1,"serverUrl":"http://127.0.0.1:18098","token":"test"}"#;
        assert_eq!(
            validate_cloud_pairing(Some("http://127.0.0.1:18098/"), Some(loopback))
                .unwrap()
                .1,
            "http://127.0.0.1:18098"
        );
        let localhost = r#"{"v":1,"serverUrl":"http://localhost:18098","token":"test"}"#;
        assert_eq!(
            validate_cloud_pairing(Some("http://localhost:18098"), Some(localhost))
                .unwrap()
                .1,
            "http://localhost:18098"
        );
        let cred_url = r#"{"v":1,"serverUrl":"https://user@example.com","token":"test"}"#;
        assert!(validate_cloud_pairing(Some("https://user@example.com"), Some(cred_url)).is_err());
        assert_eq!(
            cloud_pairing_origin("https://[::1]:18098/path").unwrap(),
            "https://[::1]:18098"
        );
    }

    #[test]
    fn cloud_remote_acl_allow_and_deny_commands_match_exactly() {
        fn commands_for(toml: &str, identifier: &str) -> Vec<String> {
            let marker = format!("identifier = \"{identifier}\"");
            let start = toml.find(&marker).expect("missing permission") + marker.len();
            let rest = &toml[start..];
            let commands_start =
                rest.find("commands.").expect("missing commands") + "commands.".len();
            let rest = &rest[commands_start..];
            let rest = &rest[rest.find('=').expect("missing assignment") + 1..];
            let open = rest.find('[').expect("missing command list");
            let close = rest[open..].find(']').expect("unterminated command list") + open;
            rest[open + 1..close]
                .split(',')
                .map(|s| s.trim().trim_matches('"').to_string())
                .filter(|s| !s.is_empty())
                .collect()
        }
        let acl = include_str!("../permissions/desktop-commands.toml");
        let allow = commands_for(acl, "allow-cloud-thin-remote");
        let deny = commands_for(acl, "deny-cloud-thin-remote");
        assert_eq!(allow, deny);
        assert_eq!(
            allow,
            vec![
                "send_desktop_notification",
                "send_shutdown_reminder",
                "set_widget_visible",
                "set_close_behavior",
                "confirm_desktop_close",
            ]
        );
        for forbidden in [
            "save_pairing_token",
            "load_pairing_token",
            "clear_pairing_token",
            "restart_for_pairing",
            "open_main_window",
            "pick_local_agent_program",
            "clear_local_agent_program",
            "restart_sidecar",
        ] {
            assert!(
                !allow.iter().any(|c| c == forbidden),
                "forbidden remote command: {forbidden}"
            );
        }
        let source = include_str!("main.rs");
        assert!(source.contains("const CLOUD_REMOTE_ALLOW_PERMISSIONS"));
        assert!(source.contains("const CLOUD_REMOTE_DENY_PERMISSIONS"));
        assert!(source.contains(".remote(origin.to_string())"));
        assert!(!source.contains("http://127.0.0.1:*"));
    }

    #[test]
    fn ipc_names_and_acl_match_web_desktop_ipc_contract() {
        let web_ipc = include_str!("../../../web/src/lib/desktop-ipc.ts");
        let expected_commands = [
            "set_widget_visible",
            "set_close_behavior",
            "confirm_desktop_close",
        ];
        for cmd in expected_commands {
            assert!(
                web_ipc.contains(&format!("'{cmd}'")),
                "desktop-ipc.ts no longer invokes {cmd}"
            );
        }
        assert!(web_ipc.contains("'desktop-close-requested'"));
        assert_eq!(DESKTOP_CLOSE_REQUEST_EVENT, "desktop-close-requested");
        assert!(web_ipc.contains("'desktop-shutdown-reminder'"));
        assert_eq!(DESKTOP_SHUTDOWN_REMINDER_EVENT, "desktop-shutdown-reminder");
        let web_desktop = include_str!("../../../web/src/lib/desktop.ts");
        assert!(
            web_desktop.contains("'send_shutdown_reminder'"),
            "desktop.ts no longer invokes send_shutdown_reminder"
        );

        let acl = include_str!("../permissions/desktop-commands.toml");
        for cmd in expected_commands
            .into_iter()
            .chain([
                "get_widget_visible",
                "get_close_behavior",
                "get_desktop_prefs",
            ])
            .chain(["send_shutdown_reminder"])
        {
            assert!(acl.contains(&format!("\"{cmd}\"")), "missing ACL for {cmd}");
        }
    }
}
