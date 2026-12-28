import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  applySavedDocument, beginDocumentConflict, buildConflictSavePayload, buildMergeBothMarkdown,
  cancelOverwriteConfirm, createDocumentEditorState, formatVersionLabel, formatVersionTime,
  loadVersionIntoDraft, markDraft, requestOverwriteConfirm, resolveConflictByAdoptingServer,
  sortVersionHistoryDesc,
} from '../src/lib/document-versions';
import { DocumentVersionModalView } from '../src/components/DocumentVersionModal';

const SRC = resolve(import.meta.dirname, '../src');
const readSrc = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
const history = [
  { version: 1, markdown: '# 旧稿 v1', created_at: '2026-12-28T09:00:00.000Z' },
  { version: 2, markdown: '# 当前 v2', created_at: '2026-12-28T10:00:00.000Z' },
];

test('DOC-VER pure: version formatting, history sorting, load-into-editor stays unsaved draft', () => {
  assert.equal(formatVersionLabel(2), 'v2');
  assert.match(formatVersionTime('2026-12-28T10:00:00.000Z'), /^2026-12-28 10:00/);
  assert.equal(formatVersionTime(''), '—');
  assert.deepEqual(sortVersionHistoryDesc(history).map((h) => h.version), [2, 1]);
  const state = createDocumentEditorState({
    projectId: 'p1', taskId: 't1', document: { version: 2, markdown: '# 当前 v2' }, history,
  });
  assert.deepEqual([state.version, state.draft, state.history.map((h) => h.version)], [2, '# 当前 v2', [2, 1]]);
  const loaded = loadVersionIntoDraft(state, 1);
  assert.deepEqual(
    [loaded.draft, loaded.version, loaded.serverMarkdown, loaded.unsavedNotice, loaded.history.length],
    ['# 旧稿 v1', 2, '# 当前 v2', true, 2]
  );
  assert.equal(loadVersionIntoDraft(state, 99), state);
});

test('DOC-VER pure: conflict columns, merge/adopt/overwrite payloads and overwrite confirmation', () => {
  const base = createDocumentEditorState({
    projectId: 'p1', taskId: 't1', document: { version: 1, markdown: '# 旧稿 v1' }, history: [history[0]],
  });
  const conflictState = beginDocumentConflict(markDraft(base, 'LOCAL_EDIT'), { version: 2, markdown: 'SERVER_V2' });
  assert.deepEqual(conflictState.conflict, {
    baseVersion: 1, serverVersion: 2, serverMarkdown: 'SERVER_V2', localDraft: 'LOCAL_EDIT',
  });
  const merged = buildMergeBothMarkdown(conflictState.conflict!);
  assert.ok(merged.includes('SERVER_V2') && merged.includes('LOCAL_EDIT'));
  assert.match(merged, /服务器版本.*v2/);
  assert.match(merged, /本地修改/);
  const mergePayload = buildConflictSavePayload(conflictState.conflict!, { projectId: 'p1', taskId: 't1' }, 'merge');
  assert.deepEqual(mergePayload, { projectId: 'p1', taskId: 't1', baseVersion: 2, markdown: merged });
  const overwritePayload = buildConflictSavePayload(conflictState.conflict!, { projectId: 'p1', taskId: 't1' }, 'overwrite');
  assert.deepEqual(overwritePayload, { projectId: 'p1', taskId: 't1', baseVersion: 2, markdown: 'LOCAL_EDIT' });

  const confirmReq = requestOverwriteConfirm(conflictState);
  const cancelled = cancelOverwriteConfirm(confirmReq);
  assert.deepEqual([confirmReq.pendingOverwriteConfirm, cancelled.pendingOverwriteConfirm, Boolean(cancelled.conflict)], [true, false, true]);
  assert.equal(markDraft(conflictState, 'LOCAL_EDIT_2').conflict?.localDraft, 'LOCAL_EDIT_2');
  const adopted = resolveConflictByAdoptingServer(conflictState);
  assert.deepEqual(
    [adopted.version, adopted.draft, adopted.serverMarkdown, adopted.conflict, adopted.localReplaced, adopted.history.length],
    [2, 'SERVER_V2', 'SERVER_V2', null, true, 1]
  );
  const saved = applySavedDocument(conflictState, { version: 3, markdown: merged }, [
    { version: 3, markdown: merged, created_at: '2026-12-28T11:00:00.000Z' }, ...history,
  ]);
  assert.deepEqual(
    [saved.version, saved.draft, saved.conflict, saved.preview, saved.history.map((h) => h.version)],
    [3, merged, null, false, [3, 2, 1]]
  );
});

