import {
  layoutDayTimelineItems,
  type DayTimelineLayoutResult,
  type PositionedTimelineEntry,
  type TimelineLayoutOptions,
} from '@workbench/shared';
import type { CalendarItem } from './types';

export interface MonthDayCell {
  ymd: string;
  dayNum: number;
  inCurrentMonth: boolean;
  isToday: boolean;
}

export interface WeekDayHeader {
  ymd: string;
  weekdayLabel: string;
  dayNum: number;
  isToday: boolean;
}

export type PositionedTimelineItem = PositionedTimelineEntry<CalendarItem>;

const WEEKDAY_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function parseYmdUtc(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
}

export function formatUtcYmd(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftYmd(ymd: string, deltaDays: number): string {
  const dt = parseYmdUtc(ymd);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return formatUtcYmd(dt);
}

export function shiftMonthYmd(ymd: string, deltaMonths: number): string {
  const dt = parseYmdUtc(ymd);
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + deltaMonths);
  return formatUtcYmd(dt);
}

/** Returns Monday (YYYY-MM-DD) of the ISO week containing `ymd`. */
export function startOfIsoWeekYmd(ymd: string): string {
  const dt = parseYmdUtc(ymd);
  const jsDay = dt.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const offset = jsDay === 0 ? -6 : 1 - jsDay;
  return shiftYmd(ymd, offset);
}

/** Builds a 42-cell (6 weeks × 7 days, Monday-first) month grid. */
export function buildMonthGrid(anchorYmd: string, todayYmd: string): {
  from: string;
  to: string;
  weeks: MonthDayCell[][];
} {
  const firstOfMonth = `${anchorYmd.slice(0, 7)}-01`;
  const gridStart = startOfIsoWeekYmd(firstOfMonth);
  const currentMonthPrefix = anchorYmd.slice(0, 7);

  const weeks: MonthDayCell[][] = [];
  let cursor = gridStart;
  for (let w = 0; w < 6; w += 1) {
    const row: MonthDayCell[] = [];
    for (let d = 0; d < 7; d += 1) {
      row.push({
        ymd: cursor,
        dayNum: Number(cursor.slice(8, 10)),
        inCurrentMonth: cursor.slice(0, 7) === currentMonthPrefix,
        isToday: cursor === todayYmd,
      });
      cursor = shiftYmd(cursor, 1);
    }
    weeks.push(row);
  }
  const to = shiftYmd(gridStart, 41);
  return { from: gridStart, to, weeks };
}

export function buildWeekDays(anchorYmd: string, todayYmd: string): {
  from: string;
  to: string;
  days: WeekDayHeader[];
} {
  const monday = startOfIsoWeekYmd(anchorYmd);
  const days: WeekDayHeader[] = [];
  for (let i = 0; i < 7; i += 1) {
    const ymd = shiftYmd(monday, i);
    days.push({
      ymd,
      weekdayLabel: WEEKDAY_ZH[i]!,
      dayNum: Number(ymd.slice(8, 10)),
      isToday: ymd === todayYmd,
    });
  }
  return { from: monday, to: shiftYmd(monday, 6), days };
}

export function timeToMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function minutesToTime(mins: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 45, mins));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export const CALENDAR_DND_MIME = 'application/x-workbench-cal';

/**
 * A real item drag starts from an Element target with no pre-populated text/HTML payload.
 * Dragging selected text starts with a Text node target (or text/plain + text/html types)
 * and must not bubble into card/item onDragStart to hijack dataTransfer.
 */
export function shouldInitiateItemDragStart(
  target: unknown,
  initialTypes: ArrayLike<string> | null | undefined
): boolean {
  if (!target || typeof target !== 'object' || (target as { nodeType?: number }).nodeType !== 1) {
    return false;
  }
  const types = initialTypes ? Array.from(initialTypes) : [];
  return !types.some((t) => t === 'text/plain' || t === 'text/html' || t === 'Files');
}

