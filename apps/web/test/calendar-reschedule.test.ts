import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CALENDAR_DND_MIME,
  canDragCalendarItem,
  isInternalCalendarDragTypes,
  resolveEventDropDates,
  resolveMonthDropSchedule,
  shouldInitiateItemDragStart,
} from '../src/lib/calendar-grid.js';

test('calendar month drop: timed task_block preserves exact time-of-day and duration on cross-date drop', () => {
  const plan = resolveMonthDropSchedule(
    {
      kind: 'task_block',
      origDate: '2026-12-30',
      origStart: '10:30',
      origEnd: '11:05',
      durationMinutes: 35,
    },
    '2026-12-31'
  );
  assert.deepEqual(plan, {
    skip: false,
    kind: 'task_block',
    scheduledStart: '10:30',
    scheduledEnd: '11:05',
  });
});

test('calendar month drop: timed task_block missing origEnd falls back to duration end without clearing time', () => {
  const plan = resolveMonthDropSchedule(
    { kind: 'task_block', origDate: '2026-12-30', origStart: '10:30', durationMinutes: 30 },
    '2027-01-04'
  );
  assert.deepEqual(plan, {
    skip: false,
    kind: 'task_block',
    scheduledStart: '10:30',
    scheduledEnd: '11:00',
  });
});

test('calendar month drop: same-date task_block drop is a no-op (no 09:00 time overwrite)', () => {
  const plan = resolveMonthDropSchedule(
    {
      kind: 'task_block',
      origDate: '2026-12-30',
      origStart: '10:30',
      origEnd: '11:00',
      durationMinutes: 30,
    },
    '2026-12-30'
  );
  assert.deepEqual(plan, { skip: true });
});

test('calendar month drop: all-day task_block stays all-day on cross-date drop', () => {
  const plan = resolveMonthDropSchedule(
    {
      kind: 'task_block',
      origDate: '2026-12-30',
      origStart: '',
      origEnd: '',
      durationMinutes: 60,
    },
    '2027-01-04'
  );
  assert.deepEqual(plan, {
    skip: false,
    kind: 'task_block',
    scheduledStart: '',
    scheduledEnd: '',
  });
});

test('calendar month drop: explicit targetHour still snaps task_block to target hour', () => {
  const plan = resolveMonthDropSchedule(
    {
      kind: 'task_block',
      origDate: '2026-12-30',
      origStart: '10:30',
      origEnd: '11:30',
      durationMinutes: 60,
    },
    '2026-12-30',
    14
  );
  assert.deepEqual(plan, {
    skip: false,
    kind: 'task_block',
    scheduledStart: '14:00',
    scheduledEnd: '15:00',
  });
});

test('calendar month drop: pool_task month drop keeps 09:00 default and event keeps time / skips same-day no-op', () => {
  const poolPlan = resolveMonthDropSchedule(
    { kind: 'pool_task', durationMinutes: 60 },
    '2026-12-31'
  );
  assert.deepEqual(poolPlan, {
    skip: false,
    kind: 'pool_task',
    scheduledStart: '09:00',
    scheduledEnd: '10:00',
  });
  assert.deepEqual(
    resolveMonthDropSchedule({ kind: 'event', origDate: '2026-12-31', origStart: '16:00' }, '2026-12-31'),
    { skip: true }
  );
});

test('calendar DnD internal MIME guard: accepts only internal calendar payload drags, rejects text/plain selection drags', () => {
  assert.equal(isInternalCalendarDragTypes([CALENDAR_DND_MIME]), true);
  assert.equal(isInternalCalendarDragTypes(['text/plain', 'text/html']), false);
  assert.equal(isInternalCalendarDragTypes(['Files']), false);
  assert.equal(isInternalCalendarDragTypes(null), false);
  assert.equal(isInternalCalendarDragTypes(undefined), false);
  const domStringListLike = { 0: 'application/x-workbench-cal', length: 1 };
  assert.equal(isInternalCalendarDragTypes(domStringListLike), true);
});

test('item dragstart guard: rejects text-node selection drags and pre-populated text/html drags, allows element item drags', () => {
  const elementLike = { nodeType: 1, tagName: 'DIV' };
  const textNodeLike = { nodeType: 3, nodeName: '#text' };
  assert.equal(shouldInitiateItemDragStart(textNodeLike, ['text/plain', 'text/html']), false);
  assert.equal(shouldInitiateItemDragStart(elementLike, ['text/plain', 'text/html']), false);
  assert.equal(shouldInitiateItemDragStart(elementLike, ['text/plain']), false);
  assert.equal(shouldInitiateItemDragStart(elementLike, ['Files']), false);
  assert.equal(shouldInitiateItemDragStart(elementLike, []), true);
  assert.equal(shouldInitiateItemDragStart(null, []), false);
});

test('all-day and multi-day event drop: preserves multi-day span and skips same-date no-op', () => {
  // 3-day span (Dec 30 -> Jan 1, spanDays=2) shifted to Jan 4 -> Jan 6
  assert.deepEqual(
    resolveEventDropDates(
      { origDate: '2026-12-30', origEndDate: '2027-01-01', allDaySource: true },
      '2027-01-04'
    ),
    { skip: false, startDate: '2027-01-04', endDate: '2027-01-06' }
  );

  // Single-day all-day event shifted to another day
  assert.deepEqual(
    resolveEventDropDates(
      { origDate: '2026-12-30', origEndDate: '2026-12-30', allDaySource: true },
      '2027-01-02',
      { targetAllDay: true }
    ),
    { skip: false, startDate: '2027-01-02', endDate: '2027-01-02' }
  );

  // Dropping all-day event back on same date cell is a no-op
  assert.deepEqual(
    resolveEventDropDates(
      { origDate: '2026-12-30', origEndDate: '2027-01-01', allDaySource: true },
      '2026-12-30',
      { targetAllDay: true }
    ),
    { skip: true }
  );
  assert.deepEqual(
    resolveEventDropDates(
      { origDate: '2026-12-30', origEndDate: '2026-12-30', allDaySource: true },
      '2026-12-30'
    ),
    { skip: true }
  );

  // Dropping a timed event onto the same date's all-day cell converts it rather than skipping
  assert.deepEqual(
    resolveEventDropDates(
      { origDate: '2026-12-30', origEndDate: '2026-12-30', allDaySource: false },
      '2026-12-30',
      { targetAllDay: true }
    ),
    { skip: false, startDate: '2026-12-30', endDate: '2026-12-30' }
  );
});

test('calendar drag permission gate: blocks external read-only and viewer-only items', () => {
  assert.equal(canDragCalendarItem({ readOnly: false, canEdit: true }), true);
  assert.equal(canDragCalendarItem({ readOnly: false }), true);
  assert.equal(canDragCalendarItem({ readOnly: true, canEdit: true }), false);
  assert.equal(canDragCalendarItem({ readOnly: true, canEdit: false }), false);
  assert.equal(canDragCalendarItem({ readOnly: false, canEdit: false }), false);
});
