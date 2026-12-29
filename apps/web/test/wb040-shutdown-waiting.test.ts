import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const readWeb = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf8');

test('OLD-03.015/.017/.018: DailyShutdownModal restores 转等待 inline form, cancel zero-write, confirm, and undo', () => {
  const src = readWeb('components/DailyShutdownModal.tsx');
  assert.ok(src.includes('data-action="eod-wait-open"'), 'DailyShutdownModal must expose 转等待 button');
  assert.ok(src.includes('data-form="eod-wait-form"'), 'DailyShutdownModal must render .eod-wait-inline form');
  assert.ok(src.includes('data-action="eod-wait-cancel"'), 'Inline wait form must expose 取消 button');
  assert.ok(src.includes('data-action="eod-wait-confirm"'), 'Inline wait form must expose 确认转等待 button');
  assert.ok(src.includes('data-action="eod-wait-undo"'), 'Inline wait receipt must expose 撤销 button');
  assert.ok(src.includes("'task.to_waiting'"), 'Confirm must invoke task.to_waiting action');
  assert.ok(src.includes("'inbox.undo'"), 'Undo must invoke inbox.undo with batchId');
  assert.ok(src.includes('<option value="to_waiting">转为等待</option>'), 'Select must also include to_waiting option');
  assert.ok(!src.includes('style={{'), 'DailyShutdownModal must keep zero inline styles');
});
