import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CALENDAR_DND_MIME,
  calendarEventDurationMinutes,
  canDragCalendarItem,
  canToggleCalendarTaskDone,
  isCrossDayEventPayload,
  isInternalCalendarDragTypes,
  isTimedColumnDropAllowed,
  resolveEventDropDates,
  resolveMonthDropSchedule,
  resolveTimedColumnDrop,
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

test('week all-day repeated pill: shifts from actual grabDate, skips returning to non-first grabbed cell', () => {
  const allDayPill = {
    origDate: '2026-12-28',
    origEndDate: '2026-12-30',
    allDaySource: true,
    grabDate: '2026-12-29',
  };
  assert.deepEqual(
    resolveEventDropDates(allDayPill, '2026-12-29', { targetAllDay: true }),
    { skip: true }
  );
  assert.deepEqual(
    resolveEventDropDates(allDayPill, '2026-12-30', { targetAllDay: true }),
    { skip: false, startDate: '2026-12-29', endDate: '2026-12-31' }
  );
  assert.deepEqual(
    resolveEventDropDates(allDayPill, '2026-12-28', { targetAllDay: true }),
    { skip: false, startDate: '2026-12-27', endDate: '2026-12-29' }
  );

  // Timed multi-day events shown in the all-day row also skip same grabbed cell.
  const timedPill = { ...allDayPill, allDaySource: false };
  assert.deepEqual(
    resolveEventDropDates(timedPill, '2026-12-29', { targetAllDay: true }),
    { skip: true }
  );
  assert.deepEqual(
    resolveEventDropDates(timedPill, '2026-12-30', { targetAllDay: true }),
    { skip: false, startDate: '2026-12-29', endDate: '2026-12-31' }
  );
});

test('timed column drop: blocks all-day/cross-day events instead of collapsing span or type', () => {
  assert.equal(
    isTimedColumnDropAllowed({
      kind: 'event',
      origDate: '2026-12-28',
      origEndDate: '2026-12-30',
      allDaySource: false,
    }),
    false
  );
  assert.equal(
    isTimedColumnDropAllowed({
      kind: 'event',
      origDate: '2026-12-28',
      origEndDate: '2026-12-28',
      allDaySource: true,
    }),
    false
  );
  assert.equal(
    isTimedColumnDropAllowed({
      kind: 'event',
      origDate: '2026-12-28',
      origEndDate: '2026-12-28',
      allDaySource: false,
    }),
    true
  );
  assert.equal(isTimedColumnDropAllowed({ kind: 'task_block' }), true);

  assert.deepEqual(
    resolveTimedColumnDrop(
      {
        kind: 'event',
        origDate: '2026-12-28',
        origEndDate: '2026-12-30',
        origStart: '12:30',
        origEnd: '13:30',
        allDaySource: false,
      },
      '2026-12-29',
      56
    ),
    { action: 'block' }
  );
});

test('timed column drop: non-quarter-hour event same displayed slot is no-op and moves keep exact duration', () => {
  assert.equal(calendarEventDurationMinutes('12:05', '12:35', 45), 30);
  assert.equal(calendarEventDurationMinutes('10:00', '11:00', 45), 60);
  assert.equal(calendarEventDurationMinutes('', '', 60), 60);

  const odd = {
    kind: 'event' as const,
    origDate: '2026-12-28',
    origEndDate: '2026-12-28',
    origStart: '12:05',
    origEnd: '12:35',
    durationMinutes: 45,
    allDaySource: false,
  };
  // Displayed at slot 48 (12:00); returning to that slot is a no-op, version unchanged.
  assert.deepEqual(resolveTimedColumnDrop(odd, '2026-12-28', 48), { action: 'skip' });
  // Moving to slot 49 keeps exact 30m duration instead of rounded 45m display span.
  assert.deepEqual(resolveTimedColumnDrop(odd, '2026-12-28', 49), {
    action: 'move',
    kind: 'event',
    startDate: '2026-12-28',
    endDate: '2026-12-28',
    startTime: '12:15',
    endTime: '12:45',
    durationMinutes: 30,
  });
  // Moving to another day at displayed slot 48 keeps exact 30m duration.
  assert.deepEqual(resolveTimedColumnDrop(odd, '2026-12-29', 48), {
    action: 'move',
    kind: 'event',
    startDate: '2026-12-29',
    endDate: '2026-12-29',
    startTime: '12:00',
    endTime: '12:30',
    durationMinutes: 30,
  });

  const exact = {
    kind: 'event' as const,
    origDate: '2026-12-28',
    origStart: '10:00',
    origEnd: '11:00',
    durationMinutes: 60,
    allDaySource: false,
  };
  assert.deepEqual(resolveTimedColumnDrop(exact, '2026-12-28', 40), { action: 'skip' });
  assert.deepEqual(resolveTimedColumnDrop(exact, '2026-12-28', 41), {
    action: 'move',
    kind: 'event',
    startDate: '2026-12-28',
    endDate: '2026-12-28',
    startTime: '10:15',
    endTime: '11:15',
    durationMinutes: 60,
  });
  assert.deepEqual(
    resolveTimedColumnDrop(
      {
        kind: 'pool_task',
        origDate: undefined,
        origStart: undefined,
        origEnd: undefined,
        durationMinutes: 60,
      },
      '2026-12-28',
      52
    ),
    {
      action: 'move',
      kind: 'pool_task',
      startDate: '2026-12-28',
      endDate: '2026-12-28',
      startTime: '13:00',
      endTime: '14:00',
      durationMinutes: 60,
    }
  );
});

test('calendar task done toggle gate and cross-day detector follow trusted canEdit only', () => {
  assert.equal(canToggleCalendarTaskDone({ canEdit: true }), true);
  assert.equal(canToggleCalendarTaskDone({}), true);
  assert.equal(canToggleCalendarTaskDone({ canEdit: false }), false);
  assert.equal(isCrossDayEventPayload({ origDate: '2026-12-28', origEndDate: '2026-12-30' }), true);
  assert.equal(isCrossDayEventPayload({ origDate: '2026-12-28', origEndDate: '2026-12-28' }), false);
});
