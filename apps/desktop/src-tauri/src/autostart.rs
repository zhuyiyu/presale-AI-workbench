#![cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]

//! Tray autostart toggle.
//!
//! Windows writes only the current user's `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
//! value and never reads, writes, or deletes machine-level entries. Non-Windows keeps the
//! existing `tauri-plugin-autostart` behavior.

use tauri::AppHandle;

const AUTOSTART_ARG: &str = "--minimized";
const STARTUP_APPROVED_ENABLED: [u8; 12] = [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

pub fn build_windows_run_command(exe_path: &str) -> Result<String, String> {
    if exe_path.is_empty() || exe_path.contains(['"', '\0']) {
        return Err(
            "autostart executable path is empty or contains invalid characters".to_string(),
        );
    }
    Ok(format!("\"{exe_path}\" {AUTOSTART_ARG}"))
}

trait CurrentUserAutostartStore {
    fn read_run_value(&self, value_name: &str) -> Result<Option<String>, String>;
    fn write_run_value(&mut self, value_name: &str, command: &str) -> Result<(), String>;
    fn delete_run_value(&mut self, value_name: &str) -> Result<(), String>;
    fn read_startup_approved(&self, value_name: &str) -> Result<Option<Vec<u8>>, String>;
    fn write_startup_approved_enabled(&mut self, value_name: &str) -> Result<(), String>;
}

fn startup_approved_enabled(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return true;
    }
    bytes[bytes.len() - 8..].iter().all(|byte| *byte == 0)
}

fn is_enabled_in(store: &dyn CurrentUserAutostartStore, value_name: &str) -> Result<bool, String> {
    if store.read_run_value(value_name)?.is_none() {
        return Ok(false);
    }
    match store.read_startup_approved(value_name)? {
        Some(bytes) => Ok(startup_approved_enabled(&bytes)),
        None => Ok(true),
    }
}

fn enable_in(
    store: &mut dyn CurrentUserAutostartStore,
    value_name: &str,
    command: &str,
) -> Result<(), String> {
    store.write_run_value(value_name, command)?;
    store.write_startup_approved_enabled(value_name)
}

fn disable_in(store: &mut dyn CurrentUserAutostartStore, value_name: &str) -> Result<(), String> {
    store.delete_run_value(value_name)
}

fn toggle_in(
    store: &mut dyn CurrentUserAutostartStore,
    value_name: &str,
    command: &str,
) -> Result<bool, String> {
    if is_enabled_in(store, value_name)? {
        disable_in(store, value_name)?;
        Ok(false)
    } else {
        enable_in(store, value_name, command)?;
        Ok(true)
    }
}

#[cfg(not(target_os = "windows"))]
pub fn toggle(app: &AppHandle) {
    use tauri_plugin_autostart::ManagerExt;

    let manager = app.autolaunch();
    let enabled = manager.is_enabled().unwrap_or(false);
    if enabled {
        let _ = manager.disable();
    } else {
        let _ = manager.enable();
    }
}

#[cfg(target_os = "windows")]
pub fn toggle(app: &AppHandle) {
    if let Err(error) = toggle_current_user(app) {
        eprintln!("[workbench-desktop] toggle autostart failed: {error}");
    }
}

#[cfg(target_os = "windows")]
fn toggle_current_user(app: &AppHandle) -> Result<(), String> {
    let value_name = app.package_info().name.clone();
    let exe_path = std::env::current_exe()
        .map_err(|error| format!("resolve current executable: {error}"))?
        .to_string_lossy()
        .into_owned();
    let command = build_windows_run_command(&exe_path)?;
    let mut store = WindowsCurrentUserStore;
    toggle_in(&mut store, &value_name, &command)?;
    Ok(())
}

#[cfg(target_os = "windows")]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const STARTUP_APPROVED_SUBKEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

#[cfg(target_os = "windows")]
use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
#[cfg(target_os = "windows")]
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, KEY_WRITE, REG_BINARY,
    REG_OPTION_NON_VOLATILE, REG_SAM_FLAGS, REG_SZ,
};

#[cfg(target_os = "windows")]
struct HkcuKey(HKEY);

#[cfg(target_os = "windows")]
impl Drop for HkcuKey {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
fn registry_error(operation: &str, status: u32) -> String {
    format!("HKCU registry {operation} failed with Win32 error {status}")
}

#[cfg(target_os = "windows")]
fn open_hkcu_key(subkey: &str, access: REG_SAM_FLAGS) -> Result<HkcuKey, u32> {
    let wide_subkey = wide(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            wide_subkey.as_ptr(),
            0,
            access,
            &mut hkey,
        )
    };
    if status != 0 {
        return Err(status);
    }
    if hkey.is_null() {
        return Err(ERROR_FILE_NOT_FOUND);
    }
    Ok(HkcuKey(hkey))
}

