import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VaultDraftModal } from '../src/components/NewsKnowledgeArchive';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WEB_SRC_DIR = resolve(REPO_ROOT, 'apps/web/src');
const readWeb = (rel: string): string => readFileSync(resolve(WEB_SRC_DIR, rel), 'utf8');
const readRepo = (rel: string): string => readFileSync(resolve(REPO_ROOT, rel), 'utf8');
const viewsCss = (): string => readWeb('styles/views-core.css');
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function cssRule(css: string, selector: string): string {
  const match = css.match(new RegExp(`${escapeRegExp(selector)}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `CSS rule missing for ${selector}`);
  return match![1]!;
}
const assertNoInlineStyle = (src: string, label: string) => {
  assert.ok(!/\bstyle\s*=/.test(src), `${label} must not contain inline style=`);
};

test('R2-UI-01: settings splits calendar and password sections, hides external calendar sync switch in OSS 0.4.0, and keeps manual .ics import', () => {
  const src = readWeb('views/SettingsView.tsx');
  for (const forbidden of ['外部日历定时同步', 'iCal / 飞书', '服务端日历文件同步', 'plugins.calendarSync', 'calendarSync', '日历与登录密码']) {
    assert.ok(!src.includes(forbidden), `SettingsView must hide ${forbidden}`);
  }
  for (const text of ['data-settings-card="calendar"', '<h2>日历</h2>', 'data-settings-card="password"', '<h2>登录密码</h2>', '/api/workspace/sync-ical', '导入 Outlook / 飞书日历（.ics）', '修改个人登录密码']) {
    assert.ok(src.includes(text), `SettingsView missing ${text}`);
  }
  assertNoInlineStyle(src, 'SettingsView');
});

test('R2-UI-02: news vault draft modal renders standard dialog and NewsView wires Esc + backdrop close', () => {
  const html = renderToStaticMarkup(
    React.createElement(VaultDraftModal, { draft: '# 标题\n正文', notice: '', saving: false, error: '', onConfirm: () => {}, onCancel: () => {} })
  );
  for (const token of ['news-modal-backdrop', 'news-modal', 'role="dialog"', 'aria-modal="true"', 'news-modal-head', 'news-modal-actions', '存入知识库草稿', '确认归档', '取消', '关闭', '不会直接改动正式 Obsidian 库']) {
    assert.ok(html.includes(token), `modal markup missing ${token}`);
  }
  assert.ok(html.includes('class="btn primary"') && html.includes('class="btn"'), 'modal must keep primary/secondary button hierarchy');
  assertNoInlineStyle(html, 'VaultDraftModal html');

  const viewSrc = readWeb('views/NewsView.tsx');
  for (const token of ['<VaultDraftModal', "'Escape'", "removeEventListener('keydown'", 'news-modal-backdrop', 'closeVaultModal']) {
    assert.ok(viewSrc.includes(token), `NewsView missing ${token}`);
  }
  assertNoInlineStyle(viewSrc, 'NewsView');

  const css = viewsCss();
  const backdrop = cssRule(css, '.news-modal-backdrop');
  assert.match(backdrop, /position:\s*fixed/);
  assert.match(backdrop, /inset:\s*0/);
  const card = cssRule(css, '.news-modal');
  assert.match(card, /position:\s*fixed/);
  assert.match(card, /box-sizing:\s*border-box/);
  assert.match(cssRule(css, '.news-vault-modal-host'), /display:\s*contents/);
});

test('R2-UI-03: unverified quote chip wraps inside composer box and Enter/Shift+Enter hint is rendered', () => {
  const panel = readWeb('components/AssistantPanel.tsx');
  assert.ok(panel.includes('awareness-quote-text'), 'chip label must sit in wrappable span');
  assert.ok(panel.includes('composer-keyboard-hint') && panel.includes('Enter 发送 · Shift+Enter 换行'), 'keyboard hint must be rendered');
  assertNoInlineStyle(panel, 'AssistantPanel');

  const css = viewsCss();
  const chip = cssRule(css, '.composer-box .composer-awareness .awareness-quote');
  for (const decl of [/max-width:\s*100%/, /box-sizing:\s*border-box/, /white-space:\s*normal/, /word-break:\s*break-word/, /min-width:\s*0/]) {
    assert.match(chip, decl);
  }
  assert.match(cssRule(css, '.composer-box .composer-awareness'), /flex-wrap:\s*wrap/);
  assert.match(cssRule(css, '.composer-box .composer-keyboard-hint'), /white-space:\s*nowrap/);
});

test('R2-UI-04: V2 visual polish selectors exist and L3 P2 paths / internal codes are cleaned', () => {
  const css = viewsCss();
  for (const selector of [
    '.quote-toolbar[role="toolbar"]', '.news-highlight-list', '.news-highlight-item', '.news-value-box', '.news-saved-draft',
    '.doc-modal-card', '.conflict-col', '.widget-section[aria-label="本周待办"] .widget-group-label', '.widget-section[aria-label="本周待办"] .widget-group-count',
  ]) {
    assert.ok(css.includes(selector), `polish selector missing: ${selector}`);
  }

  const apps = readWeb('views/AppsView.tsx');
  assert.ok(apps.includes('placeholder="如：本地文档整理"') && !apps.includes('思源笔记'));
  assertNoInlineStyle(apps, 'AppsView');

  const app = readWeb('App.tsx');
  assert.ok(!app.includes('(e798)') && app.includes('<SelectionQuoteToolbar'));
  const aiRoute = readRepo('apps/api/src/routes/ai.ts');
  assert.ok(!aiRoute.includes('wb-040') && !aiRoute.includes('/tmp/'), 'ai.ts comments must drop ticket id and temp paths');
  const doc = readRepo('docs/wb-040-selection-decision-table.md');
  for (const bad of ['/tmp/', 'wb-040', 'e795', 'e798']) {
    assert.ok(!doc.includes(bad), `decision table doc still contains ${bad}`);
  }
});
