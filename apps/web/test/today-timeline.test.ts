import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkSchedulePrefs } from '@workbench/shared';
import {
  computeFreeSlots,
  findCurrentTimelineEventId,
  formatTimelineMeta,
  isTimelineEventPast,
  sortTodayTimeline,
} from '../src/lib/today-timeline.js';
import type { CalendarItem } from '../src/lib/types.js';

function makeItem(overrides: Partial<CalendarItem>): CalendarItem {
  return {
    id: overrides.id ?? 'ev-1',
    kind: overrides.kind ?? 'event',
    masterId: overrides.masterId ?? 'm-1',
    projectId: overrides.projectId ?? null,
    title: overrides.title ?? '未命名',
    startDate: overrides.startDate ?? '2026-12-27',
    endDate: overrides.endDate ?? '2026-12-27',
    startTime: overrides.startTime ?? '',
    endTime: overrides.endTime ?? '',
    allDay: overrides.allDay ?? false,
    category: overrides.category ?? 'meeting',
    location: overrides.location ?? '',
    meetingUrl: overrides.meetingUrl ?? '',
    rrule: overrides.rrule ?? '',
    note: overrides.note ?? '',
    source: overrides.source ?? 'manual',
    readOnly: overrides.readOnly ?? false,
    isRecurringInstance: overrides.isRecurringInstance ?? false,
    version: overrides.version ?? 1,
  };
}

test('sortTodayTimeline: all-day first, then ascending startTime across events and task_blocks', () => {
  const afternoonEvent = makeItem({
    id: 'evt-1430',
    kind: 'event',
    title: '信创双活方案内部技术评审会',
    startTime: '14:30',
    endTime: '15:30',
    location: '3楼大会议室',
  });
  const morningBlock = makeItem({
    id: 'blk-1000',
    kind: 'task_block',
    title: '编写存储架构方案',
    startTime: '10:00',
    endTime: '11:30',
  });
  const allDayItem = makeItem({
    id: 'evt-allday',
    kind: 'event',
    title: '年终封账',
    allDay: true,
  });
  const morningEarly = makeItem({
    id: 'evt-1000-a',
    kind: 'event',
    title: '晨会',
    startTime: '10:00',
    endTime: '10:30',
  });

  const sorted = sortTodayTimeline([afternoonEvent, morningBlock, allDayItem, morningEarly]);
  assert.deepEqual(
    sorted.map((x) => x.id),
    ['evt-allday', 'evt-1000-a', 'blk-1000', 'evt-1430']
  );
});

test('formatTimelineMeta: formats range, project name and extra metadata consistently', () => {
  const block = makeItem({
    kind: 'task_block',
    startTime: '10:00',
    endTime: '11:30',
    location: '忽略地点',
  });
  assert.equal(formatTimelineMeta(block, '信创项目'), '10:00–11:30 · 信创项目 · 任务时间块');

  const outlook = makeItem({
    kind: 'event',
    readOnly: true,
    startTime: '09:30',
  });
  assert.equal(formatTimelineMeta(outlook), '09:30 · Outlook 只读');

  const meeting = makeItem({
    kind: 'event',
    startTime: '14:30',
    endTime: '15:30',
    location: '3楼大会议室',
  });
  assert.equal(formatTimelineMeta(meeting, '双活项目'), '14:30–15:30 · 双活项目 · 3楼大会议室');

  const allDay = makeItem({ allDay: true, note: '全天备注' });
  assert.equal(formatTimelineMeta(allDay), '全天 · 全天备注');
});

test('findCurrentTimelineEventId: prefers running item, falls back to next upcoming', () => {
  const today = '2026-12-27';
  const items = sortTodayTimeline([
    makeItem({ id: 'all', allDay: true }),
    makeItem({ id: 'm1', startTime: '10:00', endTime: '11:30' }),
    makeItem({ id: 'm2', startTime: '14:30', endTime: '15:30' }),
  ]);

  assert.equal(findCurrentTimelineEventId(items, today, 9 * 60), 'm1');
  assert.equal(findCurrentTimelineEventId(items, today, 10 * 60 + 15), 'm1');
  assert.equal(findCurrentTimelineEventId(items, today, 12 * 60), 'm2');
  assert.equal(findCurrentTimelineEventId(items, today, 16 * 60), null);
});

test('isTimelineEventPast: respects isCurrent, allDay and cross-day endDate', () => {
  const today = '2026-12-27';
  const ended = makeItem({ id: 'm1', startTime: '10:00', endTime: '11:30' });
  assert.equal(isTimelineEventPast(ended, today, 12 * 60, false), true);
  assert.equal(isTimelineEventPast(ended, today, 12 * 60, true), false);
  assert.equal(isTimelineEventPast(ended, today, 11 * 60, false), false);

  const crossDay = makeItem({
    id: 'cross',
    startDate: '2026-12-27',
    endDate: '2026-12-28',
    startTime: '09:00',
    endTime: '10:00',
  });
  assert.equal(isTimelineEventPast(crossDay, today, 15 * 60, false), false);

  const allDay = makeItem({ id: 'all', allDay: true });
  assert.equal(isTimelineEventPast(allDay, today, 23 * 60, false), false);
});

test('computeFreeSlots: computes gaps with default lunch break and cross-day clipping', () => {
  const today = '2026-12-27';
  const schedule = normalizeWorkSchedulePrefs(undefined);
  const items = [
    makeItem({ id: 'blk', kind: 'task_block', startTime: '10:00', endTime: '11:30' }),
    makeItem({ id: 'evt', kind: 'event', startTime: '14:30', endTime: '15:30' }),
  ];
  assert.deepEqual(computeFreeSlots(items, today, schedule), [
    '09:00–10:00',
    '11:30–12:00',
    '13:30–14:30',
    '15:30–18:00',
  ]);

  const allDayBlocked = [
    makeItem({
      id: 'span',
      startDate: '2026-12-26',
      endDate: '2026-12-28',
      startTime: '10:00',
      endTime: '11:00',
    }),
  ];
  assert.deepEqual(computeFreeSlots(allDayBlocked, today, schedule), []);
});
