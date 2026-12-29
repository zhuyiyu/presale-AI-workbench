import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { commitShutdown } from '../src/components/DailyShutdownModal';

const shutdownDraft = {
  preview: {
    date: '2026-12-29', tomorrowDate: '2026-12-30', tomorrowTop3: [],
    unfinishedTasks: [
      { id: 'first', title: '整理记录', version: 2 },
      { id: 'wait', title: '确认报价', version: 7 },
    ],
  },
  decisions: { first: 'keep_today', wait: 'to_waiting' },
  waitDateDrafts: { wait: '' },
  selectedTop3: {},
} as const;

test('a whitespace-only waiting target blocks the entire shutdown batch', async () => {
  const calls: string[] = [];
  await assert.rejects(commitShutdown({ ...shutdownDraft, waitForDrafts: { wait: ' \t　' } }, async (action) => {
    calls.push(action);
    return {};
  }), /确认报价.*填写等待对象/);
  assert.deepEqual(calls, []);
});

test('shutdown.commit sends the trimmed waiting target and explicitly clears the follow-up date', async () => {
  const calls: unknown[] = [];
  await commitShutdown({ ...shutdownDraft, waitForDrafts: { wait: '  客户 张工　' } }, async (action, payload) => {
    calls.push({ action, decisions: payload.decisions });
    return { batchId: 'batch-1' };
  });
  assert.deepEqual(calls, [{
    action: 'shutdown.commit',
    decisions: [
      { taskId: 'first', action: 'keep_today', baseVersion: 2 },
      { taskId: 'wait', action: 'to_waiting', baseVersion: 7, waitingFor: '客户 张工', followUpDate: '' },
    ],
  }]);
});

const readWeb = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf8');

test('OLD-03.015/.017/.018: DailyShutdownModal supports inline to_waiting form, batch commit, and one-click undo', () => {
  const src = readWeb('components/DailyShutdownModal.tsx');
  assert.ok(src.includes('data-form="eod-wait-form"'), 'DailyShutdownModal must render .eod-wait-inline form when to_waiting is selected');
  assert.ok(src.includes('<option value="to_waiting">转为等待</option>'), 'Select must include to_waiting option');
  assert.ok(src.includes("'shutdown.commit'"), 'Must batch commit to_waiting via shutdown.commit');
  assert.ok(src.includes("'inbox.undo'"), 'Undo must invoke inbox.undo with batchId');
  assert.ok(src.includes('data-action="shutdown-undo"'), 'Receipt must expose undo button');
  assert.ok(!src.includes('style={{'), 'DailyShutdownModal must keep zero inline styles');
});

test('EOD turn-to-waiting hardening: concurrency lock, waitingFor validation, explicit followUpDate clear, and error retry', () => {
  const src = readWeb('components/DailyShutdownModal.tsx');
  const css = readWeb('styles/voice.css');

  // 1. Synchronous mutex + modal-wide busy lock while commit/undo is in flight
  assert.ok(src.includes('const committingRef = useRef(false);'), 'Must guard commit with synchronous ref');
  assert.ok(src.includes('const undoingRef = useRef(false);'), 'Must guard undo with synchronous ref');
  assert.ok(src.includes('const isActionBusy = committing || undoing;'), 'Must derive modal-wide busy state');
  assert.ok(src.includes('e.isComposing || isActionBusy'), 'Escape handler must block closing while busy');
  assert.ok(src.includes('disabled={isActionBusy}'), 'Footer/row controls must disable while busy');
  assert.ok(src.includes('data-eod-wait-error="true"'), 'Must render inline error alert for retry on failure');

  // 2. Explicit followUpDate clear (never drop empty string in shutdown.commit decisions)
  assert.ok(src.includes("followUpDate: (waitDateDrafts[t.id] ?? '').trim()"), 'Must always pass followUpDate even when cleared');

  // 3. Tokenized error styling without raw hex
  assert.ok(css.includes('.eod-wait-error {'), 'voice.css must style .eod-wait-error');
  assert.ok(css.includes('var(--signal-red-border)'), 'Error banner must use signal-red tokens');
});
