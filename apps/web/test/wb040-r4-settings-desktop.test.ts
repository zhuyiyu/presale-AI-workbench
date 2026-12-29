import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  confirmDesktopCloseAction,
  DESKTOP_CLOSE_BEHAVIOR_KEY,
  DESKTOP_WIDGET_VISIBLE_KEY,
  loadDesktopCloseBehavior,
  loadDesktopWidgetVisible,
  normalizeDesktopCloseBehavior,
  saveDesktopCloseBehavior,
  saveDesktopWidgetVisible,
} from '../src/lib/desktop-ipc';
import { DesktopCloseConfirmModal } from '../src/components/DesktopCloseConfirmModal';
import { SETTINGS_SECTIONS } from '../src/views/SettingsView';
import { WidgetUnconnectedGuide } from '../src/views/WidgetView';

const readWeb = (rel: string): string => readFileSync(resolve(import.meta.dirname, '../src', rel), 'utf8');

function installMockLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
  (globalThis as unknown as { window?: Record<string, unknown> }).window = { localStorage: mockStorage };
  return store;
}

test('F3-1 SettingsView: reorganizes settings into 6 semantic sections with newsAutoTranslateEn and desktop prefs', () => {
  assert.deepEqual(SETTINGS_SECTIONS.map((s) => s.id), ['ai', 'content', 'desktop', 'schedule', 'security', 'backup']);
  assert.deepEqual(SETTINGS_SECTIONS.map((s) => s.label), [
    'AI 助手与模型', '资讯与学习', '桌面端与悬浮窗', '工作节奏与日历', '账号与安全', '数据备份与迁移',
  ]);
  const src = readWeb('views/SettingsView.tsx');
  for (const token of [
    'data-settings-group="ai"', 'data-settings-group="content"', 'data-settings-group="desktop"',
    'data-settings-group="schedule"', 'data-settings-group="security"', 'data-settings-group="backup"',
    'newsAutoTranslateEn', '英文新闻自动翻译',
    '开启后后台自动翻译英文新闻标题和摘要，正文在详情页按需翻译；会消耗助手额度。',
    'data-settings-desktop-widget="true"', '显示桌面悬浮窗',
    'data-settings-close-behavior="true"', '关闭主窗口时', '完全退出', '最小化到系统托盘',
  ]) {
    assert.ok(src.includes(token), `SettingsView missing: ${token}`);
  }
  assert.ok(!/\bstyle\s*=/.test(src), 'SettingsView must have 0 inline style=');
});

test('F3-2 desktop-ipc: persists widget visibility and close behavior with web fallback and Tauri IPC', async () => {
  const store = installMockLocalStorage();
  assert.equal(loadDesktopWidgetVisible(), true);
  assert.equal(loadDesktopCloseBehavior(), 'ask');
  assert.equal(normalizeDesktopCloseBehavior('invalid'), 'ask');

  assert.equal((await saveDesktopWidgetVisible(false)).ok, true);
  assert.equal(store.get(DESKTOP_WIDGET_VISIBLE_KEY), '0');
  assert.equal(loadDesktopWidgetVisible(), false);

  assert.equal((await saveDesktopCloseBehavior('tray')).ok, true);
  assert.equal(store.get(DESKTOP_CLOSE_BEHAVIOR_KEY), 'tray');
  assert.equal(loadDesktopCloseBehavior(), 'tray');

  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const mockInvoke = async <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    return undefined as T;
  };
  assert.equal((await saveDesktopWidgetVisible(true, mockInvoke)).ok, true);
  assert.equal((await confirmDesktopCloseAction('exit', true, mockInvoke)).ok, true);
  assert.equal(loadDesktopCloseBehavior(), 'exit');
  assert.equal((await confirmDesktopCloseAction('tray', false, mockInvoke)).ok, true);
  assert.equal(loadDesktopCloseBehavior(), 'exit');
  assert.deepEqual(calls, [
    { cmd: 'set_widget_visible', args: { visible: true } },
    { cmd: 'set_close_behavior', args: { behavior: 'exit' } },
    { cmd: 'confirm_desktop_close', args: { action: 'exit', remember: true } },
    { cmd: 'confirm_desktop_close', args: { action: 'minimize_to_tray', remember: false } },
  ]);
});

test('F3-3 DesktopCloseConfirmModal: renders default-selected exit, tray option, remember checkbox, 0 inline styles', () => {
  assert.equal(renderToStaticMarkup(React.createElement(DesktopCloseConfirmModal, { open: false, onClose: () => {} })), '');
  const html = renderToStaticMarkup(React.createElement(DesktopCloseConfirmModal, { open: true, onClose: () => {} }));
  for (const token of ['role="dialog"', 'aria-modal="true"', '关闭主窗口', '完全退出', '最小化到系统托盘', '记住我的选择（可在设置中修改）', '取消', '确定']) {
    assert.ok(html.includes(token), `DesktopCloseConfirmModal missing: ${token}`);
  }
  assert.match(html, /<input[^>]*type="radio"[^>]*value="exit"[^>]*checked=""|<input[^>]*checked=""[^>]*value="exit"/);
  assert.ok(html.includes('class="desktop-close-option is-selected" data-close-option="exit"'));
  assert.ok(!/\bstyle\s*=/.test(html), 'DesktopCloseConfirmModal must emit 0 inline style=');
  assert.ok(readWeb('App.tsx').includes('DesktopCloseConfirmHost'));
});

test('F3-4 WidgetUnconnectedGuide: renders concise unconnected prompt without pairing form and 0 inline styles', () => {
  const html = renderToStaticMarkup(React.createElement(WidgetUnconnectedGuide, { onOpenMainWorkbench: () => {} }));
  for (const token of ['data-widget-unconnected="true"', '尚未连接主工作台', '打开主工作台']) {
    assert.ok(html.includes(token), `WidgetUnconnectedGuide missing: ${token}`);
  }
  assert.ok(!html.includes('个人访问密钥') && !html.includes('工作台地址'));
  assert.ok(!/\bstyle\s*=/.test(html), 'WidgetUnconnectedGuide must emit 0 inline style=');
  assert.ok(readWeb('views/WidgetView.tsx').includes('<WidgetUnconnectedGuide'));
});
