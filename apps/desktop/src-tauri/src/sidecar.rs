#![cfg(feature = "standalone-sidecar")]

use std::fmt::Write as _;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEFAULT_SIDECAR_PORT: u16 = 18097;
const READY_TIMEOUT: Duration = Duration::from_secs(12);
const SHUTDOWN_HTTP_TIMEOUT: Duration = Duration::from_millis(500);
const CONTROL_HTTP_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_READY_LINE_BYTES: usize = 4096;
const SIDECAR_VERSION: &str = env!("CARGO_PKG_VERSION");

pub(crate) const ALLOWED_CLI_DRIVERS: &[&str] = &["cli_claude", "cli_codex", "cli_opencode"];
pub(crate) fn is_allowed_cli_driver(driver_id: &str) -> bool { ALLOWED_CLI_DRIVERS.contains(&driver_id) }

pub(crate) fn extract_program_display_name(path: &Path) -> String {
    let raw = path.file_stem().or_else(|| path.file_name()).map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let cleaned: String = raw.chars().filter(|c| !c.is_control() && *c != '/' && *c != '\\').collect::<String>().trim().chars().take(80).collect();
    if cleaned.is_empty() { "local-agent".to_string() } else { cleaned }
}

pub(crate) fn build_local_agent_approve_body(driver_id: &str, executable_path: &str, display_name: &str) -> Result<String, String> {
    if !is_allowed_cli_driver(driver_id) { return Err("不支持的本机程序类型".to_string()); }
    if executable_path.is_empty() || executable_path.len() > 1024 || executable_path.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("无效的程序路径".to_string());
    }
    serde_json::to_string(&serde_json::json!({ "action": "approve", "driverId": driver_id, "executablePath": executable_path, "displayName": display_name }))
        .map_err(|e| format!("序列化请求失败: {e}"))
}

pub(crate) fn build_local_agent_clear_body(driver_id: &str) -> Result<String, String> {
    if !is_allowed_cli_driver(driver_id) { return Err("不支持的本机程序类型".to_string()); }
    serde_json::to_string(&serde_json::json!({ "action": "clear", "driverId": driver_id }))
        .map_err(|e| format!("序列化请求失败: {e}"))
}

const SENSITIVE_PARENT_ENVS: &[&str] = &[
    "WB_RELAY_HOST",
    "WB_RELAY_PORT",
    "WB_RELAY_AGENT_TOKEN",
    "WB_STANDALONE_SECRET",
    "WB_STANDALONE_CONTROL_SECRET",
    "WB_LOCAL_AGENT_OWNER_USER_ID",
    "WB_LOCAL_AGENT_ENDPOINT",
    "WB_DISABLE_LOCAL_CLI",
];

