import { computeCriticalDate, sortTasksByCriticalDate } from '@workbench/shared';
import type { TaskItem } from './types';

export const WIDGET_WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

export interface WidgetWeekRange {
  startYmd: string;
  endYmd: string;
}

export interface WidgetWeeklyTodoGroup {
  /** YYYY-MM-DD date of a day within the current Mon–Sun week. */
  key: string;
  ymd: string | null;
  label: string;
  weekdayLabel: string;
  dateLabel: string;
  isToday: boolean;
  isOverdue: boolean;
  items: TaskItem[];
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidYmd(value: string | null | undefined): value is string {
  if (!value || !YMD_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function weekdayIndex(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
  return (dt.getUTCDay() + 6) % 7; // Monday = 0
}

function formatMonthDay(ymd: string): string {
  return ymd.length >= 10 ? `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}` : ymd;
}

export function resolveWidgetWeekRange(
  todayYmd: string,
  weekStart?: string | null,
  weekEnd?: string | null
): WidgetWeekRange {
  const fallbackStart = isValidYmd(todayYmd)
    ? addDaysYmd(todayYmd, -weekdayIndex(todayYmd))
    : todayYmd;
  const fallbackEnd = isValidYmd(fallbackStart) ? addDaysYmd(fallbackStart, 6) : todayYmd;
  const startYmd = isValidYmd(weekStart) ? weekStart : fallbackStart;
  let endYmd = isValidYmd(weekEnd) ? weekEnd : fallbackEnd;
  if (isValidYmd(startYmd) && isValidYmd(endYmd) && endYmd < startYmd) {
    endYmd = addDaysYmd(startYmd, 6);
  }
  return { startYmd, endYmd };
}

function sortWithPinnedFirst(items: TaskItem[], todayYmd: string, ymd: string): TaskItem[] {
  const sorted = sortTasksByCriticalDate(items, todayYmd);
  const pinned = sorted.filter((t) => t.pinned_top3_date === todayYmd || t.pinned_top3_date === ymd);
  if (pinned.length === 0 || pinned.length === sorted.length) return sorted;
  const pinnedIds = new Set(pinned.map((t) => t.id));
  return [...pinned, ...sorted.filter((t) => !pinnedIds.has(t.id))];
}

/**
 * WEEK-TODO-01.002: groups unfinished tasks by day for the current Monday–Sunday week.
 * - Earlier days of this week stay in their own YYYY-MM-DD buckets (never merged into 已逾期).
 * - Pinned items sort first within their real-date bucket and never move to another day.
 * - Pre-week overdue, next week/later, done and cancelled items are strictly excluded.
 */
export function buildWidgetWeeklyTodoGroups(
  tasks: readonly TaskItem[],
  todayYmd: string,
  opts?: { weekStart?: string | null; weekEnd?: string | null }
): WidgetWeeklyTodoGroup[] {
  if (!isValidYmd(todayYmd)) return [];
  const { startYmd, endYmd } = resolveWidgetWeekRange(
    todayYmd,
    opts?.weekStart,
    opts?.weekEnd
  );
  const byDay = new Map<string, TaskItem[]>();
  const addToDay = (ymd: string, task: TaskItem) => {
    const list = byDay.get(ymd);
    if (list) list.push(task);
    else byDay.set(ymd, [task]);
  };

  for (const task of tasks) {
    if (!task || task.status === 'done' || task.status === 'cancelled') continue;
    const criticalDate = computeCriticalDate(task);
    if (criticalDate && criticalDate >= startYmd && criticalDate <= endYmd) addToDay(criticalDate, task);
    else if (!criticalDate && task.pinned_top3_date === todayYmd) addToDay(todayYmd, task);
  }

  const groups: WidgetWeeklyTodoGroup[] = [];
  for (let ymd = startYmd, n = 0; ymd <= endYmd && n < 7; ymd = addDaysYmd(ymd, 1), n += 1) {
    const items = byDay.get(ymd);
    if (!items || items.length === 0) continue;
    const weekdayLabel = WIDGET_WEEKDAY_LABELS[weekdayIndex(ymd)] ?? '';
    const isToday = ymd === todayYmd;
    groups.push({
      key: ymd,
      ymd,
      label: isToday ? `今天 · ${weekdayLabel}` : weekdayLabel,
      weekdayLabel,
      dateLabel: formatMonthDay(ymd),
      isToday,
      isOverdue: ymd < todayYmd,
      items: sortWithPinnedFirst(items, todayYmd, ymd),
    });
  }

  return groups;
}

export function summarizeWidgetWeekProgress(groups: readonly WidgetWeeklyTodoGroup[], doneCount: number) {
  const open = groups.reduce((sum, g) => sum + g.items.length, 0);
  const done = Math.max(0, doneCount);
  return { done, open, total: done + open, label: `本周进度：已完成 ${done} / ${done + open}` };
}