/** Only accept internal calendar item drags, not text-selection or external file drags. */
export function isInternalCalendarDragTypes(
  types: ArrayLike<string> | null | undefined
): boolean {
  return Boolean(types && Array.from(types).includes(CALENDAR_DND_MIME));
}

export interface MonthDropSchedulePayload {
  kind: 'event' | 'task_block' | 'pool_task';
  origDate?: string;
  origStart?: string;
  origEnd?: string;
  durationMinutes?: number;
}

/**
 * Resolve date-only (month cell) drop schedule for tasks:
 * preserve existing timed task start/end and all-day state (like event.move preserves time),
 * and skip no-op drops back onto the origin date cell.
 */
export function resolveMonthDropSchedule(
  payload: MonthDropSchedulePayload,
  targetDate: string,
  targetHour?: number
):
  | { skip: true }
  | {
      skip: false;
      kind: MonthDropSchedulePayload['kind'];
      scheduledStart: string;
      scheduledEnd: string;
    } {
  const dur = Math.max(30, payload.durationMinutes || 60);
  const startMin = targetHour !== undefined ? targetHour * 60 : 9 * 60;
  if (targetHour === undefined && payload.origDate === targetDate) {
    return { skip: true };
  }
  if (payload.kind === 'task_block' && targetHour === undefined) {
    const start = payload.origStart || '';
    const sMin = timeToMinutes(start);
    const end = payload.origEnd || (sMin !== null ? minutesToTime(Math.min(23 * 60 + 45, sMin + dur)) : '');
    return {
      skip: false,
      kind: payload.kind,
      scheduledStart: start,
      scheduledEnd: start ? end : '',
    };
  }
  return {
    skip: false,
    kind: payload.kind,
    scheduledStart: minutesToTime(startMin),
    scheduledEnd: minutesToTime(Math.min(23 * 60 + 45, startMin + dur)),
  };
}

/**
 * Pure permission gate for calendar drag & resize interactions:
 * blocks both external read-only sync items and viewer-only shared items (canEdit === false).
 */
export function canDragCalendarItem(
  item: Pick<CalendarItem, 'readOnly' | 'canEdit'>
): boolean {
  return !item.readOnly && item.canEdit !== false;
}

export interface EventDropDatePayload {
  origDate?: string;
  origEndDate?: string;
  allDaySource?: boolean;
  /** Day cell that was actually grabbed (week all-day row repeats multi-day pills per day). */
  grabDate?: string;
}

export function isCrossDayEventPayload(payload: {
  origDate?: string;
  origEndDate?: string;
}): boolean {
  return Boolean(payload.origDate && payload.origEndDate && payload.origEndDate > payload.origDate);
}

export interface TimedColumnDropPayload {
  kind?: 'event' | 'task_block' | 'pool_task' | string;
  origDate?: string;
  origEndDate?: string;
  origStart?: string;
  origEnd?: string;
  durationMinutes?: number;
  allDaySource?: boolean;
  grabDate?: string;
}

export type TimedColumnDropPlan =
  | { action: 'block' }
  | { action: 'skip' }
  | {
      action: 'move';
      kind: 'event' | 'task_block' | 'pool_task';
      startDate: string;
      endDate: string;
      startTime: string;
      endTime: string;
      durationMinutes: number;
    };

/** Exact duration in minutes from original HH:MM strings, falling back only when invalid. */
export function calendarEventDurationMinutes(
  start?: string,
  end?: string,
  fallbackMinutes?: number
): number {
  const s = start ? timeToMinutes(start) : null;
  const e = end ? timeToMinutes(end) : null;
  if (s !== null && e !== null && e > s) return e - s;
  const fallback = Math.round(fallbackMinutes ?? 60);
  return fallback > 0 ? fallback : 60;
}

/**
 * Week/day timed columns can safely accept single-day timed events/tasks.
 * All-day items and cross-day events must not silently collapse to one day:
 * block those drops instead of changing event type or span/time.
 */
export function isTimedColumnDropAllowed(payload: {
  kind?: string;
  origDate?: string;
  origEndDate?: string;
  allDaySource?: boolean;
}): boolean {
  if (payload.kind !== 'event') return true;
  if (payload.allDaySource) return false;
  return !isCrossDayEventPayload(payload);
}