#[cfg(target_os = "windows")]
fn query_hkcu_bytes(subkey: &str, value_name: &str) -> Result<Option<Vec<u8>>, String> {
    let key = match open_hkcu_key(subkey, KEY_QUERY_VALUE) {
        Ok(key) => key,
        Err(ERROR_FILE_NOT_FOUND) => return Ok(None),
        Err(status) => return Err(registry_error("open", status)),
    };
    let wide_name = wide(value_name);
    let mut value_type: u32 = 0;
    let mut size: u32 = 0;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            wide_name.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut size,
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != 0 {
        return Err(registry_error("query", status));
    }
    if size == 0 {
        return Ok(Some(Vec::new()));
    }
    let mut data = vec![0u8; size as usize];
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            wide_name.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            data.as_mut_ptr(),
            &mut size,
        )
    };
    if status != 0 {
        return Err(registry_error("query", status));
    }
    data.truncate(size as usize);
    Ok(Some(data))
}

#[cfg(target_os = "windows")]
fn query_hkcu_string(subkey: &str, value_name: &str) -> Result<Option<String>, String> {
    let bytes = match query_hkcu_bytes(subkey, value_name)? {
        Some(bytes) => bytes,
        None => return Ok(None),
    };
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    let end = units
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(units.len());
    Ok(Some(String::from_utf16_lossy(&units[..end])))
}

