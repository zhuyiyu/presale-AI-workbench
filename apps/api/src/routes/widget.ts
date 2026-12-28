import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  endOfWeekYmd,
  groupTasksByTime,
  sortTasksByCriticalDate,
} from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import { listVisibleProjects, listVisibleTasks, safeJsonParse } from '../db/repositories.js';
import { queryCalendarRange } from './calendar.js';

const DEFAULT_WORK_TIMEZONE = 'Asia/Shanghai';
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function startOfWeekYmd(todayYmd: string): string {
  const [y, m, d] = todayYmd.split('-').map(Number);
  if (!y || !m || !d) return todayYmd;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const daysFromMonday = day === 0 ? 6 : day - 1;
  return addDaysYmd(todayYmd, -daysFromMonday);
}

function resolveWorkTimeZone(raw?: string): string {
  const candidate = (raw ?? '').trim() || DEFAULT_WORK_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_WORK_TIMEZONE;
  }
}

function toWorkYmd(value: string, timeZone: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  if (YMD_RE.test(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return trimmed.slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(parsed));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fall through to ISO slice
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function resolveTrustedPublicOrigin(raw?: string): string | undefined {
  const candidate = (raw ?? process.env.WB_PUBLIC_ORIGIN ?? '').trim();
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function createWidgetRoutes(
  db: DatabaseSync,
  options?: { publicOrigin?: string }
): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/bootstrap', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'widget.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Widget access denied' }, 403);
    }

    const workTz = resolveWorkTimeZone(c.req.query('tz'));
    const rawDate = c.req.query('date');
    const today = rawDate && YMD_RE.test(rawDate) ? rawDate : toWorkYmd(new Date().toISOString(), workTz);
    const weekStart = startOfWeekYmd(today);
    const weekEnd = endOfWeekYmd(today);

    const projects = listVisibleProjects(db, actor, { forGlobalAi: false });
    const projectNameMap = Object.fromEntries(projects.map((p) => [p.id, p.name]));

    const allTasks = sortTasksByCriticalDate(
      listVisibleTasks(db, actor, { forGlobalAi: false }),
      today
    );

    // Week tasks: open overdue/today/thisWeek + pinned top3 today + completed within the displayed Mon–Sun week in work timezone
    const openTasks = allTasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    const timeGroups = groupTasksByTime(openTasks, today);
    const weekBase = [...timeGroups.overdue, ...timeGroups.today, ...timeGroups.thisWeek];
    const weekBaseIds = new Set(weekBase.map((t) => t.id));
    const pinnedToday = openTasks.filter((t) => t.pinned_top3_date === today && !weekBaseIds.has(t.id));
    const weekOpen = sortTasksByCriticalDate([...weekBase, ...pinnedToday], today);
    const doneThisWeek = allTasks.filter((t) => {
      if (t.status !== 'done' || !t.completed_at) return false;
      const doneYmd = toWorkYmd(t.completed_at, workTz);
      return doneYmd >= weekStart && doneYmd <= weekEnd;
    });

    const todayCalendar = queryCalendarRange(db, actor, today, today, { forGlobalAi: false });
    const workScheduleRow = db
      .prepare(`SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'work_schedule'`)
      .get(actor.userId) as { value_json?: string } | undefined;
    let workSchedule: unknown;
    if (workScheduleRow && typeof workScheduleRow.value_json === 'string') {
      const parsed = safeJsonParse<unknown>(workScheduleRow.value_json, undefined);
      workSchedule = typeof parsed === 'string' ? safeJsonParse<unknown>(parsed, undefined) : parsed;
    }

    const trustedOrigin = resolveTrustedPublicOrigin(options?.publicOrigin);
    const identity: { origin?: string; tenantId: string; userId: string } = {
      ...(trustedOrigin ? { origin: trustedOrigin } : {}),
      tenantId: actor.tenantId ?? 'default',
      userId: actor.userId,
    };

    return c.json({
      ok: true,
      identity,
      today,
      weekStart,
      weekEnd,
      timeZone: workTz,
      syncedAt: new Date().toISOString(),
      stats: {
        doneCount: doneThisWeek.length,
        openWeekCount: weekOpen.length,
        totalWeekCount: weekOpen.length + doneThisWeek.length,
      },
      projectNameMap,
      weekTasks: weekOpen,
      doneTasks: doneThisWeek.slice(0, 20),
      todayEvents: todayCalendar.events,
      todayTaskBlocks: todayCalendar.taskBlocks,
      ...(workSchedule !== undefined ? { workSchedule } : {}),
    });
  });

  return app;
}