/**
 * Resolve a drop onto a 15-minute timed column:
 * - blocks all-day / cross-day events (safe conversion unsupported),
 * - treats returning to the original displayed 15-minute slot as a no-op even for
 *   non-quarter-hour events (e.g. 12:05–12:35 shows at 12:00),
 * - keeps exact original duration (30m, not the rounded display span 45m).
 */
export function resolveTimedColumnDrop(
  payload: TimedColumnDropPayload,
  targetDate: string,
  startSlot: number
): TimedColumnDropPlan {
  if (!isTimedColumnDropAllowed(payload)) return { action: 'block' };
  const slot = Math.max(0, Math.min(95, Math.floor(startSlot)));
  const startMin = slot * 15;
  const origMin = payload.origStart ? timeToMinutes(payload.origStart) : null;
  const anchorDate = payload.grabDate || payload.origDate;
  if (
    anchorDate &&
    anchorDate === targetDate &&
    origMin !== null &&
    Math.floor(origMin / 15) === slot
  ) {
    return { action: 'skip' };
  }
  const fallback = payload.durationMinutes && payload.durationMinutes > 0 ? payload.durationMinutes : 60;
  const durationMinutes = calendarEventDurationMinutes(payload.origStart, payload.origEnd, fallback);
  const rawEndMin = Math.min(24 * 60 - 1, Math.max(startMin + 15, startMin + durationMinutes));
  const startTime = minutesToTime(startMin);
  const endTime = rawEndMin >= 24 * 60 - 1 ? '23:59' : minutesToTime(rawEndMin);
  const kind: 'event' | 'task_block' | 'pool_task' =
    payload.kind === 'task_block' || payload.kind === 'pool_task' ? payload.kind : 'event';
  return {
    action: 'move',
    kind,
    startDate: targetDate,
    endDate: targetDate,
    startTime,
    endTime,
    durationMinutes,
  };
}

/**
 * Resolve startDate/endDate when dropping an event onto an all-day cell or month cell:
 * - Preserves original multi-day span (endDate - startDate in days).
 * - Shifts from the actual grabbed day cell (grabDate when present, otherwise origDate),
 *   so returning a repeated week all-day pill to its own cell is a no-op.
 * - Skips no-op drops back onto the same grabbed date (except single-day timed -> all-day
 *   conversion on the same date).
 */
export function resolveEventDropDates(
  payload: EventDropDatePayload,
  targetDate: string,
  options?: { targetAllDay?: boolean }
): { skip: true } | { skip: false; startDate: string; endDate: string } {
  const anchorDate = payload.grabDate || payload.origDate;
  if (anchorDate && targetDate === anchorDate) {
    if (!options?.targetAllDay || payload.allDaySource || isCrossDayEventPayload(payload)) {
      return { skip: true };
    }
  }
  const deltaDays = anchorDate
    ? Math.round(
        (parseYmdUtc(targetDate).getTime() - parseYmdUtc(anchorDate).getTime()) / 86400_000
      )
    : 0;
  const startDate = payload.origDate ? shiftYmd(payload.origDate, deltaDays) : targetDate;
  const spanDays =
    payload.origDate && payload.origEndDate && payload.origEndDate > payload.origDate
      ? Math.max(
          0,
          Math.round(
            (parseYmdUtc(payload.origEndDate).getTime() - parseYmdUtc(payload.origDate).getTime()) /
              86400_000
          )
        )
      : 0;
  return {
    skip: false,
    startDate,
    endDate: shiftYmd(startDate, spanDays),
  };
}

/** Viewer-only shared tasks may not toggle done from calendar checkboxes; server stays authoritative. */
export function canToggleCalendarTaskDone(item: Pick<CalendarItem, 'canEdit'>): boolean {
  return item.canEdit !== false;
}

export function timeToSlotIndex(hhmm: string): number {
  const mins = timeToMinutes(hhmm);
  if (mins === null) return 36; // default 09:00
  return Math.max(0, Math.min(95, Math.floor(mins / 15)));
}

