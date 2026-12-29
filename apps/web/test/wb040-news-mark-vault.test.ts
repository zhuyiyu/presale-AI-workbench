import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SELECTION_SCOPE_HINT, addNewsHighlight, deleteNewsHighlight, splitHighlightSegments, validateBodySelection, type NewsHighlight } from '../src/lib/news-highlights';
import { HighlightedNewsText, NewsHighlightsPanel, NewsKnowledgeArchive, VaultDraftModal } from '../src/components/NewsKnowledgeArchive';
const WEB_SRC_DIR = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string): string => readFileSync(resolve(WEB_SRC_DIR, rel), 'utf8');
const render = (type: React.FunctionComponent<any>, props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(type, props));
const hasAll = (html: string, items: string[]) => { for (const item of items) assert.ok(html.includes(item), `missing ${item}`); };
const archiveProps = { archived: false, vaultDraftPath: '', vaultSavedAt: '', knowledgeValue: null, valueBusy: false, valueError: '', savedLoading: false, savedError: '', savedDraft: null, onOpenVault: () => {}, onViewSaved: () => {}, onEvaluate: () => {} };
test('NEWS-MARK-01.001/.004: body selection accepted inside scope, rejected outside/empty with exact hint', () => {
  assert.equal(SELECTION_SCOPE_HINT, '请先在概述或正文中选中文字');
  for (const bad of [null, undefined, { text: '   ', anchorInside: true, focusInside: true }, { text: '正文外文字', anchorInside: false, focusInside: false }, { text: '跨容器选区', anchorInside: true, focusInside: false }]) {
    const res = validateBodySelection(bad); assert.equal(res.ok, false); if (!res.ok) assert.equal(res.message, SELECTION_SCOPE_HINT);
  }
  const ok = validateBodySelection({ text: '  关键段落  ', anchorInside: true, focusInside: true });
  assert.deepEqual(ok, { ok: true, text: '关键段落' });
  const long = validateBodySelection({ text: '长'.repeat(2500), anchorInside: true, focusInside: true });
  assert.ok(long.ok && long.text.length === 2000);
  const source = readSrc('views/NewsView.tsx');
  hasAll(source, ['data-news-capture-scope', 'validateBodySelection', 'setHighlightText(result.text)']);
  assert.ok(!source.includes('dangerouslySetInnerHTML'));
});
test('NEWS-MARK-01.002/.003: highlight add/delete helpers and safe <mark> segmentation escape XSS', () => {
  const created = addNewsHighlight([], { text: '关键段落', note: '要跟进', id: 'hl_test', createdAt: '2026-12-28T00:00:00.000Z' });
  assert.deepEqual([created.length, created[0]!.id, created[0]!.text, created[0]!.note], [1, 'hl_test', '关键段落', '要跟进']);
  assert.equal(addNewsHighlight(created, { text: '关键段落', note: '', id: 'hl_2' }).length, 2);
  const deleted = deleteNewsHighlight(created, 'hl_test');
  assert.deepEqual(deleted, []);
  assert.deepEqual(splitHighlightSegments('前文关键段落后文', created), [{ text: '前文', highlighted: false }, { text: '关键段落', highlighted: true }, { text: '后文', highlighted: false }]);
  assert.deepEqual(splitHighlightSegments('前文关键段落后文', deleted), [{ text: '前文关键段落后文', highlighted: false }]);
  const xssHighlight: NewsHighlight[] = [{ id: 'hl_x', text: '<段落 & "引号"', note: '' }];
  const html = render(HighlightedNewsText, { text: '<script>alert(1)</script>关键<段落 & "引号"', highlights: xssHighlight });
  assert.match(html, /<mark class="news-highlight">&lt;段落 &amp; &quot;引号&quot;<\/mark>/);
  assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  const compSrc = readSrc('components/NewsKnowledgeArchive.tsx');
  assert.ok(compSrc.includes('<mark') && !compSrc.includes('dangerouslySetInnerHTML'));
});
test('NEWS-MARK-01.005: excerpt/annotation panel exposes capture, form, saved list and delete', () => {
  const highlights = addNewsHighlight([], { text: '已存摘录', note: '已存批注', id: 'hl_1', createdAt: '2026-12-28T00:00:00.000Z' });
  const html = render(NewsHighlightsPanel, { highlights, text: '关键段落', note: '补充批注', saving: false, error: '', onTextChange: () => {}, onNoteChange: () => {}, onCapture: () => {}, onSave: () => {}, onDelete: () => {} });
  hasAll(html, ['摘录与批注', '摘录选中文本', '摘录正文', '摘录批注（可选）', '保存摘录', '已存摘录', '批注：已存批注', '删除摘录', 'id="news-highlight-text"', 'id="news-highlight-note"', '关键段落', 'value="补充批注"']);
  const viewSrc = readSrc('views/NewsView.tsx');
  hasAll(viewSrc, ['/state', 'addHighlight', 'deleteHighlightId', 'NewsHighlightsPanel']);
});
test('NEWS-VAULT-01.001..003/.007: archive panel and confirm modal show status, draft, cancel and confirm controls', () => {
  const draft = '# 合成新闻 Alpha\n\n- 来源：合成源\n- 原文链接：https://news.example/a\n\n## 摘录与批注\n\n- 摘录：关键句子\n  - 批注：重点\n';
  const modalHtml = render(VaultDraftModal, { draft, notice: '当前保存在工作台本地笔记草稿目录，不会直接改动正式 Obsidian 库。', saving: false, error: '', onConfirm: () => {}, onCancel: () => {} });
  hasAll(modalHtml, ['存入知识库草稿', '待入库 Markdown 草稿', '关闭', '取消', '确认归档', '不会直接改动正式 Obsidian 库', '合成新闻 Alpha', 'https://news.example/a', '关键句子', '重点']);
  const savingHtml = render(VaultDraftModal, { draft, notice: '', saving: true, error: '写入失败', onConfirm: () => {}, onCancel: () => {} });
  hasAll(savingHtml, ['正在写入…', '写入失败']);
  const unarchivedHtml = render(NewsKnowledgeArchive, archiveProps);
  hasAll(unarchivedHtml, ['知识归档', '未入库', '存入 Obsidian', 'AI 评估知识价值', '收藏不会自动入库']);
  assert.ok(!unarchivedHtml.includes('查看已存草稿'));
  const archivedHtml = render(NewsKnowledgeArchive, { ...archiveProps, archived: true, vaultDraftPath: '/tmp/vault/u/a.md', vaultSavedAt: '2026-12-28T01:00:00.000Z', knowledgeValue: { level: 'high', reason: '覆盖长期知识。', evaluatedAt: '2026-12-28T01:00:00.000Z' }, savedDraft: { path: '/tmp/vault/u/a.md', content: draft } });
  hasAll(archivedHtml, ['已入库', '/tmp/vault/u/a.md', '查看已存草稿', '长期知识价值：高', '覆盖长期知识。', '重新评估知识价值', '已存草稿内容', '关键句子']);
  const viewSrc = readSrc('views/NewsView.tsx');
  hasAll(viewSrc, ['NewsKnowledgeArchive', '/vault/draft', '/vault/confirm', '/vault/saved', 'VaultDraftModal']);
  assert.match(viewSrc, /confirmed:\s*true/);
  const closeSlice = viewSrc.slice(viewSrc.indexOf('const closeVaultModal'), viewSrc.indexOf('const confirmVault'));
  assert.ok(closeSlice.includes('setVaultModalOpen(false)') && !closeSlice.includes('apiFetch'));
});
test('NEWS-VAULT-01.004..006: AI offline error no fake value; archive-note independent without vault modal', () => {
  const offlineHtml = render(NewsKnowledgeArchive, { ...archiveProps, valueError: '助手暂时不可用，无法评估知识价值。' });
  hasAll(offlineHtml, ['助手暂时不可用，无法评估知识价值。', 'AI 评估知识价值']);
  assert.ok(!offlineHtml.includes('长期知识价值：'));
  const viewSrc = readSrc('views/NewsView.tsx');
  const archiveSlice = viewSrc.slice(viewSrc.indexOf('const handleArchive'), viewSrc.indexOf('const handleChat'));
  assert.ok(archiveSlice.includes('/archive-note'));
  assert.ok(!archiveSlice.includes('vault') && !archiveSlice.includes('Vault') && !archiveSlice.includes('Modal'));
  const valueSlice = viewSrc.slice(viewSrc.indexOf('const handleEvaluateValue'), viewSrc.indexOf('const openVaultModal'));
  assert.ok(valueSlice.includes('/value') && valueSlice.includes('setValueError'));
  assert.ok(!valueSlice.includes('level:') && !valueSlice.includes('knowledgeValue:'));
  hasAll(viewSrc, ["filter === 'archived' && !n.archived", '存入随手记']);
});
test('NEWS-VIS-01: news list and detail align to prod baseline while keeping unified highlights+notes card', () => {
  const combinedHtml = render(NewsHighlightsPanel, {
    highlights: [], text: '', note: '', saving: false, error: '',
    onTextChange: () => {}, onNoteChange: () => {}, onCapture: () => {}, onSave: () => {}, onDelete: () => {},
    notesDraft: '个人思考记录', onNotesChange: () => {}, onSaveNotes: () => {},
  });
  hasAll(combinedHtml, ['个人批注', 'id="news-notes-input"', '个人思考记录', '保存笔记', '摘录正文', '保存摘录']);
  const viewSrc = readSrc('views/NewsView.tsx');
  hasAll(viewSrc, ['← 返回新闻列表', 'badge badge-info', '查看原文', 'news-overview-section', 'news-overview-pending', 'news-controls-top', 'news-tags-section', 'notesDraft={notesDraft}']);
  assert.ok(!/\bstyle\s*=/.test(viewSrc), 'NewsView must not contain inline style=');
  const css = readSrc('styles/views-core.css');
  hasAll(css, ['.news-overview-section', 'linear-gradient(135deg, #fbfcff, #f4f6ff)', '.news-overview-pending', '.news-controls-top', '.news-notes-form']);
});