#[cfg(target_os = "windows")]
fn write_hkcu_string(subkey: &str, value_name: &str, value: &str) -> Result<(), String> {
    let wide_subkey = wide(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    let mut disposition: u32 = 0;
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            wide_subkey.as_ptr(),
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
        return Err(registry_error("create", status));
    }
    let key = HkcuKey(hkey);
    let wide_name = wide(value_name);
    let wide_value = wide(value);
    let byte_len = (wide_value.len() * std::mem::size_of::<u16>()) as u32;
    let status = unsafe {
        RegSetValueExW(
            key.0,
            wide_name.as_ptr(),
            0,
            REG_SZ,
            wide_value.as_ptr() as *const u8,
            byte_len,
        )
    };
    if status != 0 {
        return Err(registry_error("write", status));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn write_hkcu_binary_if_key_exists(
    subkey: &str,
    value_name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let key = match open_hkcu_key(subkey, KEY_WRITE) {
        Ok(key) => key,
        Err(ERROR_FILE_NOT_FOUND) => return Ok(()),
        Err(status) => return Err(registry_error("open", status)),
    };
    let wide_name = wide(value_name);
    let status = unsafe {
        RegSetValueExW(
            key.0,
            wide_name.as_ptr(),
            0,
            REG_BINARY,
            bytes.as_ptr(),
            bytes.len() as u32,
        )
    };
    if status != 0 {
        return Err(registry_error("write", status));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn delete_hkcu_value_if_exists(subkey: &str, value_name: &str) -> Result<(), String> {
    let key = match open_hkcu_key(subkey, KEY_SET_VALUE) {
        Ok(key) => key,
        Err(ERROR_FILE_NOT_FOUND) => return Ok(()),
        Err(status) => return Err(registry_error("open", status)),
    };
    let wide_name = wide(value_name);
    let status = unsafe { RegDeleteValueW(key.0, wide_name.as_ptr()) };
    if status == 0 || status == ERROR_FILE_NOT_FOUND {
        Ok(())
    } else {
        Err(registry_error("delete", status))
    }
}

#[cfg(target_os = "windows")]
struct WindowsCurrentUserStore;

#[cfg(target_os = "windows")]
impl CurrentUserAutostartStore for WindowsCurrentUserStore {
    fn read_run_value(&self, value_name: &str) -> Result<Option<String>, String> {
        query_hkcu_string(RUN_SUBKEY, value_name)
    }

    fn write_run_value(&mut self, value_name: &str, command: &str) -> Result<(), String> {
        write_hkcu_string(RUN_SUBKEY, value_name, command)
    }

    fn delete_run_value(&mut self, value_name: &str) -> Result<(), String> {
        delete_hkcu_value_if_exists(RUN_SUBKEY, value_name)
    }

    fn read_startup_approved(&self, value_name: &str) -> Result<Option<Vec<u8>>, String> {
        query_hkcu_bytes(STARTUP_APPROVED_SUBKEY, value_name)
    }

    fn write_startup_approved_enabled(&mut self, value_name: &str) -> Result<(), String> {
        write_hkcu_binary_if_key_exists(
            STARTUP_APPROVED_SUBKEY,
            value_name,
            &STARTUP_APPROVED_ENABLED,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    const APP_NAME: &str = "Personal Workbench";
    const LEGACY_MACHINE_COMMAND: &str =
        r#""C:\Legacy\personal-workbench-desktop.exe" --minimized"#;

    struct FakeCurrentUserStore {
        run_values: BTreeMap<String, String>,
        startup_approved: BTreeMap<String, Vec<u8>>,
        startup_approved_key_exists: bool,
        unowned_machine_run_values: BTreeMap<String, String>,
        ops: RefCell<Vec<String>>,
    }

    impl FakeCurrentUserStore {
        fn new() -> Self {
            Self {
                run_values: BTreeMap::new(),
                startup_approved: BTreeMap::new(),
                startup_approved_key_exists: true,
                unowned_machine_run_values: BTreeMap::from([(
                    APP_NAME.to_string(),
                    LEGACY_MACHINE_COMMAND.to_string(),
                )]),
                ops: RefCell::new(Vec::new()),
            }
        }
    }

    impl CurrentUserAutostartStore for FakeCurrentUserStore {
        fn read_run_value(&self, value_name: &str) -> Result<Option<String>, String> {
            self.ops.borrow_mut().push(format!("read_run:{value_name}"));
            Ok(self.run_values.get(value_name).cloned())
        }

        fn write_run_value(&mut self, value_name: &str, command: &str) -> Result<(), String> {
            self.ops
                .borrow_mut()
                .push(format!("write_run:{value_name}"));
            self.run_values
                .insert(value_name.to_string(), command.to_string());
            Ok(())
        }

        fn delete_run_value(&mut self, value_name: &str) -> Result<(), String> {
            self.ops
                .borrow_mut()
                .push(format!("delete_run:{value_name}"));
            self.run_values.remove(value_name);
            Ok(())
        }

        fn read_startup_approved(&self, value_name: &str) -> Result<Option<Vec<u8>>, String> {
            self.ops
                .borrow_mut()
                .push(format!("read_startup_approved:{value_name}"));
            if !self.startup_approved_key_exists {
                return Ok(None);
            }
            Ok(self.startup_approved.get(value_name).cloned())
        }

        fn write_startup_approved_enabled(&mut self, value_name: &str) -> Result<(), String> {
            self.ops
                .borrow_mut()
                .push(format!("write_startup_approved:{value_name}"));
            if self.startup_approved_key_exists {
                self.startup_approved
                    .insert(value_name.to_string(), STARTUP_APPROVED_ENABLED.to_vec());
            }
            Ok(())
        }
    }

    #[test]
    fn production_code_never_uses_machine_level_registry_hives() {
        let source = include_str!("autostart.rs");
        let production = source
            .split("#[cfg(test)]")
            .next()
            .expect("test module marker");
        for forbidden in [
            "HKEY_LOCAL_MACHINE",
            "HKEY_USERS",
            "HKEY_CLASSES_ROOT",
            "LOCAL_MACHINE",
        ] {
            assert!(
                !production.contains(forbidden),
                "forbidden machine registry symbol: {forbidden}"
            );
        }
        assert!(production.contains("HKEY_CURRENT_USER"));
    }

    #[test]
    fn windows_command_quotes_executable_and_appends_minimized() {
        assert_eq!(
            build_windows_run_command(
                r"C:\Users\Alice Smith\AppData\Local\Personal Workbench\personal-workbench-desktop.exe"
            )
            .unwrap(),
            r#""C:\Users\Alice Smith\AppData\Local\Personal Workbench\personal-workbench-desktop.exe" --minimized"#
        );
        assert_eq!(
            build_windows_run_command(r"C:\app.exe").unwrap(),
            r#""C:\app.exe" --minimized"#
        );
        for invalid in ["", r#"C:\bad"path.exe"#, "C:\\bad\0path.exe"] {
            assert!(build_windows_run_command(invalid).is_err());
        }
    }

    #[test]
    fn enable_writes_current_user_value_and_startup_marker_only() {
        let mut store = FakeCurrentUserStore::new();
        let command = build_windows_run_command(
            r"C:\Users\Alice Smith\AppData\Local\Personal Workbench\personal-workbench-desktop.exe",
        )
        .unwrap();

        enable_in(&mut store, APP_NAME, &command).unwrap();

        assert_eq!(
            store.run_values.get(APP_NAME).map(String::as_str),
            Some(command.as_str())
        );
        assert_eq!(
            store.startup_approved.get(APP_NAME),
            Some(&STARTUP_APPROVED_ENABLED.to_vec())
        );
        assert_eq!(
            store.ops.borrow().clone(),
            vec![
                format!("write_run:{APP_NAME}"),
                format!("write_startup_approved:{APP_NAME}"),
            ]
        );
        assert_eq!(
            store
                .unowned_machine_run_values
                .get(APP_NAME)
                .map(String::as_str),
            Some(LEGACY_MACHINE_COMMAND)
        );
    }

    #[test]
    fn enabled_state_uses_only_own_current_user_value_and_startup_approval() {
        let mut store = FakeCurrentUserStore::new();
        let command = build_windows_run_command(r"C:\app.exe").unwrap();

        assert!(!is_enabled_in(&store, APP_NAME).unwrap());

        store
            .run_values
            .insert("Outlook".to_string(), "outlook.exe".to_string());
        assert!(!is_enabled_in(&store, APP_NAME).unwrap());

        store.run_values.insert(APP_NAME.to_string(), command);
        store.startup_approved.insert(
            APP_NAME.to_string(),
            vec![0x03, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
        );
        assert!(!is_enabled_in(&store, APP_NAME).unwrap());

        store
            .startup_approved
            .insert(APP_NAME.to_string(), STARTUP_APPROVED_ENABLED.to_vec());
        assert!(is_enabled_in(&store, APP_NAME).unwrap());

        store.startup_approved.remove(APP_NAME);
        assert!(is_enabled_in(&store, APP_NAME).unwrap());

        store
            .startup_approved
            .insert(APP_NAME.to_string(), vec![0x03]);
        assert!(is_enabled_in(&store, APP_NAME).unwrap());

        store.startup_approved_key_exists = false;
        assert!(is_enabled_in(&store, APP_NAME).unwrap());
        assert!(store
            .ops
            .borrow()
            .iter()
            .all(|op| !op.contains("Outlook") && !op.contains("machine")));
    }

    #[test]
    fn disable_removes_only_own_value_and_is_idempotent() {
        let mut store = FakeCurrentUserStore::new();
        store.run_values.insert(
            APP_NAME.to_string(),
            build_windows_run_command(r"C:\app.exe").unwrap(),
        );
        store
            .run_values
            .insert("Outlook".to_string(), "outlook.exe".to_string());
        store
            .startup_approved
            .insert(APP_NAME.to_string(), STARTUP_APPROVED_ENABLED.to_vec());

        disable_in(&mut store, APP_NAME).unwrap();
        disable_in(&mut store, APP_NAME).unwrap();

        assert!(!store.run_values.contains_key(APP_NAME));
        assert_eq!(
            store.run_values.get("Outlook").map(String::as_str),
            Some("outlook.exe")
        );
        assert_eq!(
            store
                .unowned_machine_run_values
                .get(APP_NAME)
                .map(String::as_str),
            Some(LEGACY_MACHINE_COMMAND)
        );
        assert_eq!(
            store.ops.borrow().clone(),
            vec![
                format!("delete_run:{APP_NAME}"),
                format!("delete_run:{APP_NAME}"),
            ]
        );
    }

    #[test]
    fn toggle_transitions_only_current_user_entry_and_preserves_legacy_machine_value() {
        let mut store = FakeCurrentUserStore::new();
        let command = build_windows_run_command(r"C:\app.exe").unwrap();

        assert!(toggle_in(&mut store, APP_NAME, &command).unwrap());
        assert!(is_enabled_in(&store, APP_NAME).unwrap());
        assert_eq!(
            store.run_values.get(APP_NAME).map(String::as_str),
            Some(command.as_str())
        );
        assert_eq!(
            store
                .unowned_machine_run_values
                .get(APP_NAME)
                .map(String::as_str),
            Some(LEGACY_MACHINE_COMMAND)
        );

        assert!(!toggle_in(&mut store, APP_NAME, &command).unwrap());
        assert!(!is_enabled_in(&store, APP_NAME).unwrap());
        assert!(!store.run_values.contains_key(APP_NAME));
        assert_eq!(
            store
                .unowned_machine_run_values
                .get(APP_NAME)
                .map(String::as_str),
            Some(LEGACY_MACHINE_COMMAND)
        );
    }
}
