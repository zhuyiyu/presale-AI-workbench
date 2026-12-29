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

test('EOD turn-to-waiting hardening: concurrency lock, unified unconfirmed guard, explicit followUpDate clear, and error retry', () => {
  const src = readWeb('components/DailyShutdownModal.tsx');
  const css = readWeb('styles/voice.css');

  // 1. Synchronous mutex + modal-wide busy lock while wait/undo/commit is in flight
  assert.ok(src.includes('const waitBusyRef = useRef(false);'), 'Must guard wait/undo with synchronous ref');
  assert.ok(src.includes('const committingRef = useRef(false);'), 'Must guard commit with synchronous ref');
  assert.ok(src.includes('const isActionBusy = Boolean(waitBusyTaskId) || committing;'), 'Must derive modal-wide busy state');
  assert.ok(src.includes('e.isComposing || isActionBusy'), 'Escape handler must block closing while busy');
  assert.ok(src.includes('disabled={isActionBusy}'), 'Step/footer/row controls must disable while busy');
  assert.ok(src.includes('data-eod-wait-error="true"'), 'Must render inline error alert for retry on failure');

  // 2. Unified unconfirmed state for quick button & dropdown + step/commit guard
  assert.ok(src.includes('const findUnconfirmedWaitTaskId ='), 'Must detect unconfirmed wait form/disposition');
  assert.ok(src.includes('const guardStepLeave ='), 'Must guard step navigation while wait form is unconfirmed');
  assert.ok(src.includes("onClick={() => guardStepLeave(2)}"), 'Step 2 tab must go through guardStepLeave');
  assert.ok(src.includes("onClick={() => guardStepLeave(3)}"), 'Step 3 tab must go through guardStepLeave');

  // 3. Explicit followUpDate clear (never drop empty string in handleConfirmWait)
  assert.ok(!src.includes('if (followUpDate) payload.followUpDate = followUpDate;'), 'Must send empty followUpDate to clear existing date');
  assert.ok(src.includes('waitingFor,\n        followUpDate,'), 'handleConfirmWait must always pass followUpDate');

  // 4. Tokenized error styling without raw hex
  assert.ok(css.includes('.eod-wait-error {'), 'voice.css must style .eod-wait-error');
  assert.ok(css.includes('var(--signal-red-border)'), 'Error banner must use signal-red tokens');
});
