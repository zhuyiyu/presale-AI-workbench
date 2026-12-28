import type { DatabaseSync } from 'node:sqlite';
import {
  isChinaWorkday,
  normalizeHolidayOverrides,
  normalizeWorkSchedulePrefs,
  sortTasksByCriticalDate,
  timeToMinutesShared,
  type Actor,
  type HolidayOverrides,
  type WorkSchedulePrefs,
} from '@workbench/shared';
import {
  listVisibleProjects,
  listVisibleTasks,
  safeJsonParse,
  type DbTaskRow,
} from '../db/repositories.js';
import { queryCalendarRange, type UnifiedCalendarItem } from '../routes/calendar.js';
import type { SuggestionDraft } from './context-builder.js';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_FREE_SLOT_DAYS = 14;
const MIN_TASK_SLOT_MINUTES = 30;

export interface UserScheduleConfig {
  workSchedule: WorkSchedulePrefs;
  holidayOverrides: HolidayOverrides;
}

export interface FreeSlot {
  date: string;
  start: string;
  end: string;
  minutes: number;
}

export interface CalendarFreeSlotDay {
  date: string;
  isWorkday: boolean;
  busyCount: number;
  freeSlots: FreeSlot[];
}

export interface CalendarFreeSlotsResult {
  days: CalendarFreeSlotDay[];
  freeSlots: FreeSlot[];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatMinutes(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

function isValidYmd(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDaysYmd(ymd: string, days: number): string {
  if (!isValidYmd(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function parseSettingJson(raw: string): unknown {
  const first = safeJsonParse<unknown>(raw, null);
  if (typeof first === 'string') {
    return safeJsonParse<unknown>(first, null);
  }
  return first;
}

/**
 * Reads the user's work_schedule and calendar_holidays settings with safe defaults.
 */
export function readUserScheduleConfig(db: DatabaseSync, userId: string): UserScheduleConfig {
  const rows = db
    .prepare(
      `SELECT setting_key, value_json
       FROM user_settings
       WHERE user_id = ? AND setting_key IN ('work_schedule', 'calendar_holidays')`
    )
    .all(userId) as Array<{ setting_key: string; value_json: string }>;

  let workScheduleRaw: unknown = null;
  let holidayOverridesRaw: unknown = null;
  for (const row of rows) {
    if (row.setting_key === 'work_schedule') {
      workScheduleRaw = parseSettingJson(row.value_json);
    } else if (row.setting_key === 'calendar_holidays') {
      holidayOverridesRaw = parseSettingJson(row.value_json);
    }
  }

  return {
    workSchedule: normalizeWorkSchedulePrefs(workScheduleRaw),
    holidayOverrides: normalizeHolidayOverrides(holidayOverridesRaw),
  };
}

function getIsolatedProjectIds(db: DatabaseSync, actor: Actor): Set<string> {
  return new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );
}

function buildYmdList(from: string, to: string, maxDays: number): string[] {
  if (!isValidYmd(from) || !isValidYmd(to) || from > to) return [];
  const dates: string[] = [];
  let cursor = from;
  while (cursor <= to && dates.length < maxDays) {
    dates.push(cursor);
    const next = addDaysYmd(cursor, 1);
    if (next === cursor) break;
    cursor = next;
  }
  return dates;
}

function clampInterval(
  startMin: number,
  endMin: number,
  windowStart: number,
  windowEnd: number
): { start: number; end: number } | null {
  const s = Math.max(windowStart, startMin);
  const e = Math.min(windowEnd, endMin);
  if (e <= s) return null;
  return { start: s, end: e };
}

function mergeIntervals(
  intervals: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) =>
    a.start !== b.start ? a.start - b.start : a.end - b.end
  );
  const merged: Array<{ start: number; end: number }> = [];
  for (const cur of sorted) {
    const last = merged[merged.length - 1];
    if (last && cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function itemTimeRange(item: UnifiedCalendarItem): { start: number; end: number } | null {
  const start = timeToMinutesShared(item.startTime);
  if (start < 0) return null;
  const parsedEnd = item.endTime ? timeToMinutesShared(item.endTime) : start + 60;
  const end = parsedEnd >= 0 ? parsedEnd : start + 60;
  if (end <= start) return null;
  return { start, end };
}

/**
 * Computes free working slots across `[from..to]` (capped at 14 days).
 * Non-workdays (China statutory holidays / weekends / overrides) are skipped.
 * Busy intervals come from the configured lunch break and timed calendar items;
 * isolated project items are strictly excluded unless `forGlobalAi === false`.
 */
export function computeCalendarFreeSlots(
  db: DatabaseSync,
  actor: Actor,
  options: { from: string; to: string; minMinutes?: number; forGlobalAi?: boolean }
): CalendarFreeSlotsResult {
  const dates = buildYmdList(options.from, options.to, MAX_FREE_SLOT_DAYS);
  if (dates.length === 0) {
    return { days: [], freeSlots: [] };
  }

  const { workSchedule, holidayOverrides } = readUserScheduleConfig(db, actor.userId);
  const workStartMin = timeToMinutesShared(workSchedule.workStart);
  const workEndMin = timeToMinutesShared(workSchedule.workEnd);
  const excludeIsolated = options.forGlobalAi !== false;
  const minMinutes = Number.isFinite(options.minMinutes)
    ? Math.max(0, Number(options.minMinutes))
    : 30;

  const effectiveTo = dates[dates.length - 1]!;
  const isolatedIds = excludeIsolated ? getIsolatedProjectIds(db, actor) : new Set<string>();
  const range = queryCalendarRange(db, actor, options.from, effectiveTo, {
    forGlobalAi: excludeIsolated,
  });

  const timedItems = range.items.filter((item) => {
    if (item.allDay || !item.startTime) return false;
    if (excludeIsolated && item.projectId && isolatedIds.has(item.projectId)) return false;
    return itemTimeRange(item) !== null;
  });

  const days: CalendarFreeSlotDay[] = [];
  const allFreeSlots: FreeSlot[] = [];

  for (const date of dates) {
    const isWorkday = isChinaWorkday(date, holidayOverrides);
    if (!isWorkday) {
      days.push({ date, isWorkday: false, busyCount: 0, freeSlots: [] });
      continue;
    }

    if (workStartMin < 0 || workEndMin < 0 || workEndMin <= workStartMin) {
      days.push({ date, isWorkday: true, busyCount: 0, freeSlots: [] });
      continue;
    }

    const rawIntervals: Array<{ start: number; end: number }> = [];

    if (workSchedule.lunchEnabled) {
      const lunchStart = timeToMinutesShared(workSchedule.lunchStart);
      const lunchEnd = timeToMinutesShared(workSchedule.lunchEnd);
      if (lunchStart >= 0 && lunchEnd > lunchStart) {
        const clamped = clampInterval(lunchStart, lunchEnd, workStartMin, workEndMin);
        if (clamped) rawIntervals.push(clamped);
      }
    }

    for (const item of timedItems) {
      if (item.startDate > date || item.endDate < date) continue;
      const timeRange = itemTimeRange(item);
      if (!timeRange) continue;
      const clamped = clampInterval(timeRange.start, timeRange.end, workStartMin, workEndMin);
      if (clamped) rawIntervals.push(clamped);
    }

    const merged = mergeIntervals(rawIntervals);
    const gaps: Array<{ start: number; end: number }> = [];
    let cursor = workStartMin;
    for (const interval of merged) {
      if (interval.start > cursor) {
        gaps.push({ start: cursor, end: interval.start });
      }
      if (interval.end > cursor) cursor = interval.end;
    }
    if (cursor < workEndMin) {
      gaps.push({ start: cursor, end: workEndMin });
    }

    const freeSlots: FreeSlot[] = gaps
      .filter((gap) => gap.end - gap.start >= minMinutes)
      .map((gap) => ({
        date,
        start: formatMinutes(gap.start),
        end: formatMinutes(gap.end),
        minutes: gap.end - gap.start,
      }));

    days.push({
      date,
      isWorkday: true,
      busyCount: merged.length,
      freeSlots,
    });
    allFreeSlots.push(...freeSlots);
  }

  return { days, freeSlots: allFreeSlots };
}

function taskDurationMinutes(priority: string): number {
  const normalized = (priority ?? '').trim().toLowerCase();
  if (normalized === '高' || normalized === 'high' || normalized === 'p0' || normalized === 'p1') {
    return 60;
  }
  if (normalized === '中' || normalized === 'medium' || normalized === 'p2') {
    return 45;
  }
  return 30;
}

/**
 * Greedily proposes schedule blocks for open, unscheduled, non-isolated tasks
 * using real free slots from the user's work calendar.
 */
export function planSmartScheduleProposals(
  db: DatabaseSync,
  actor: Actor,
  options: { from?: string; days?: number; maxTasks?: number } = {}
): SuggestionDraft[] {
  const todayDefault = new Date().toISOString().slice(0, 10);
  const from = options.from && isValidYmd(options.from) ? options.from : todayDefault;
  const daysRaw = Number.isFinite(options.days) ? Number(options.days) : 5;
  const days = Math.max(1, Math.min(MAX_FREE_SLOT_DAYS, Math.floor(daysRaw)));
  const maxTasksRaw = Number.isFinite(options.maxTasks) ? Number(options.maxTasks) : 5;
  const maxTasks = Math.max(1, Math.min(20, Math.floor(maxTasksRaw)));

  const isolatedIds = getIsolatedProjectIds(db, actor);
  const candidates = listVisibleTasks(db, actor, { forGlobalAi: true })
    .filter((t: DbTaskRow) => t.status !== 'done' && t.status !== 'cancelled')
    .filter((t: DbTaskRow) => !t.scheduled_date)
    .filter((t: DbTaskRow) => !t.project_id || !isolatedIds.has(t.project_id));

  const tasks = sortTasksByCriticalDate(candidates, from).slice(0, maxTasks);
  if (tasks.length === 0) return [];

  const to = addDaysYmd(from, days - 1);
  const free = computeCalendarFreeSlots(db, actor, {
    from,
    to,
    minMinutes: MIN_TASK_SLOT_MINUTES,
    forGlobalAi: true,
  });

  const slots = free.freeSlots
    .map((slot) => {
      const startMin = timeToMinutesShared(slot.start);
      const endMin = timeToMinutesShared(slot.end);
      if (startMin < 0 || endMin <= startMin) return null;
      return {
        date: slot.date,
        startMin,
        endMin,
        cursorMin: startMin,
      };
    })
    .filter(
      (
        slot
      ): slot is { date: string; startMin: number; endMin: number; cursorMin: number } =>
        slot !== null
    );

  const proposals: SuggestionDraft[] = [];
  for (const task of tasks) {
    const desired = taskDurationMinutes(task.priority);
    let chosen: { slot: (typeof slots)[number]; duration: number } | null = null;

    for (const slot of slots) {
      if (slot.endMin - slot.cursorMin >= desired) {
        chosen = { slot, duration: desired };
        break;
      }
    }
    if (!chosen) {
      for (const slot of slots) {
        const remaining = slot.endMin - slot.cursorMin;
        if (remaining >= MIN_TASK_SLOT_MINUTES) {
          chosen = { slot, duration: Math.min(desired, remaining) };
          break;
        }
      }
    }
    if (!chosen) continue;

    const scheduledStart = formatMinutes(chosen.slot.cursorMin);
    chosen.slot.cursorMin += chosen.duration;
    const scheduledEnd = formatMinutes(chosen.slot.cursorMin);

    proposals.push({
      actionName: 'task.schedule_block',
      projectId: task.project_id,
      payload: {
        id: task.id,
        scheduledDate: chosen.slot.date,
        scheduledStart,
        scheduledEnd,
      },
      summaryZh: `排期 · ${task.title.slice(0, 20)} → ${chosen.slot.date.slice(5)} ${scheduledStart}`,
    });
  }

  return proposals;
}

function extractFocusPinnedIds(focusRaw: unknown, todayYmd: string): Set<string> {
  const ids = new Set<string>();
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) {
        ids.add(item.trim());
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const id =
          typeof obj.taskId === 'string'
            ? obj.taskId
            : typeof obj.task_id === 'string'
              ? obj.task_id
              : typeof obj.id === 'string'
                ? obj.id
                : '';
        if (id.trim()) ids.add(id.trim());
      }
    }
  };

  if (Array.isArray(focusRaw)) {
    for (const entry of focusRaw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (obj.date === todayYmd) {
        collect(obj.items);
        collect(obj.pinned);
      }
    }
    return ids;
  }

  if (!focusRaw || typeof focusRaw !== 'object') return ids;
  const entry = (focusRaw as Record<string, unknown>)[todayYmd];
  if (Array.isArray(entry)) {
    collect(entry);
  } else if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    collect(obj.items);
    collect(obj.pinned);
  }
  return ids;
}

/**
 * Proposes top-3 focus fill suggestions for `todayYmd` when fewer than 3 tasks are pinned.
 */
export function planTop3FillProposals(
  db: DatabaseSync,
  actor: Actor,
  todayYmd: string
): SuggestionDraft[] {
  const isolatedIds = getIsolatedProjectIds(db, actor);
  const visibleTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t: DbTaskRow) => !t.project_id || !isolatedIds.has(t.project_id)
  );

