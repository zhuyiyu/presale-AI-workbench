import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveReviewCopyPayload } from '../src/views/ReviewView';

const readWeb = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf8');

test('OLD-03.011: resolveReviewCopyPayload returns live edit draft when editing, unsaved draft, or current body', () => {
  const editDraft = resolveReviewCopyPayload({
    reviewEditMode: true,
    draft: '# 本周复盘\n- 编辑中新增一条',
    savedMarkdown: '# 本周复盘\n- 已保存版本',
    templateMarkdown: '# 模板',
  });
  assert.equal(editDraft.text, '# 本周复盘\n- 编辑中新增一条');
  assert.equal(editDraft.label, '编辑中的复盘草稿');

  const previewSaved = resolveReviewCopyPayload({
    reviewEditMode: false,
    draft: null,
    savedMarkdown: '# 本周复盘\n- 已保存版本',
    templateMarkdown: '# 模板',
  });
  assert.equal(previewSaved.text, '# 本周复盘\n- 已保存版本');
  assert.equal(previewSaved.label, '当前复盘正文');

  const previewTemplate = resolveReviewCopyPayload({
    reviewEditMode: false,
    draft: null,
    savedMarkdown: '',
    templateMarkdown: '# 模板正文',
  });
  assert.equal(previewTemplate.text, '# 模板正文');
  assert.equal(previewTemplate.label, '当前复盘正文');

  const previewDirty = resolveReviewCopyPayload({
    reviewEditMode: false,
    draft: '# AI 新生成草稿',
    savedMarkdown: '# 旧保存正文',
    templateMarkdown: '# 模板',
  });
  assert.equal(previewDirty.text, '# AI 新生成草稿');
  assert.equal(previewDirty.label, '当前复盘草稿');
});

test('ReviewView exposes 复制 button in review-draft-actions without adding a second primary button', () => {
  const src = readWeb('views/ReviewView.tsx');
  assert.ok(src.includes('data-action="review-copy"'), 'ReviewView must render review-copy button');
  assert.ok(src.includes('handleCopy'), 'ReviewView must wire handleCopy');
  assert.ok(src.includes('navigator.clipboard?.writeText'), 'ReviewView must use Clipboard API with fallback');
  assert.ok(!src.includes('style={{'), 'ReviewView must keep zero inline styles');
});
