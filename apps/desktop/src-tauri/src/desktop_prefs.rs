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
pub fn cloud_widget_action(
    address: Option<&str>,
    raw: Option<&str>,
    visible: bool,
) -> WidgetAction {
    // Match the v1 credential envelope in offline/sync-queue.ts. A saved URL alone
    // cannot distinguish an active pairing from a failed preferences cleanup.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Binding {
        v: u8,
        server_url: String,
        token: String,
    }
    let Some(binding) = raw.and_then(|s| serde_json::from_str::<Binding>(s).ok()) else {
        return WidgetAction::Pair;
    };
    let url = address.unwrap_or_default().trim().trim_end_matches('/');
    if binding.v != 1
        || binding.token.trim().is_empty()
        || binding.token.chars().any(char::is_control)
        || binding.server_url.trim().trim_end_matches('/') != url
        || !url::Url::parse(url)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
    {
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