test('DOC-VER UI: titles, history list, conflict two columns and three actions without inline styles', () => {
  const state = createDocumentEditorState({
    projectId: 'p1', taskId: 't1', document: { version: 2, markdown: '# 当前 v2' }, history,
  });
  const baseProps = {
    projectName: '隔离项目', taskId: 't1', taskTitle: '子任务甲', state, loading: false, error: '', saving: false,
    onDraftChange: () => {}, onTogglePreview: () => {}, onSave: () => {}, onLoadVersion: () => {},
    onAdoptServer: () => {}, onMergeBoth: () => {}, onRequestOverwrite: () => {}, onCancelOverwrite: () => {},
    onConfirmOverwrite: () => {}, onClose: () => {},
  };
  const render = (overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(React.createElement(DocumentVersionModalView, { ...baseProps, ...overrides }));

  const taskHtml = render();
  for (const text of ['子任务 Markdown 文档 · 版本记录', '子任务甲', '版本历史', 'v2', 'v1', '载入编辑区', '保存新版本', '当前服务器版本 v2']) {
    assert.ok(taskHtml.includes(text), text);
  }
  const projectHtml = render({ taskId: undefined, taskTitle: undefined });
  assert.ok(projectHtml.includes('项目 Markdown 文档 · 版本记录') && projectHtml.includes('隔离项目'));
  assert.equal(projectHtml.includes('子任务 Markdown 文档 · 版本记录'), false);
  assert.equal([taskHtml, projectHtml].some((html) => html.includes('style=')), false);

  const conflictState = beginDocumentConflict(markDraft(state, 'LOCAL_V1'), { version: 3, markdown: 'SERVER_V3' });
  const conflictHtml = render({ state: conflictState });
  for (const text of ['检测到版本冲突，尚未覆盖服务器版本', '服务器版本（v3）', '本地修改（基于 v2）', 'SERVER_V3', 'LOCAL_V1', '保留双方并保存', '采用服务器版本', '用本地覆盖服务器']) {
    assert.ok(conflictHtml.includes(text), text);
  }
  assert.equal(conflictHtml.includes('style='), false);
  assert.ok(render({ state: loadVersionIntoDraft(state, 1) }).includes('未保存草稿'));
  assert.ok(render({ state: resolveConflictByAdoptingServer(conflictState) }).includes('本地修改已被替换'));
  assert.ok(render({ state: requestOverwriteConfirm(conflictState) }).includes('确认用本地修改覆盖服务器 v3'));
  const projectsSrc = readSrc('views/ProjectsView.tsx');
  assert.ok(projectsSrc.includes('DocumentVersionModal') && projectsSrc.includes('task-doc-btn'));
});

test('DOC-VER R2: in-flight edits survive normal and conflict save; history load disabled while saving', () => {
  const base = createDocumentEditorState({
    projectId: 'p1', taskId: 't1', document: { version: 2, markdown: '# 当前 v2' }, history,
  });
  const sentDraft = markDraft(base, '项目sent');
  const typedDuringSave = markDraft(sentDraft, '项目sent more');
  const savedNormal = applySavedDocument(
    typedDuringSave,
    { version: 3, markdown: '项目sent' },
    [{ version: 3, markdown: '项目sent', created_at: '2026-12-28T11:00:00.000Z' }, ...history],
    '项目sent'
  );
  assert.deepEqual(
    [savedNormal.version, savedNormal.serverMarkdown, savedNormal.draft, savedNormal.unsavedNotice, savedNormal.history.map((h) => h.version)],
    [3, '项目sent', '项目sent more', true, [3, 2, 1]]
  );
  const unchanged = applySavedDocument(sentDraft, { version: 3, markdown: '项目sent' }, undefined, '项目sent');
  assert.deepEqual([unchanged.draft, unchanged.unsavedNotice], ['项目sent', false]);

  const conflictState = beginDocumentConflict(markDraft(base, 'LOCAL_EDIT'), { version: 3, markdown: 'SERVER_V3' });
  const merged = buildMergeBothMarkdown(conflictState.conflict!);
  const typedDuringConflict = markDraft(conflictState, 'LOCAL_EDIT more');
  const savedConflict = applySavedDocument(
    typedDuringConflict,
    { version: 4, markdown: merged },
    [{ version: 4, markdown: merged }, ...history],
    'LOCAL_EDIT'
  );
  assert.deepEqual(
    [savedConflict.version, savedConflict.serverMarkdown, savedConflict.draft, savedConflict.conflict, savedConflict.unsavedNotice],
    [4, merged, 'LOCAL_EDIT more', null, true]
  );

  const savingHtml = renderToStaticMarkup(React.createElement(DocumentVersionModalView, {
    projectName: '隔离项目', taskId: 't1', taskTitle: '子任务甲', state: base, loading: false, error: '', saving: true,
    onDraftChange: () => {}, onTogglePreview: () => {}, onSave: () => {}, onLoadVersion: () => {},
    onAdoptServer: () => {}, onMergeBoth: () => {}, onRequestOverwrite: () => {}, onCancelOverwrite: () => {},
    onConfirmOverwrite: () => {}, onClose: () => {},
  }));
  assert.match(savingHtml, /disabled=""[^>]*>载入编辑区<\/button>/);
  assert.equal(savingHtml.includes('style='), false);
});

test('DOC-VER R2: adopting server version refreshes history with latest server version', () => {
  const base = createDocumentEditorState({
    projectId: 'p1', taskId: 't1', document: { version: 1, markdown: '# 旧稿 v1' }, history: [history[0]],
  });
  const conflictState = beginDocumentConflict(markDraft(base, 'LOCAL_EDIT'), { version: 3, markdown: 'SERVER_V3' });
  const adopted = resolveConflictByAdoptingServer(conflictState, [
    { version: 3, markdown: 'SERVER_V3', created_at: '2026-12-28T11:00:00.000Z' }, ...history,
  ]);
  assert.deepEqual(
    [adopted.version, adopted.draft, adopted.conflict, adopted.localReplaced, adopted.history.map((h) => h.version)],
    [3, 'SERVER_V3', null, true, [3, 2, 1]]
  );
});
