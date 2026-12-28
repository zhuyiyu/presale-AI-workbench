import { normalizeWorkSchedulePrefs } from '@workbench/shared';
import type { CalendarItem } from './types';

function toMin(hm: string): number {
  const [h, m] = hm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function fromMin(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function sortTodayTimeline(items: CalendarItem[]): CalendarItem[] {
  return [...items].sort((a, b) => {
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    const startCmp = (a.startTime || '').localeCompare(b.startTime || '');
    if (startCmp !== 0) return startCmp;
    const endCmp = (a.endTime || '').localeCompare(b.endTime || '');
    if (endCmp !== 0) return endCmp;
    return (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN');
  });
}

export function findCurrentTimelineEventId(
  items: CalendarItem[],
  today: string,
  nowMin: number
): string | null {
  const timed = items.filter((ev) => !ev.allDay && ev.startTime);
  const running = timed.find((ev) => {
    const s = ev.startDate < today ? 0 : toMin(ev.startTime);
    const e = ev.endDate > today ? 24 * 60 : ev.endTime ? toMin(ev.endTime) : s;
    return s <= nowMin && nowMin < e;
  });
  if (running) return running.id;
  const next = timed.find((ev) => toMin(ev.startTime) > nowMin);
  return next ? next.id : null;
}

export function isTimelineEventPast(
  item: CalendarItem,
  today: string,
  nowMin: number,
  isCurrent: boolean
): boolean {
  if (isCurrent || item.allDay) return false;
  if (item.endDate > today) return false;
  const startMin = item.startTime ? toMin(item.startTime) : null;
  const endMin = item.endTime
    ? toMin(item.endTime)
    : startMin !== null
      ? startMin + 60
      : null;
  return endMin !== null && nowMin > endMin;
}

export function formatTimelineMeta(item: CalendarItem, projectName?: string): string {
  const range = item.allDay
    ? '全天'
    : `${item.startTime}${item.endTime ? `–${item.endTime}` : ''}`;
  const extraMeta =
    item.kind === 'task_block'
      ? '任务时间块'
      : item.readOnly
        ? 'Outlook 只读'
        : item.location || item.note || '';
  return [range, projectName, extraMeta].filter(Boolean).join(' · ');
}

export function computeFreeSlots(
  items: CalendarItem[],
  today: string,
  schedule: ReturnType<typeof normalizeWorkSchedulePrefs>
): string[] {
  const DAY_START = Math.max(0, toMin(schedule.workStart));
  const DAY_END = Math.min(24 * 60, toMin(schedule.workEnd));
  if (DAY_END <= DAY_START) return [];
  const intervals: Array<[number, number]> = [];
  if (schedule.lunchEnabled) {
    const lunchStart = Math.max(DAY_START, toMin(schedule.lunchStart));
    const lunchEnd = Math.min(DAY_END, toMin(schedule.lunchEnd));
    if (lunchEnd > lunchStart) intervals.push([lunchStart, lunchEnd]);
  }
  for (const ev of items) {
    if (ev.allDay || !ev.startTime) continue;
    const a = ev.startDate < today ? 0 : toMin(ev.startTime);
    const b =
      ev.endDate > today
        ? 24 * 60
        : ev.endTime
          ? toMin(ev.endTime)
          : ev.startDate < today
            ? 24 * 60
            : a + 30;
    if (b <= a) continue;
    const s = Math.max(a, DAY_START);
    const e = Math.min(b, DAY_END);
    if (e > s) intervals.push([s, e]);
  }
  intervals.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const seg of intervals) {
    const last = merged[merged.length - 1];
    if (!last || seg[0] > last[1]) merged.push([seg[0], seg[1]]);
    else last[1] = Math.max(last[1], seg[1]);
  }
  const gaps: string[] = [];
  let cursor = DAY_START;
  for (const seg of merged) {
    if (seg[0] > cursor) gaps.push(`${fromMin(cursor)}–${fromMin(seg[0])}`);
    cursor = Math.max(cursor, seg[1]);
  }
  if (cursor < DAY_END) gaps.push(`${fromMin(cursor)}–${fromMin(DAY_END)}`);
  return gaps;
}
