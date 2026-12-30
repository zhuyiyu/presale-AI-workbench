import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DESKTOP_PAIRING_CHANGED_EVENT } from '../src/lib/desktop-ipc';

const root = resolve(import.meta.dirname, '../../..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

test('cloud-thin pairing change event syncs widget and keeps remote ACL minimal/revocable', () => {
  assert.equal(DESKTOP_PAIRING_CHANGED_EVENT, 'wb://pairing-changed');
  const widget = read('apps/web/src/views/WidgetView.tsx');
  for (const token of ['listenTauriEvent(DESKTOP_PAIRING_CHANGED_EVENT', 'loadWidgetConnectionAsync({ useCredentialStore: true })', 'setConn({ serverUrl: persisted.serverUrl, token: persisted.token })', 'setAuthRequired(false)', 'setShowConnectForm(false)']) {
    assert.ok(widget.includes(token), `WidgetView missing ${token}`);
  }
  assert.ok(!/\bstyle\s*=/.test(widget), 'WidgetView must keep zero inline styles');

  const rust = read('apps/desktop/src-tauri/src/main.rs');
  for (const token of ['const CLOUD_PAIRING_CHANGED_EVENT: &str = "wb://pairing-changed";', 'emit_to("widget", CLOUD_PAIRING_CHANGED_EVENT', '.local(false)', '.remote(origin.to_string())', '.windows(["main"])', 'const CLOUD_REMOTE_ALLOW_PERMISSIONS', 'const CLOUD_REMOTE_DENY_PERMISSIONS', '"allow-cloud-thin-remote"', '"deny-cloud-thin-remote"', 'restore_cloud_pairing_on_startup', 'revoke_cloud_origin_capability']) {
    assert.ok(rust.includes(token), `main.rs missing ${token}`);
  }
  assert.ok(!rust.includes('http://127.0.0.1:*'));

  const toml = read('apps/desktop/src-tauri/permissions/desktop-commands.toml');
  const block = (identifier: string) => {
    const start = toml.indexOf(`identifier = "${identifier}"`);
    assert.ok(start >= 0, `missing ${identifier}`);
    const next = toml.indexOf('[[permission]]', start);
    return toml.slice(start, next === -1 ? undefined : next);
  };
  const allow = block('allow-cloud-thin-remote');
  const deny = block('deny-cloud-thin-remote');
  for (const command of ['send_desktop_notification', 'send_shutdown_reminder', 'set_widget_visible', 'set_close_behavior', 'confirm_desktop_close']) {
    assert.ok(allow.includes(`"${command}"`), `allow missing ${command}`);
    assert.ok(deny.includes(`"${command}"`), `deny missing ${command}`);
  }
  for (const forbidden of ['save_pairing_token', 'load_pairing_token', 'clear_pairing_token', 'restart_for_pairing', 'open_main_window', 'pick_local_agent_program', 'clear_local_agent_program', 'restart_sidecar']) {
    assert.ok(!allow.includes(`"${forbidden}"`), `remote capability must not allow ${forbidden}`);
    assert.ok(!deny.includes(`"${forbidden}"`), `remote deny capability must not list ${forbidden}`);
  }
  assert.ok(block('allow-desktop-commands').includes('"restart_for_pairing"'), 'local shell permission must allow restart_for_pairing');

  const saveRust = rust.slice(rust.indexOf('fn save_pairing_token'), rust.indexOf('fn load_pairing_token'));
  const deferred = saveRust.slice(saveRust.indexOf('if is_cloud_origin_revoked(&app, &target_origin)'), saveRust.indexOf('if let Err(e) = ensure_cloud_origin_capability'));
  assert.ok(deferred.includes('return Ok(true);'), 'revoked origin must defer restart with Ok(true)');
  assert.ok(!deferred.includes('restart_cloud_app'), 'save_pairing_token must not restart before frontend persists');
  const restartFn = rust.slice(rust.indexOf('fn restart_for_pairing'), rust.indexOf('fn load_pairing_token'));
  for (const token of ['ensure_shell_caller(&window)?', 'validate_cloud_pairing', 'recovery: Option<bool>', 'recover_revoked_pairing_and_restart(&app', 'restart_cloud_app(&app)']) {
    assert.ok(restartFn.includes(token), `restart_for_pairing missing ${token}`);
  }
  const recoveryFn = rust.slice(rust.indexOf('fn run_cloud_recovery'), rust.indexOf('fn snapshot_cloud_recovery_origins'));
  for (const token of ['confirm_revoked', 'clear_trust', 'return_to_shell', 'restart', 'CloudRecoveryOutcome::ExitUnconfirmed']) {
    assert.ok(recoveryFn.includes(token), `run_cloud_recovery missing ${token}`);
  }
  const recoverFn = rust.slice(rust.indexOf('fn recover_revoked_pairing_and_restart'), rust.indexOf('fn set_paired_cloud_origin'));
  assert.ok(recoverFn.includes('app.exit(1)'), 'unconfirmed revocation must exit the process');
  for (const token of ['revoke_cloud_origin_capability', 'confirm_cloud_origin_revoked', 'clear_cloud_runtime_trust', 'return_cloud_recovery_to_shell', 'restart_cloud_app']) {
    assert.ok(recoverFn.includes(token), `recover_revoked_pairing_and_restart missing ${token}`);
  }
  assert.ok(!recoverFn.includes('ensure_cloud_origin_capability'), 'recovery must never grant a revoked origin in the current process');
  assert.ok(rust.includes('restore_cloud_pairing_on_startup(app.handle())?;'), 'startup restore failure must propagate');
  assert.ok(rust.includes('restart_for_pairing,'), 'restart_for_pairing must be registered in invoke_handler');
  assert.ok(rust.includes('fn normalize_shell_root_url'), 'shell URL capture must validate shell origin');
  assert.ok(rust.includes('fn resolve_main_shell_url'), 'shell URL navigation must fallback from about:blank');
  assert.ok(rust.includes('normalize_shell_root_url(url.as_str())'), 'setup must ignore non-shell URLs like about:blank');

  const queue = read('apps/web/src/lib/offline/sync-queue.ts');
  const saveAsync = queue.slice(queue.indexOf('export async function saveWidgetConnectionAsync('), queue.indexOf('export async function saveWidgetConnectionLocked('));
  const writeAt = saveAsync.indexOf("saveWidgetConnectionTo({ serverUrl, token: '' }, storage, true)");
  const restartAt = saveAsync.indexOf('backend.restartPairingSession()');
  assert.ok(writeAt > 0 && restartAt > writeAt, 'localStorage address and pairing version must persist before restart');
  for (const token of ["'restartRequired' in restoreRes && restoreRes.restartRequired === true", 'backend.restartPairingSession({ recovery: true })', 'pairingUnavailable: true', '已恢复原配对并重启']) {
    assert.ok(saveAsync.includes(token), `write-failure recovery missing ${token}`);
  }
});

test('cloud-thin EOD reminder remains single-owner and never steals focus', () => {
  const app = read('apps/web/src/App.tsx');
  const desktop = read('apps/web/src/lib/desktop.ts');
  assert.ok(app.includes('sendShutdownReminderWithResult(title, body, false)'));
  assert.ok(app.includes("subscribeDesktopShutdownReminder(() => {"));
  assert.ok(app.includes('eodCheckRef.current?.({ notify: false })'));
  assert.ok(desktop.includes('focusMain = false'));
  assert.ok(desktop.includes("await fn('send_shutdown_reminder', { title, body, focusMain });"));
  assert.ok(!read('apps/web/src/store/useWorkbenchStore.tsx').includes('下班总结已就绪'));
  assert.ok(!read('apps/web/src/views/WidgetView.tsx').includes('下班总结已就绪'));
});
