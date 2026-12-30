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
  for (const forbidden of ['save_pairing_token', 'load_pairing_token', 'clear_pairing_token', 'open_main_window', 'pick_local_agent_program', 'clear_local_agent_program', 'restart_sidecar']) {
    assert.ok(!allow.includes(`"${forbidden}"`), `remote capability must not allow ${forbidden}`);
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
