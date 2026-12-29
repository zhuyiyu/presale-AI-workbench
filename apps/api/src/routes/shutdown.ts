import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { computeCriticalDate, isChinaWorkday, sortTasksByCriticalDate } from '@workbench/shared';
import { assessChangeImpact } from '../ai/intelligence.js';
import {
  computeCalendarFreeSlots,
  planSmartScheduleProposals,
  planTop3FillProposals,
  readUserScheduleConfig,
} from '../ai/scheduler-assist.js';
import type { AuthEnv } from '../auth/middleware.js';
import {
  listVisibleProjects,
  listVisibleTasks,
  type DbTaskRow,
} from '../db/repositories.js';

interface DbNoteRow {
  id: string;
  project_id: string | null;
  category: string;
  content: string;
  created_at: string;
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function isoToLocalYmd(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return s.slice(0, 10);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function createShutdownRoutes(db: DatabaseSync): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/preview', (c) => {
    const actor = c.get('actor');
    const today = c.req.query('date') ?? isoToLocalYmd(new Date().toISOString());
    const { holidayOverrides } = readUserScheduleConfig(db, actor.userId);

    // Next workday (defaults to tomorrow if tomorrow is a workday)
    let tomorrowDate = addDaysYmd(today, 1);
    let guard = 0;
    while (!isChinaWorkday(tomorrowDate, holidayOverrides) && guard < 10) {
      tomorrowDate = addDaysYmd(tomorrowDate, 1);
      guard += 1;
    }

    const isolatedIds = new Set(
      listVisibleProjects(db, actor, { forGlobalAi: false })
        .filter((p) => p.ai_scope_policy === 'isolated')
        .map((p) => p.id)
    );
    const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true });
    const projectMap = new Map(visibleProjects.map((p) => [p.id, p]));
    const allTasks = listVisibleTasks(db, actor, { forGlobalAi: true });

    // Step 1: Today's unfinished due / scheduled / pinned tasks + postpone impact preview
    const unfinishedRaw = sortTasksByCriticalDate(
      allTasks.filter((t: DbTaskRow) => {
        if (t.status === 'done' || t.status === 'cancelled') return false;
        const cd = computeCriticalDate(t);
        return (
          t.pinned_top3_date === today ||
          t.scheduled_date === today ||
          (cd !== '' && cd <= today)
        );
      }),
      today
    ).slice(0, 20);

    const unfinishedTasks = unfinishedRaw.map((t) => {
      const impact = assessChangeImpact(db, actor, {
        action: 'task.update',
        payload: {
          id: t.id,
          projectId: t.project_id,
          dueDate: tomorrowDate,
          priority: t.priority,
        },
        todayYmd: today,
      });
      return {
        id: t.id,
        projectId: t.project_id,
        projectName: t.project_id ? projectMap.get(t.project_id)?.name ?? '' : '',
        title: t.title,
        status: t.status,
        priority: t.priority,
        dueDate: t.due_date,
        waitingFor: t.waiting_for,
        followUpDate: t.follow_up_date,
        scheduledDate: t.scheduled_date,
        pinnedTop3Date: t.pinned_top3_date,
        version: t.version,
        postponeImpact: {
          hasRisks: impact.hasRisks,
          riskLevel: impact.riskLevel,
          summaryZh: impact.summaryZh,
        },
      };
    });

    // Step 2: Today's completed tasks + today's notes grouped by project
    const completedToday = allTasks.filter(
      (t) =>
        t.status === 'done' &&
        (isoToLocalYmd(t.completed_at || t.updated_at || '') === today ||
          (t.completed_at || t.updated_at || '').slice(0, 10) === today)
    );
    const notesToday = (
      db
        .prepare(
          `SELECT id, project_id, category, content, created_at
           FROM notes
           WHERE owner_id = ?
           ORDER BY created_at DESC LIMIT 100`
        )
        .all(actor.userId) as unknown as DbNoteRow[]
    ).filter(
      (n) =>
        (!n.project_id || !isolatedIds.has(n.project_id)) &&
        (isoToLocalYmd(n.created_at) === today || n.created_at.slice(0, 10) === today)
    ).slice(0, 30);

    const groupKeys = new Map<
      string,
      { projectId: string | null; projectName: string; completed: string[]; notes: string[] }
    >();
    const ensureGroup = (projectId: string | null) => {
      const key = projectId ?? '__general__';
      let g = groupKeys.get(key);
      if (!g) {
        g = {
          projectId,
          projectName: projectId ? projectMap.get(projectId)?.name ?? '关联项目' : '日常与通用事项',
          completed: [],
          notes: [],
        };
        groupKeys.set(key, g);
      }
      return g;
    };

    for (const t of completedToday) {
      ensureGroup(t.project_id).completed.push(t.title);
    }
    for (const n of notesToday) {
      ensureGroup(n.project_id).notes.push(n.content.trim().slice(0, 120));
    }

    const progressDrafts = [...groupKeys.values()].map((g) => {
      const lines: string[] = [`[${today} 日终进展]`];
      if (g.completed.length > 0) {
        lines.push(`完成：${g.completed.slice(0, 5).join('；')}`);
      }
      if (g.notes.length > 0) {
        lines.push(`要点：${g.notes.slice(0, 3).join('；')}`);
      }
      return {
        projectId: g.projectId,
        projectName: g.projectName,
        completedCount: g.completed.length,
        noteCount: g.notes.length,
        draftContent: lines.join('\n'),
      };
    });

    // Step 3: Tomorrow TOP3 + suggested focus blocks
    const top3Proposals = planTop3FillProposals(db, actor, tomorrowDate);
    const taskById = new Map(allTasks.map((t) => [t.id, t]));
    const tomorrowTop3 = top3Proposals.map((p) => {
      const taskId = String(p.payload.id ?? '');
      const task = taskById.get(taskId);
      return {
        taskId,
        title: task?.title ?? p.summaryZh ?? taskId,
        priority: task?.priority ?? '中',
        projectName: task?.project_id ? projectMap.get(task.project_id)?.name ?? '' : '',
        dueDate: task?.due_date ?? '',
      };
    });

    const blockProposals = planSmartScheduleProposals(db, actor, {
      from: tomorrowDate,
      days: 1,
      maxTasks: 3,
    });
    const tomorrowBlocks = blockProposals.map((p) => {
      const taskId = String(p.payload.id ?? '');
      const task = taskById.get(taskId);
      return {
        taskId,
        title: task?.title ?? p.summaryZh ?? taskId,
        date: String(p.payload.scheduledDate ?? tomorrowDate),
        start: String(p.payload.scheduledStart ?? '09:30'),
        end: String(p.payload.scheduledEnd ?? '10:30'),
        projectName: task?.project_id ? projectMap.get(task.project_id)?.name ?? '' : '',
      };
    });

    const tomorrowFreeSlots = computeCalendarFreeSlots(db, actor, {
      from: tomorrowDate,
      to: tomorrowDate,
      minMinutes: 30,
      forGlobalAi: true,
    }).freeSlots;

    return c.json({
      ok: true,
      date: today,
      tomorrowDate,
      unfinishedTasks,
      completedTodayCount: completedToday.length,
      progressDrafts,
      tomorrowTop3,
      tomorrowBlocks,
      tomorrowFreeSlots,
    });
  });

  return app;
}