#[derive(Deserialize)]
struct ReadyPayload {
    ready: bool,
    pid: u32,
    port: u16,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarHealthStatus {
    pub alive: bool,
    pub port: u16,
    pub pid: u32,
    pub job_bound: bool,
    pub shutting_down: bool,
}

pub struct SidecarHandle {
    pub port: u16,
    pub pid: u32,
    handshake_secret: String,
    control_secret: String,
    pub job_bound: bool,
    shutting_down: AtomicBool,
    child: Mutex<Option<Child>>,
    runtime_files: Mutex<Vec<PathBuf>>,
    #[cfg(target_os = "windows")]
    job_handle: Mutex<isize>,
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` / `\\?\UNC\`)
/// returned by Tauri's `resource_dir()`.
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

#[cfg(target_os = "windows")]
fn create_kill_on_close_job() -> isize {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job: HANDLE = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(job);
            return 0;
        }
        job as isize
    }
}

#[cfg(target_os = "windows")]
fn assign_process_to_job(job_raw: isize, child: &Child) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

    if job_raw == 0 {
        return false;
    }
    unsafe {
        AssignProcessToJobObject(job_raw as HANDLE, child.as_raw_handle() as HANDLE) != 0
    }
}

#[cfg(target_os = "windows")]
fn close_job_handle(job_raw: isize) {
    if job_raw != 0 {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(
                job_raw as windows_sys::Win32::Foundation::HANDLE,
            );
        }
    }
}

fn generate_secret_hex() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf)
        .map_err(|e| format!("Failed to generate OS CSPRNG secret: {e}"))?;
    let mut out = String::with_capacity(64);
    for b in buf {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn generate_distinct_secrets() -> Result<(String, String, String), String> {
    let handshake = generate_secret_hex()?;
    let mut control = generate_secret_hex()?;
    while control == handshake {
        control = generate_secret_hex()?;
    }
    let mut relay = generate_secret_hex()?;
    while relay == handshake || relay == control {
        relay = generate_secret_hex()?;
    }
    Ok((handshake, control, relay))
}

fn post_loopback_control(
    port: u16,
    path: &str,
    control_secret: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<u16, String> {
    let addr = format!("127.0.0.1:{port}")
        .parse::<SocketAddr>()
        .map_err(|_| "无效的本地服务端口".to_string())?;
    let mut stream =
        TcpStream::connect_timeout(&addr, timeout).map_err(|_| "无法连接本地服务".to_string())?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|_| "设置本地服务读取超时失败".to_string())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|_| "设置本地服务写入超时失败".to_string())?;

    let body_bytes = body.unwrap_or("").as_bytes();
    let content_type_header = if body.is_some() {
        "Content-Type: application/json\r\n"
    } else {
        ""
    };
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Workbench-Control: {control_secret}\r\n{content_type_header}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body_bytes.len()
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|_| "发送本地控制请求失败".to_string())?;
    if !body_bytes.is_empty() {
        stream
            .write_all(body_bytes)
            .map_err(|_| "发送本地控制请求体失败".to_string())?;
    }

    let mut buf = [0u8; 512];
    let n = stream
        .read(&mut buf)
        .map_err(|_| "读取本地服务响应失败".to_string())?;
    if n == 0 {
        return Err("本地服务未返回响应".to_string());
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    let status_line = head.lines().next().unwrap_or("");
    let code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "本地服务响应格式异常".to_string())?;
    Ok(code)
}

fn send_graceful_shutdown(port: u16, control_secret: &str) -> bool {
    matches!(
        post_loopback_control(
            port,
            "/api/internal/shutdown",
            control_secret,
            None,
            SHUTDOWN_HTTP_TIMEOUT
        ),
        Ok(202)
    )
}

impl SidecarHandle {
    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn exact_origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn handshake_secret(&self) -> &str {
        &self.handshake_secret
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub fn is_alive(&self) -> bool {
        if self.is_shutting_down() {
            return false;
        }
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.as_mut() {
                return matches!(child.try_wait(), Ok(None));
            }
        }
        false
    }

    pub fn health_status(&self) -> SidecarHealthStatus {
        SidecarHealthStatus {
            alive: self.is_alive(),
            port: self.port,
            pid: self.pid,
            job_bound: self.job_bound,
            shutting_down: self.is_shutting_down(),
        }
    }

    pub fn approve_local_agent_program(&self, driver_id: &str, executable_path: &Path) -> Result<String, String> {
        let path_str = executable_path.to_str().ok_or("程序路径包含无效字符")?;
        let display_name = extract_program_display_name(executable_path);
        let body = build_local_agent_approve_body(driver_id, path_str, &display_name)?;
        let status = post_loopback_control(self.port, "/api/internal/local-agent-path", &self.control_secret, Some(&body), CONTROL_HTTP_TIMEOUT)?;
        if (200..300).contains(&status) { Ok(display_name) } else { Err("本地服务拒绝了所选程序".to_string()) }
    }

    pub fn clear_local_agent_program(&self, driver_id: &str) -> Result<(), String> {
        let body = build_local_agent_clear_body(driver_id)?;
        let status = post_loopback_control(self.port, "/api/internal/local-agent-path", &self.control_secret, Some(&body), CONTROL_HTTP_TIMEOUT)?;
        if (200..300).contains(&status) { Ok(()) } else { Err("本地服务移除程序失败".to_string()) }
    }

    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        eprintln!("[workbench-desktop] sidecar pid={} already exited: {status}", self.pid);
                    }
                    _ => {
                        let requested = send_graceful_shutdown(self.port, &self.control_secret);
                        if !requested {
                            eprintln!(
                                "[workbench-desktop] graceful shutdown request not accepted for sidecar pid={}; waiting up to {}s before force kill",
                                self.pid,
                                SHUTDOWN_WAIT_TIMEOUT.as_secs()
                            );
                        }
                        let start = Instant::now();
                        let mut exited = false;
                        while start.elapsed() < SHUTDOWN_WAIT_TIMEOUT {
                            match child.try_wait() {
                                Ok(Some(status)) => {
                                    if status.success() {
                                        eprintln!("[workbench-desktop] sidecar pid={} exited cleanly ({status})", self.pid);
                                    } else {
                                        eprintln!("[workbench-desktop] sidecar pid={} exited abnormally ({status})", self.pid);
                                    }
                                    exited = true;
                                    break;
                                }
                                Ok(None) => thread::sleep(Duration::from_millis(50)),
                                Err(_) => break,
                            }
                        }
                        if !exited {
                            eprintln!(
                                "[workbench-desktop] sidecar pid={} did not exit within {}s; force killing",
                                self.pid,
                                SHUTDOWN_WAIT_TIMEOUT.as_secs()
                            );
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        }
        if let Ok(mut files) = self.runtime_files.lock() {
            for path in files.drain(..) {
                let owned_by_this_instance = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .map(|value| {
                        let pid_match = value.get("pid").and_then(|v| v.as_u64()) == Some(u64::from(self.pid));
                        let port_match = value.get("port").and_then(|v| v.as_u64()) == Some(u64::from(self.port));
                        pid_match && port_match
                    })
                    .unwrap_or(false);
                if owned_by_this_instance {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        #[cfg(target_os = "windows")]
        if let Ok(mut jguard) = self.job_handle.lock() {
            if *jguard != 0 {
                close_job_handle(*jguard);
                *jguard = 0;
            }
        }
    }
}

impl Drop for SidecarHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn format_utc_iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn write_runtime_file(path: &Path, json_bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp_name = format!(
        "{}.tmp.{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("runtime.json"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    std::fs::write(&tmp_path, json_bytes).map_err(|e| e.to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
    }

    #[cfg(target_os = "windows")]
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }

    if std::fs::rename(&tmp_path, path).is_err() {
        std::fs::write(path, json_bytes).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp_path);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

/// Writes non-secret discovery metadata consumed by local CLI / MCP clients.
fn write_runtime_metadata(data_dir: &Path, port: u16, pid: u32) -> Vec<PathBuf> {
    let payload = serde_json::json!({
        "baseUrl": format!("http://127.0.0.1:{port}"),
        "port": port,
        "pid": pid,
        "version": SIDECAR_VERSION,
        "edition": "personal",
        "startedAt": format_utc_iso_now(),
    });
    let Ok(json_bytes) = serde_json::to_vec(&payload) else {
        return Vec::new();
    };

    let mut targets = vec![data_dir.join("runtime.json")];
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let home_runtime = PathBuf::from(home).join(".workbench").join("runtime.json");
        if !targets.contains(&home_runtime) {
            targets.push(home_runtime);
        }
    }

    let mut written = Vec::new();
    for target in targets {
        if write_runtime_file(&target, &json_bytes).is_ok() {
            written.push(target);
        }
    }
    written
}

fn resolve_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let exe = strip_verbatim_prefix(exe);
        if let Some(parent) = exe.parent() {
            let portable = parent.join("data");
            if portable.exists() || std::fs::create_dir_all(&portable).is_ok() {
                return strip_verbatim_prefix(portable);
            }
        }
    }
    strip_verbatim_prefix(
        app.path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("./data"))
            .join("data"),
    )
}

fn read_ready_line_bounded(stdout: ChildStdout, timeout: Duration) -> Result<ReadyPayload, String> {
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout).take((MAX_READY_LINE_BYTES + 1) as u64);
        let mut line = String::new();
        let res = match reader.read_line(&mut line) {
            Ok(0) => Err("Sidecar stdout closed before emitting ready JSON".to_string()),
            Ok(_) if line.len() > MAX_READY_LINE_BYTES => {
                Err("Sidecar ready JSON exceeded 4 KiB bound".to_string())
            }
            Ok(_) if !line.ends_with('\n') => {
                Err("Sidecar ready JSON missing trailing newline".to_string())
            }
            Ok(_) => Ok(line),
            Err(e) => Err(format!("Failed reading sidecar stdout: {e}")),
        };
        let _ = tx.send(res);
    });

    let line = rx
        .recv_timeout(timeout)
        .map_err(|_| "Timed out waiting for sidecar ready JSON on stdout".to_string())??;
    serde_json::from_str::<ReadyPayload>(line.trim())
        .map_err(|e| format!("Invalid sidecar ready JSON: {e}"))
}

fn wait_for_health_verified(
    port: u16,
    expected_version: &str,
    timeout: Duration,
) -> Result<(), String> {
    let start = Instant::now();
    let Ok(addr) = format!("127.0.0.1:{port}").parse::<SocketAddr>() else {
        return Err(format!("Invalid sidecar port: {port}"));
    };
    while start.elapsed() < timeout {
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
            let req = format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut buf = Vec::with_capacity(512);
                let mut chunk = [0u8; 512];
                while buf.len() < 4096 {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        Err(_) => break,
                    }
                }
                let resp = String::from_utf8_lossy(&buf);
                if let Some((head, body)) = resp.split_once("\r\n\r\n") {
                    let status_line = head.lines().next().unwrap_or("");
                    if status_line.starts_with("HTTP/1.1 200")
                        || status_line.starts_with("HTTP/1.0 200")
                    {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(body.trim()) {
                            let ok = val.get("ok").and_then(|v| v.as_bool()) == Some(true);
                            let version_ok = val.get("version").and_then(|v| v.as_str())
                                == Some(expected_version);
                            if ok && version_ok {
                                return Ok(());
                            }
                            return Err("Sidecar /health failed mutual identity check".to_string());
                        }
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(120));
    }
    Err("Sidecar /health check timed out".to_string())
}

fn kill_and_reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn resolve_resource_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("resources"));
        candidates.push(res_dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("resources"));
            candidates.push(parent.to_path_buf());
        }
    }
    for candidate in candidates {
        if candidate.join("server.mjs").exists() && candidate.join("web").exists() {
            return Ok(strip_verbatim_prefix(candidate));
        }
    }
    app.path()
        .resource_dir()
        .map(strip_verbatim_prefix)
        .map_err(|e| format!("Failed to locate Tauri resource_dir: {e}"))
}

pub fn spawn_embedded_sidecar(app: &AppHandle) -> Result<SidecarHandle, String> {
    let res_dir = strip_verbatim_prefix(resolve_resource_dir(app)?);
    let node_bin = if cfg!(target_os = "windows") {
        res_dir.join("node.exe")
    } else {
        PathBuf::from("node")
    };
    let server_mjs = res_dir.join("server.mjs");
    let web_dist = res_dir.join("web");
    if !Path::new(&server_mjs).exists() {
        return Err(format!("Missing embedded server.mjs at {:?}", server_mjs));
    }

    let data_dir = resolve_data_dir(app);
    let _ = std::fs::create_dir_all(&data_dir);
    let db_path = data_dir.join("workbench-v3.sqlite");
    let (handshake_secret, control_secret, relay_token) = generate_distinct_secrets()?;

    #[cfg(target_os = "windows")]
    let mut job_handle = create_kill_on_close_job();
    #[cfg(target_os = "windows")]
    let mut job_bound = job_handle != 0;
    #[cfg(not(target_os = "windows"))]
    let job_bound = true;

    let stderr_stdio = std::fs::File::create(data_dir.join("sidecar-last.log"))
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());

    let mut cmd = Command::new(&node_bin);
    for key in SENSITIVE_PARENT_ENVS {
        cmd.env_remove(key);
    }
    cmd.arg(&server_mjs)
        .current_dir(&res_dir)
        .env("WB_EDITION", "personal")
        .env("WB_HOST", "127.0.0.1")
        .env("WB_PORT", DEFAULT_SIDECAR_PORT.to_string())
        .env("WB_DB_PATH", db_path.to_string_lossy().as_ref())
        .env("WB_STATIC_DIR", web_dist.to_string_lossy().as_ref())
        .env("WB_STANDALONE_DESKTOP", "1")
        .env("WB_STANDALONE_SECRET", &handshake_secret)
        .env("WB_STANDALONE_CONTROL_SECRET", &control_secret)
        .env("WB_RELAY_AGENT_TOKEN", &relay_token)
        .env("WB_NEWS_DELIVERY", "disabled")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(stderr_stdio);

    if !job_bound {
        eprintln!("[workbench-desktop] WARNING: Windows Job Object unavailable; disabling local CLI");
        cmd.env("WB_DISABLE_LOCAL_CLI", "1");
    }

    let skills_dir = res_dir.join("skills").join("agent-workbench");
    if skills_dir.exists() {
        cmd.env("WB_SKILLS_DIR", skills_dir.to_string_lossy().as_ref());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        #[cfg(target_os = "windows")]
        if job_handle != 0 {
            close_job_handle(job_handle);
        }
        format!("Failed to spawn embedded Node sidecar: {e}")
    })?;

    #[cfg(target_os = "windows")]
    if job_bound && !assign_process_to_job(job_handle, &child) {
        eprintln!("[workbench-desktop] WARNING: failed to assign sidecar to Job Object; job_bound=false");
        close_job_handle(job_handle);
        job_handle = 0;
        job_bound = false;
    }

    let child_pid = child.id();
    let deadline = Instant::now() + READY_TIMEOUT;
    let stdout = match child.stdout.take() {
        Some(out) => out,
        None => {
            kill_and_reap(&mut child);
            #[cfg(target_os = "windows")]
            if job_handle != 0 {
                close_job_handle(job_handle);
            }
            return Err("Failed to capture sidecar stdout pipe".to_string());
        }
    };

    let ready = match read_ready_line_bounded(stdout, READY_TIMEOUT) {
        Ok(r) => r,
        Err(e) => {
            kill_and_reap(&mut child);
            #[cfg(target_os = "windows")]
            if job_handle != 0 {
                close_job_handle(job_handle);
            }
            return Err(e);
        }
    };

    let alive = matches!(child.try_wait(), Ok(None));
    let cleanup = |c: &mut Child| {
        kill_and_reap(c);
        #[cfg(target_os = "windows")]
        if job_handle != 0 {
            close_job_handle(job_handle);
        }
    };
    if !ready.ready || ready.pid != child_pid || ready.port == 0 || ready.version != SIDECAR_VERSION || !alive {
        cleanup(&mut child);
        return Err("Sidecar ready handshake failed validation (pid/port/version/alive)".to_string());
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() || wait_for_health_verified(ready.port, SIDECAR_VERSION, remaining).is_err() {
        cleanup(&mut child);
        return Err("Embedded sidecar failed /health verification within 12s".to_string());
    }

    let runtime_files = write_runtime_metadata(&data_dir, ready.port, child_pid);
    Ok(SidecarHandle {
        port: ready.port,
        pid: child_pid,
        handshake_secret,
        control_secret,
        job_bound,
        shutting_down: AtomicBool::new(false),
        child: Mutex::new(Some(child)),
        runtime_files: Mutex::new(runtime_files),
        #[cfg(target_os = "windows")]
        job_handle: Mutex::new(job_handle),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_driver_whitelist_accepts_only_known_drivers() {
        assert!(is_allowed_cli_driver("cli_claude"));
        assert!(is_allowed_cli_driver("cli_codex"));
        assert!(is_allowed_cli_driver("cli_opencode"));
        assert!(!is_allowed_cli_driver("openai_compat"));
        assert!(!is_allowed_cli_driver("disabled"));
        assert!(!is_allowed_cli_driver("cli_bash"));
        assert!(!is_allowed_cli_driver(""));
    }

    #[test]
    fn extract_display_name_strips_extension_control_chars_and_separators() {
        assert_eq!(
            extract_program_display_name(Path::new("/usr/local/bin/claude.exe")),
            "claude"
        );
        assert_eq!(
            extract_program_display_name(Path::new("codex\x07.cmd")),
            "codex"
        );
        let weird = extract_program_display_name(Path::new("my/tool\r\n.bat"));
        assert!(!weird.contains('/'));
        assert!(!weird.contains('\\'));
        assert!(!weird.chars().any(|c| c.is_control()));
        assert_eq!(extract_program_display_name(Path::new("")), "local-agent");
    }

    #[test]
    fn build_local_agent_bodies_validate_driver_and_shape() {
        let approve =
            build_local_agent_approve_body("cli_claude", r"C:\Tools\claude.exe", "claude")
                .expect("approve body should succeed");
        let v: serde_json::Value = serde_json::from_str(&approve).unwrap();
        assert_eq!(v["action"], "approve");
        assert_eq!(v["driverId"], "cli_claude");
        assert_eq!(v["executablePath"], r"C:\Tools\claude.exe");
        assert_eq!(v["displayName"], "claude");

        assert!(build_local_agent_approve_body("unknown", r"C:\a.exe", "a").is_err());
        assert!(build_local_agent_approve_body("cli_codex", "bad\npath.exe", "bad").is_err());

        let clear = build_local_agent_clear_body("cli_opencode").expect("clear body should succeed");
        let cv: serde_json::Value = serde_json::from_str(&clear).unwrap();
        assert_eq!(cv["action"], "clear");
        assert_eq!(cv["driverId"], "cli_opencode");
        assert!(build_local_agent_clear_body("invalid").is_err());
    }
}