  const currentPinnedIds = new Set<string>();
  for (const t of visibleTasks) {
    if (
      t.pinned_top3_date === todayYmd &&
      t.status !== 'done' &&
      t.status !== 'cancelled'
    ) {
      currentPinnedIds.add(t.id);
    }
  }

  const focusRow = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = 'focus'`
    )
    .get(actor.userId) as { value_json: string } | undefined;
  if (focusRow) {
    const focusRaw = parseSettingJson(focusRow.value_json);
    for (const id of extractFocusPinnedIds(focusRaw, todayYmd)) {
      currentPinnedIds.add(id);
    }
  }

  const remaining = Math.max(0, 3 - currentPinnedIds.size);
  if (remaining === 0) return [];

  const candidates = visibleTasks
    .filter((t: DbTaskRow) => t.status !== 'done' && t.status !== 'cancelled')
    .filter((t: DbTaskRow) => !currentPinnedIds.has(t.id));

  const picked = sortTasksByCriticalDate(candidates, todayYmd).slice(0, remaining);

  return picked.map((task) => ({
    actionName: 'task.set_top3',
    projectId: task.project_id,
    payload: { id: task.id, date: todayYmd, pinned: true },
    summaryZh: `设今日重点 · ${task.title.slice(0, 24)}`,
  }));
}