/**
 * Computes 15-min CSS Grid row-start & row-span + equal-width overlap lanes (0..3)
 * and overflow clusters without any inline styles. Delegates to @workbench/shared.
 */
export function layoutDayTimedItems(
  items: readonly CalendarItem[],
  options?: TimelineLayoutOptions
): DayTimelineLayoutResult<CalendarItem> {
  return layoutDayTimelineItems(items, options);
}

/**
 * Fast client-side overlap detection for real-time NL preview bar (<1ms).
 */
export function findLocalConflicts(
  items: readonly CalendarItem[],
  draft: { startDate: string; endDate: string; startTime: string; endTime: string; allDay: boolean }
): CalendarItem[] {
  if (draft.allDay || !draft.startTime) return [];
  const dStart = timeToMinutes(draft.startTime);
  if (dStart === null) return [];
  const dEnd = draft.endTime ? (timeToMinutes(draft.endTime) ?? dStart + 60) : dStart + 60;

  return items.filter((it) => {
    if (it.allDay || !it.startTime) return false;
    if (it.endDate < draft.startDate || it.startDate > draft.endDate) return false;
    const iStart = timeToMinutes(it.startTime);
    if (iStart === null) return false;
    const iEnd = it.endTime ? (timeToMinutes(it.endTime) ?? iStart + 60) : iStart + 60;
    return dStart < iEnd && dEnd > iStart;
  });
}

export function eventAccentClass(item: CalendarItem): string {
  if (item.kind === 'task_block') return 'cal-accent-task';
  if (item.readOnly) return 'cal-accent-readonly';
  if (item.category === 'meeting' || item.category === 'work') return 'cal-accent-blue';
  if (item.category === 'deadline') return 'cal-accent-red';
  if (item.category === 'personal') return 'cal-accent-green';
  if (item.category === 'other') return 'cal-accent-amber';
  return 'cal-accent-blue';
}

export function formatCalendarPeriodLabel(
  mode: 'month' | 'week' | 'day',
  anchorYmd: string,
  weekFrom: string,
  weekTo: string
): string {
  if (mode === 'month') {
    return `${anchorYmd.slice(0, 4)}年${Number(anchorYmd.slice(5, 7))}月`;
  }
  if (mode === 'week') {
    const fm = Number(weekFrom.slice(5, 7));
    const fd = Number(weekFrom.slice(8, 10));
    const tm = Number(weekTo.slice(5, 7));
    const td = Number(weekTo.slice(8, 10));
    return fm === tm ? `${fm}月${fd}日 – ${td}日` : `${fm}月${fd}日 – ${tm}月${td}日`;
  }
  const jsDay = parseYmdUtc(anchorYmd).getUTCDay();
  const weekday = WEEKDAY_ZH[(jsDay + 6) % 7]!;
  return `${Number(anchorYmd.slice(5, 7))}月${Number(anchorYmd.slice(8, 10))}日 ${weekday}`;
}

export function multiDaySpanForWeek(
  item: CalendarItem,
  weekStartYmd: string,
  weekEndYmd: string
): { colStart: number; colSpan: number } | null {
  if (item.endDate < weekStartYmd || item.startDate > weekEndYmd) return null;
  const clampedStart = item.startDate < weekStartYmd ? weekStartYmd : item.startDate;
  const clampedEnd = item.endDate > weekEndYmd ? weekEndYmd : item.endDate;
  const diffStart = Math.round(
    (parseYmdUtc(clampedStart).getTime() - parseYmdUtc(weekStartYmd).getTime()) / 86400_000
  );
  const diffEnd = Math.round(
    (parseYmdUtc(clampedEnd).getTime() - parseYmdUtc(weekStartYmd).getTime()) / 86400_000
  );
  const colStart = Math.max(1, Math.min(7, diffStart + 1));
  const colSpan = Math.max(1, Math.min(8 - colStart, diffEnd - diffStart + 1));
  return { colStart, colSpan };
}
