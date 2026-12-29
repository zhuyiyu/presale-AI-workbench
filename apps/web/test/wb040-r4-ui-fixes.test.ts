import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatQuoteChipPreview,
  formatQuoteChipSourceLabel,
} from '../src/components/AssistantPanel';
import { VaultDraftModal } from '../src/components/NewsKnowledgeArchive';

const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');
const readWeb = (rel: string): string => readFileSync(resolve(WEB_SRC_DIR, rel), 'utf8');

test('F1-C3: AdminView and App replace 电闸 copy with natural 功能模块开关', () => {
  const adminSrc = readWeb('views/AdminView.tsx');
  const appSrc = readWeb('App.tsx');
  assert.ok(!adminSrc.includes('电闸'), 'AdminView must not contain 电闸');
  assert.ok(!appSrc.includes('电闸'), 'App must not contain 电闸');
  assert.ok(adminSrc.includes('功能模块开关'));
  assert.ok(appSrc.includes('功能模块开关'));
});

test('F1-C5: quote chip displays user original text and concise Chinese source label without protocol strings', () => {
  const shortText = '芯片设计公司正在加速转向 RISC-V 架构以降低授权成本';
  assert.equal(formatQuoteChipPreview(shortText), shortText);

  const longText = '这是一段非常长的用户划选新闻原文'.repeat(6);
  const preview = formatQuoteChipPreview(longText, 30);
  assert.equal(Array.from(preview).length, 31);
  assert.ok(preview.endsWith('…'));

  assert.equal(
    formatQuoteChipSourceLabel({ entityType: 'news', entityId: 'n_1', projectId: null, field: 'body', version: 2 }),
    '来自新闻'
  );
  assert.equal(
    formatQuoteChipSourceLabel({ entityType: 'task', entityId: 't_1', projectId: null, field: 'title', version: 1 }),
    '来自任务'
  );

  const panelSrc = readWeb('components/AssistantPanel.tsx');
  assert.ok(!panelSrc.includes('${quoteChip.source.entityType}:${quoteChip.source.entityId}'));
  assert.ok(panelSrc.includes('formatQuoteChipPreview(quoteChip.text)'));
  assert.ok(panelSrc.includes('formatQuoteChipSourceLabel(quoteChip.source)'));
  assert.ok(!/\bstyle\s*=/.test(panelSrc));
});

test('F1-C8/C9: NewsView hides English original title on list cards and renders sticky detail return bar with quick actions', () => {
  const viewSrc = readWeb('views/NewsView.tsx');
  assert.ok(!viewSrc.includes('news-card-original'), 'News list card must not render unnecessary English original title');
  assert.ok(viewSrc.includes('news-detail-top-actions'));
  assert.ok(viewSrc.includes('news-detail-back-btn'));
  assert.ok(viewSrc.includes('← 返回新闻列表'));
  assert.ok(!/\bstyle\s*=/.test(viewSrc));

  const css = readWeb('styles/views-core.css');
  assert.match(css, /\.news-detail-top\s*\{[^}]*position:\s*sticky;[^}]*top:\s*var\(--topbar-height\);/s);
  assert.match(css, /\.news-detail-top-actions\s*\{/);
});

test('F1-C10: VaultDraftModal defaults to safe rich-text Markdown preview with edit toggle and 0 inline styles', () => {
  const md = '# 芯片架构观察\n\n- **要点**：关注功耗与生态\n- <script>alert(1)</script>安全转义\n';
  const html = renderToStaticMarkup(
    React.createElement(VaultDraftModal, {
      draft: md,
      notice: '',
      saving: false,
      error: '',
      onConfirm: () => {},
      onCancel: () => {},
    })
  );
  assert.ok(html.includes('data-vault-preview="rich"'));
  assert.ok(html.includes('md-h1') && html.includes('芯片架构观察'));
  assert.ok(html.includes('<strong>要点</strong>'));
  assert.ok(html.includes('编辑原文'));
  assert.ok(!html.includes('<textarea'), 'Default state should render rich-text preview rather than raw textarea');
  assert.ok(!html.includes('<script>'), 'Rich-text preview must sanitize/escape script tags');
  assert.ok(!/\bstyle\s*=/.test(html), 'VaultDraftModal HTML must contain zero inline style=');
});

test('F1-C11: Today focus removes garish purple pdot-3 and unanchored blue TOP3 fill button', () => {
  const css = readWeb('styles/views-core.css');
  assert.ok(!css.includes('#7c3aed'), 'views-core.css must not use garish purple #7c3aed');
  assert.match(css, /\.pdot-3\s*\{\s*background:\s*var\(--signal-orange\);/s);
  assert.match(
    css,
    /\.today-focus-head-actions\s+\.btn-ai-assist\s*\{[^}]*background:\s*var\(--surface-subtle\);[^}]*color:\s*var\(--ink-primary\);/s
  );
});
