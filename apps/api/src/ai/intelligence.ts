import { safePending } from '../actions/suggestion-guard.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeCriticalDate,
  isChinaWorkday,
  sortTasksByCriticalDate,
  timeToMinutesShared,
  type Actor,
  type ImpactAlternativeSlot,
  type ImpactAssessment,
  type ImpactConflictItem,
  type ProjectBrief,
} from '@workbench/shared';
import {
  listUserCaptures,
  listVisibleProjects,
  listVisibleTasks,
  type DbEventRow,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import { queryCalendarRange, type UnifiedCalendarItem } from '../routes/calendar.js';
import { computeCalendarFreeSlots, readUserScheduleConfig } from './scheduler-assist.js';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

interface DbNoteRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  category: string;
  content: string;
  pinned: number;
  version: number;
  created_at: string;
  updated_at: string;
}

interface DbChangeBatchRow {
  id: string;
  user_id: string;
  project_id: string | null;
  action_name: string;
  via: string;
  summary_zh: string;
  undone: number;
  created_at: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function defaultTodayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

function isValidYmd(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDaysYmd(ymd: string, delta: number): string {
  if (!isValidYmd(ymd)) return ymd;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + delta));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function truncateText(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  return `${raw.slice(0, Math.max(0, max - 1))}…`;
}

function getIsolatedProjectIds(db: DatabaseSync, actor: Actor): Set<string> {
  return new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );
}

function listNonIsolatedNotes(
  db: DatabaseSync,
  actor: Actor,
  isolatedIds: Set<string>
): DbNoteRow[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT n.*
       FROM notes n
       LEFT JOIN projects p ON p.id = n.project_id
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE (n.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
         AND (n.project_id IS NULL OR p.ai_scope_policy != 'isolated')
       ORDER BY n.pinned DESC, n.created_at DESC`
    )
    .all(actor.userId, actor.userId) as unknown as DbNoteRow[];
  return rows.filter((n) => !n.project_id || !isolatedIds.has(n.project_id));
}

function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,，。、;；:：/\\|()（）【】[\]<>《》\-_]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

export interface EntityContextResult {
  ok: boolean;
  error?: string;
  target: {
    type: 'project' | 'task' | 'event' | 'note' | 'query';
    id: string | null;
    title: string;
    detail: Record<string, unknown>;
  } | null;
  relatedProjects: Array<{
    id: string;
    name: string;
    client: string;
    stage: string;
    risk: string;
    dueDate: string;
    reason: string;
  }>;
  relatedTasks: Array<{
    id: string;
    projectId: string | null;
    title: string;
    status: string;
    priority: string;
    dueDate: string;
    followUpDate: string;
    waitingFor: string;
    waitContact: string;
  }>;
  recentNotes: Array<{
    id: string;
    projectId: string | null;
    category: string;
    content: string;
    createdAt: string;
  }>;
  upcomingEvents: Array<{
    id: string;
    projectId: string | null;
    title: string;
    startDate: string;
    endDate: string;
    startTime: string;
    endTime: string;
    kind: string;
  }>;
  recentChanges: Array<{
    id: string;
    actionName: string;
    summaryZh: string;
    createdAt: string;
    undone: boolean;
  }>;
}

/**
 * Single-source-of-truth entity context aggregator.
 * Strictly excludes all projects with ai_scope_policy = 'isolated' and their child items.
 */
export function buildEntityContext(
  db: DatabaseSync,
  actor: Actor,
  options: { id?: string; q?: string; limit?: number; todayYmd?: string }
): EntityContextResult {
  const today = options.todayYmd && isValidYmd(options.todayYmd) ? options.todayYmd : defaultTodayYmd();
  const id = (options.id ?? '').trim();
  const q = (options.q ?? '').trim();
  const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 10)));

  const isolatedIds = getIsolatedProjectIds(db, actor);
  const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => !isolatedIds.has(p.id)
  );
  const visibleTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );
  const visibleNotes = listNonIsolatedNotes(db, actor, isolatedIds);
  const nextWeek = addDaysYmd(today, 7);
  const range = queryCalendarRange(db, actor, today, nextWeek, { forGlobalAi: true });
  const visibleEvents = range.items.filter((it) => !it.projectId || !isolatedIds.has(it.projectId));

  // Explicit privacy guard: if the caller passed an isolated entity ID, deny with zero leak
  if (id) {
    if (isolatedIds.has(id)) {
      return {
        ok: false,
        error: 'not_found_or_isolated',
        target: null,
        relatedProjects: [],
        relatedTasks: [],
        recentNotes: [],
        upcomingEvents: [],
        recentChanges: [],
      };
    }
    const rawTask = db
      .prepare('SELECT project_id FROM tasks WHERE id = ?')
      .get(id) as { project_id: string | null } | undefined;
    if (rawTask?.project_id && isolatedIds.has(rawTask.project_id)) {
      return {
        ok: false,
        error: 'not_found_or_isolated',
        target: null,
        relatedProjects: [],
        relatedTasks: [],
        recentNotes: [],
        upcomingEvents: [],
        recentChanges: [],
      };
    }
    const rawNote = db
      .prepare('SELECT project_id FROM notes WHERE id = ?')
      .get(id) as { project_id: string | null } | undefined;
    if (rawNote?.project_id && isolatedIds.has(rawNote.project_id)) {
      return {
        ok: false,
        error: 'not_found_or_isolated',
        target: null,
        relatedProjects: [],
        relatedTasks: [],
        recentNotes: [],
        upcomingEvents: [],
        recentChanges: [],
      };
    }
    const rawEvent = db
      .prepare('SELECT project_id FROM events WHERE id = ?')
      .get(id) as { project_id: string | null } | undefined;
    if (rawEvent?.project_id && isolatedIds.has(rawEvent.project_id)) {
      return {
        ok: false,
        error: 'not_found_or_isolated',
        target: null,
        relatedProjects: [],
        relatedTasks: [],
        recentNotes: [],
        upcomingEvents: [],
        recentChanges: [],
      };
    }
  }

  let target: EntityContextResult['target'] = null;
  let anchorProject: DbProjectRow | null = null;
  let keywordSeed = q;

  if (id) {
    const p = visibleProjects.find((x) => x.id === id);
    if (p) {
      anchorProject = p;
      keywordSeed = `${p.name} ${p.client} ${p.type}`;
      target = {
        type: 'project',
        id: p.id,
        title: p.name,
        detail: {
          id: p.id,
          name: p.name,
          client: p.client,
          type: p.type,
          stage: p.stage,
          status: p.status,
          priority: p.priority,
          risk: p.risk,
          dueDate: p.due_date,
          progressSummary: p.progress_summary,
          nextStep: p.next_step,
          version: p.version,
        },
      };
    } else {
      const t = visibleTasks.find((x) => x.id === id);
      if (t) {
        anchorProject = t.project_id
          ? visibleProjects.find((x) => x.id === t.project_id) ?? null
          : null;
        keywordSeed = `${t.title} ${anchorProject?.name ?? ''} ${anchorProject?.client ?? ''}`;
        target = {
          type: 'task',
          id: t.id,
          title: t.title,
          detail: {
            id: t.id,
            projectId: t.project_id,
            title: t.title,
            status: t.status,
            priority: t.priority,
            dueDate: t.due_date,
            followUpDate: t.follow_up_date,
            waitingFor: t.waiting_for,
            waitContact: t.wait_contact,
            waitContactRole: t.wait_contact_role,
            followUpCount: t.follow_up_count,
            scheduledDate: t.scheduled_date,
            scheduledStart: t.scheduled_start,
            scheduledEnd: t.scheduled_end,
            estimatedMinutes: t.estimated_minutes,
            note: t.note,
            version: t.version,
          },
        };
      } else {
        const n = visibleNotes.find((x) => x.id === id);
        if (n) {
          anchorProject = n.project_id
            ? visibleProjects.find((x) => x.id === n.project_id) ?? null
            : null;
          keywordSeed = `${n.content.slice(0, 80)} ${anchorProject?.name ?? ''}`;
          target = {
            type: 'note',
            id: n.id,
            title: truncateText(n.content, 60),
            detail: {
              id: n.id,
              projectId: n.project_id,
              category: n.category,
              content: truncateText(n.content, 800),
              pinned: Boolean(n.pinned),
              version: n.version,
            },
          };
        } else {
          const ev = visibleEvents.find((x) => x.masterId === id || x.id === id);
          if (ev) {
            anchorProject = ev.projectId
              ? visibleProjects.find((x) => x.id === ev.projectId) ?? null
              : null;
            keywordSeed = `${ev.title} ${anchorProject?.name ?? ''}`;
            target = {
              type: 'event',
              id: ev.masterId,
              title: ev.title,
              detail: {
                id: ev.masterId,
                projectId: ev.projectId,
                title: ev.title,
                startDate: ev.startDate,
                endDate: ev.endDate,
                startTime: ev.startTime,
                endTime: ev.endTime,
                location: ev.location,
                category: ev.category,
              },
            };
          } else {
            // Fallback lookup for events outside the 7-day window, with ownership/visibility and isolation checks.
            const rawEventRow = db
              .prepare('SELECT * FROM events WHERE id = ?')
              .get(id) as DbEventRow | undefined;
            let eventVisible = false;
            if (
              rawEventRow &&
              !(rawEventRow.project_id && isolatedIds.has(rawEventRow.project_id))
            ) {
              if (rawEventRow.owner_id === actor.userId) {
                eventVisible = true;
              } else if (rawEventRow.project_id) {
                const sharedRow = db
                  .prepare(
                    `SELECT 1 AS ok
                     FROM projects p
                     JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
                     WHERE p.id = ? AND p.visibility = 'shared'`
                  )
                  .get(actor.userId, rawEventRow.project_id) as { ok: number } | undefined;
                eventVisible = Boolean(sharedRow);
              }
            }
            if (eventVisible && rawEventRow) {
              anchorProject = rawEventRow.project_id
                ? visibleProjects.find((x) => x.id === rawEventRow.project_id) ?? null
                : null;
              keywordSeed = `${rawEventRow.title} ${anchorProject?.name ?? ''}`;
              target = {
                type: 'event',
                id: rawEventRow.id,
                title: rawEventRow.title,
                detail: {
                  id: rawEventRow.id,
                  projectId: rawEventRow.project_id,
                  title: rawEventRow.title,
                  startDate: rawEventRow.start_date,
                  endDate: rawEventRow.end_date,
                  startTime: rawEventRow.start_time,
                  endTime: rawEventRow.end_time,
                  location: rawEventRow.location,
                  category: rawEventRow.category,
                },
              };
            }
          }
        }
      }
    }
    if (!target) {
      return {
        ok: false,
        error: 'not_found_or_isolated',
        target: null,
        relatedProjects: [],
        relatedTasks: [],
        recentNotes: [],
        upcomingEvents: [],
        recentChanges: [],
      };
    }
  } else if (q) {
    const qLower = q.toLowerCase();
    const matchedProj = visibleProjects.find(
      (p) =>
        p.name.toLowerCase().includes(qLower) ||
        p.client.toLowerCase().includes(qLower) ||
        p.progress_summary.toLowerCase().includes(qLower)
    );
    if (matchedProj) {
      anchorProject = matchedProj;
      target = {
        type: 'project',
        id: matchedProj.id,
        title: matchedProj.name,
        detail: {
          id: matchedProj.id,
          name: matchedProj.name,
          client: matchedProj.client,
          stage: matchedProj.stage,
          status: matchedProj.status,
          priority: matchedProj.priority,
          risk: matchedProj.risk,
          dueDate: matchedProj.due_date,
          progressSummary: matchedProj.progress_summary,
          nextStep: matchedProj.next_step,
        },
      };
    } else {
      const matchedTask = visibleTasks.find(
        (t) => t.title.toLowerCase().includes(qLower) || t.note.toLowerCase().includes(qLower)
      );
      if (matchedTask) {
        anchorProject = matchedTask.project_id
          ? visibleProjects.find((x) => x.id === matchedTask.project_id) ?? null
          : null;
        target = {
          type: 'task',
          id: matchedTask.id,
          title: matchedTask.title,
          detail: {
            id: matchedTask.id,
            projectId: matchedTask.project_id,
            title: matchedTask.title,
            status: matchedTask.status,
            priority: matchedTask.priority,
            dueDate: matchedTask.due_date,
            followUpDate: matchedTask.follow_up_date,
            waitingFor: matchedTask.waiting_for,
            waitContact: matchedTask.wait_contact,
          },
        };
      } else {
        target = {
          type: 'query',
          id: null,
          title: q,
          detail: { query: q },
        };
      }
    }
  } else {
    target = {
      type: 'query',
      id: null,
      title: '全局上下文',
      detail: { today },
    };
  }

  const keywords = extractKeywords(keywordSeed);
  const relatedProjects: EntityContextResult['relatedProjects'] = [];
  const relatedProjectIds = new Set<string>();
  if (anchorProject) relatedProjectIds.add(anchorProject.id);

  for (const p of visibleProjects) {
    if (anchorProject && p.id === anchorProject.id) continue;
    let reason = '';
    if (anchorProject?.client && p.client && p.client.trim() === anchorProject.client.trim()) {
      reason = `同客户（${p.client}）`;
    } else if (q && (p.name.toLowerCase().includes(q.toLowerCase()) || p.client.toLowerCase().includes(q.toLowerCase()))) {
      reason = '关键词匹配';
    } else if (
      keywords.some(
        (kw) =>
          p.name.toLowerCase().includes(kw) ||
          (p.client && p.client.toLowerCase().includes(kw))
      )
    ) {
      reason = '关键词关联';
    }
    if (reason) {
      relatedProjectIds.add(p.id);
      relatedProjects.push({
        id: p.id,
        name: p.name,
        client: p.client,
        stage: p.stage,
        risk: p.risk,
        dueDate: p.due_date,
        reason,
      });
      if (relatedProjects.length >= 5) break;
    }
  }

  const qLower = q.toLowerCase();
  const filteredTasks = visibleTasks.filter((t) => {
    if (target?.type === 'task' && t.id === target.id) return false;
    if (t.project_id && relatedProjectIds.has(t.project_id)) return true;
    if (qLower && (t.title.toLowerCase().includes(qLower) || t.note.toLowerCase().includes(qLower))) {
      return true;
    }
    if (!anchorProject && !qLower) return t.status !== 'done' && t.status !== 'cancelled';
    return keywords.some((kw) => t.title.toLowerCase().includes(kw));
  });
  const sortedTasks = sortTasksByCriticalDate(filteredTasks, today).slice(0, Math.min(10, limit));

  const filteredNotes = visibleNotes
    .filter((n) => {
      if (target?.type === 'note' && n.id === target.id) return false;
      if (n.project_id && relatedProjectIds.has(n.project_id)) return true;
      if (qLower && n.content.toLowerCase().includes(qLower)) return true;
      if (!anchorProject && !qLower) return true;
      return keywords.some((kw) => n.content.toLowerCase().includes(kw));
    })
    .slice(0, 5);

  const filteredEvents = visibleEvents
    .filter((ev) => {
      if (ev.projectId && relatedProjectIds.has(ev.projectId)) return true;
      if (qLower && ev.title.toLowerCase().includes(qLower)) return true;
      if (!anchorProject && !qLower) return true;
      return keywords.some((kw) => ev.title.toLowerCase().includes(kw));
    })
    .slice(0, 10);

  const rawChanges = db
    .prepare(
      `SELECT id, user_id, project_id, action_name, via, summary_zh, undone, created_at
       FROM change_batches
       WHERE user_id = ?
       ORDER BY created_at DESC LIMIT 30`
    )
    .all(actor.userId) as unknown as DbChangeBatchRow[];

  const recentChanges = rawChanges
    .filter((ch) => {
      if (ch.project_id && isolatedIds.has(ch.project_id)) return false;
      if (anchorProject && ch.project_id) return relatedProjectIds.has(ch.project_id);
      return true;
    })
    .slice(0, 3)
    .map((ch) => ({
      id: ch.id,
      actionName: ch.action_name,
      summaryZh: ch.summary_zh,
      createdAt: ch.created_at,
      undone: Boolean(ch.undone),
    }));

  return {
    ok: true,
    target,
    relatedProjects,
    relatedTasks: sortedTasks.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      dueDate: t.due_date,
      followUpDate: t.follow_up_date,
      waitingFor: t.waiting_for,
      waitContact: t.wait_contact ?? '',
    })),
    recentNotes: filteredNotes.map((n) => ({
      id: n.id,
      projectId: n.project_id,
      category: n.category,
      content: truncateText(n.content, 400),
      createdAt: n.created_at,
    })),
    upcomingEvents: filteredEvents.map((ev) => ({
      id: ev.masterId,
      projectId: ev.projectId,
      title: ev.title,
      startDate: ev.startDate,
      endDate: ev.endDate,
      startTime: ev.startTime,
      endTime: ev.endTime,
      kind: ev.kind,
    })),
    recentChanges,
  };
}

function resolveItemMinutes(item: UnifiedCalendarItem): { start: number; end: number } | null {
  if (item.allDay || !item.startTime) return null;
  const s = timeToMinutesShared(item.startTime);
  if (s < 0) return null;
  const eRaw = item.endTime ? timeToMinutesShared(item.endTime) : s + 30;
  const e = eRaw > s ? eRaw : Math.min(24 * 60, s + 30);
  return { start: s, end: e };
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Deterministic pre-write impact assessment for scheduling, rescheduling, and milestone changes.
 * Strictly filters isolated projects.
 */
export function assessChangeImpact(
  db: DatabaseSync,
  actor: Actor,
  options: {
    action: string;
    payload: Record<string, unknown>;
    todayYmd?: string;
  }
): ImpactAssessment {
  const today = options.todayYmd && isValidYmd(options.todayYmd) ? options.todayYmd : defaultTodayYmd();
  const action = (options.action || 'task.update').trim();
  const payload = options.payload ?? {};

  const isolatedIds = getIsolatedProjectIds(db, actor);
  const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => !isolatedIds.has(p.id)
  );
  const visibleTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );
  const projectMap = new Map(visibleProjects.map((p) => [p.id, p]));

  const masterId = typeof payload.id === 'string' ? payload.id.trim() : '';
  const existingTask = masterId ? visibleTasks.find((t) => t.id === masterId) ?? null : null;
  const projectIdRaw =
    typeof payload.projectId === 'string' && payload.projectId.trim()
      ? payload.projectId.trim()
      : existingTask?.project_id ??
        (action.startsWith('project.') && masterId ? masterId : null);
  const projectId = projectIdRaw && !isolatedIds.has(projectIdRaw) ? projectIdRaw : null;

  // Determine target date & time window
  let targetDate = '';
  if (typeof payload.scheduledDate === 'string' && isValidYmd(payload.scheduledDate)) {
    targetDate = payload.scheduledDate;
  } else if (typeof payload.startDate === 'string' && isValidYmd(payload.startDate)) {
    targetDate = payload.startDate;
  } else if (typeof payload.dueDate === 'string' && isValidYmd(payload.dueDate)) {
    targetDate = payload.dueDate;
  } else if (typeof payload.date === 'string' && isValidYmd(payload.date)) {
    targetDate = payload.date;
  } else if (action === 'task.postpone' && typeof payload.days === 'number' && Number.isFinite(payload.days)) {
    const base =
      (existingTask?.due_date && isValidYmd(existingTask.due_date) ? existingTask.due_date : '') ||
      (existingTask?.scheduled_date && isValidYmd(existingTask.scheduled_date)
        ? existingTask.scheduled_date
        : '') ||
      today;
    targetDate = addDaysYmd(base, Math.trunc(payload.days));
  } else if (existingTask?.scheduled_date && isValidYmd(existingTask.scheduled_date)) {
    targetDate = existingTask.scheduled_date;
  } else if (existingTask?.due_date && isValidYmd(existingTask.due_date)) {
    targetDate = existingTask.due_date;
  } else {
    targetDate = today;
  }

  const startTimeStr =
    typeof payload.scheduledStart === 'string' && payload.scheduledStart.trim()
      ? payload.scheduledStart.trim()
      : typeof payload.startTime === 'string' && payload.startTime.trim()
        ? payload.startTime.trim()
        : existingTask?.scheduled_start ?? '';
  const endTimeStr =
    typeof payload.scheduledEnd === 'string' && payload.scheduledEnd.trim()
      ? payload.scheduledEnd.trim()
      : typeof payload.endTime === 'string' && payload.endTime.trim()
        ? payload.endTime.trim()
        : existingTask?.scheduled_end ?? '';

  const startMin = startTimeStr ? timeToMinutesShared(startTimeStr) : -1;
  let endMin = endTimeStr ? timeToMinutesShared(endTimeStr) : -1;
  if (startMin >= 0 && endMin <= startMin) {
    const est =
      typeof payload.estimatedMinutes === 'number' && payload.estimatedMinutes > 0
        ? payload.estimatedMinutes
        : existingTask?.estimated_minutes && existingTask.estimated_minutes > 0
          ? existingTask.estimated_minutes
          : 60;
    endMin = Math.min(24 * 60, startMin + est);
  }
  const proposedDuration =
    startMin >= 0 && endMin > startMin
      ? endMin - startMin
      : typeof payload.estimatedMinutes === 'number' && payload.estimatedMinutes > 0
        ? payload.estimatedMinutes
        : existingTask?.estimated_minutes && existingTask.estimated_minutes > 0
          ? existingTask.estimated_minutes
          : 60;

  // 1. Time conflicts on targetDate
  const range = queryCalendarRange(db, actor, targetDate, targetDate, { forGlobalAi: true });
  const dayTimedItems = range.items.filter((it) => {
    if (it.projectId && isolatedIds.has(it.projectId)) return false;
    if (masterId && (it.masterId === masterId || it.id === `task:${masterId}` || it.id === `event:${masterId}`)) {
      return false;
    }
    return resolveItemMinutes(it) !== null;
  });

  const timeConflicts: ImpactConflictItem[] = [];
  if (startMin >= 0 && endMin > startMin) {
    for (const item of dayTimedItems) {
      const r = resolveItemMinutes(item);
      if (!r) continue;
      if (intervalsOverlap(startMin, endMin, r.start, r.end)) {
        timeConflicts.push({
          kind: item.kind === 'event' ? 'event' : 'task',
          id: item.masterId,
          title: item.title,
          date: targetDate,
          start: item.startTime,
          end: item.endTime || '',
          projectName: item.projectId ? projectMap.get(item.projectId)?.name : undefined,
        });
      }
    }
  }

  // 2. Workload warning (work_schedule capacity + lunch conflict)
  const { workSchedule, holidayOverrides } = readUserScheduleConfig(db, actor.userId);
  const workStartMin = Math.max(0, timeToMinutesShared(workSchedule.workStart));
  const workEndMin = Math.max(workStartMin + 60, timeToMinutesShared(workSchedule.workEnd));
  const lunchStartMin = workSchedule.lunchEnabled ? timeToMinutesShared(workSchedule.lunchStart) : -1;
  const lunchEndMin = workSchedule.lunchEnabled ? timeToMinutesShared(workSchedule.lunchEnd) : -1;
  const lunchMinutes =
    lunchStartMin >= 0 && lunchEndMin > lunchStartMin ? lunchEndMin - lunchStartMin : 0;
  const capacityMinutes = Math.max(60, workEndMin - workStartMin - lunchMinutes);

  let existingScheduledMinutes = 0;
  for (const item of dayTimedItems) {
    const r = resolveItemMinutes(item);
    if (r) existingScheduledMinutes += r.end - r.start;
  }
  const totalScheduledMinutes = existingScheduledMinutes + proposedDuration;
  const utilizationPct = Math.round((totalScheduledMinutes / capacityMinutes) * 100);
  const lunchConflict =
    startMin >= 0 &&
    endMin > startMin &&
    lunchStartMin >= 0 &&
    lunchEndMin > lunchStartMin &&
    intervalsOverlap(startMin, endMin, lunchStartMin, lunchEndMin);
  const overloaded = utilizationPct > 85;
  const isNonWorkday = !isChinaWorkday(targetDate, holidayOverrides);

  let workloadWarning: ImpactAssessment['workloadWarning'] = null;
  if (overloaded || lunchConflict || isNonWorkday) {
    const parts: string[] = [];
    if (lunchConflict) {
      parts.push(`与午休时段（${workSchedule.lunchStart}-${workSchedule.lunchEnd}）冲突`);
    }
    if (overloaded) {
      parts.push(`当日排期负荷达 ${utilizationPct}%（${Math.round(totalScheduledMinutes / 60 * 10) / 10}h / ${Math.round(capacityMinutes / 60 * 10) / 10}h）`);
    }
    if (isNonWorkday) {
      parts.push(`${targetDate} 为非工作日`);
    }
    workloadWarning = {
      overloaded,
      lunchConflict,
      scheduledMinutes: totalScheduledMinutes,
      capacityMinutes,
      utilizationPct,
      message: parts.join('；'),
    };
  }

  // 3. Priority / TOP3 pressure on targetDate
  const openTasks = visibleTasks.filter(
    (t) => t.status !== 'done' && t.status !== 'cancelled' && t.id !== masterId
  );
  const top3Count = openTasks.filter((t) => t.pinned_top3_date === targetDate).length;
  const highPriorityCount = openTasks.filter(
    (t) =>
      t.priority === '高' &&
      (t.due_date === targetDate || t.scheduled_date === targetDate || t.pinned_top3_date === targetDate)
  ).length;
  const targetPriority =
    typeof payload.priority === 'string' ? payload.priority : existingTask?.priority ?? '中';
  const willAddTop3 = action === 'task.set_top3' && payload.pinned !== false;
  const willAddHigh = targetPriority === '高';
  const pressured =
    (willAddTop3 && top3Count >= 3) ||
    highPriorityCount >= 3 ||
    (willAddHigh && highPriorityCount >= 2);

  const priorityPressure: ImpactAssessment['priorityPressure'] = pressured
    ? {
        pressured: true,
        top3Count,
        highPriorityCount,
        message: `${targetDate} 已有 ${top3Count} 项 TOP3、${highPriorityCount} 项高优先级任务，继续追加可能挤压重点推进。`,
      }
    : null;

  // 4. Related project / milestone impacts
  const relatedProjectImpacts: ImpactAssessment['relatedProjectImpacts'] = [];
  const effectiveDueDate =
    typeof payload.dueDate === 'string' && isValidYmd(payload.dueDate)
      ? payload.dueDate
      : targetDate;

  if (projectId) {
    const proj = projectMap.get(projectId);
    if (proj && proj.due_date && isValidYmd(proj.due_date) && effectiveDueDate > proj.due_date) {
      relatedProjectImpacts.push({
        projectId: proj.id,
        projectName: proj.name,
        severity: 'high',
        message: `目标日期 ${effectiveDueDate} 晚于所属项目「${proj.name}」截止日 ${proj.due_date}（超出 ${diffDaysYmd(proj.due_date, effectiveDueDate)} 天）。`,
      });
    }
    if (proj?.client) {
      for (const peer of visibleProjects) {
        if (peer.id === proj.id || peer.status === 'archived') continue;
        if (peer.client.trim() !== proj.client.trim() || !peer.due_date || !isValidYmd(peer.due_date)) {
          continue;
        }
        const gap = Math.abs(diffDaysYmd(effectiveDueDate, peer.due_date));
        if (gap <= 2) {
          relatedProjectImpacts.push({
            projectId: peer.id,
            projectName: peer.name,
            severity: 'warning',
            message: `同客户关联项目「${peer.name}」关键节点在 ${peer.due_date}（相距 ${gap} 天），请注意资源协调。`,
          });
        }
      }
    }
  }

  const hasRisks =
    timeConflicts.length > 0 ||
    workloadWarning !== null ||
    priorityPressure !== null ||
    relatedProjectImpacts.length > 0;

  let riskLevel: ImpactAssessment['riskLevel'] = 'none';
  if (timeConflicts.length > 0 || relatedProjectImpacts.some((i) => i.severity === 'high')) {
    riskLevel = 'high';
  } else if (workloadWarning?.overloaded || workloadWarning?.lunchConflict || priorityPressure?.pressured) {
    riskLevel = 'medium';
  } else if (hasRisks) {
    riskLevel = 'low';
  }

  // 5. Conflict-free alternative slots when risks exist
  const suggestedAlternatives: ImpactAlternativeSlot[] = [];
  if (hasRisks) {
    const slotDuration = Math.max(30, Math.min(180, proposedDuration));
    const slotsRes = computeCalendarFreeSlots(db, actor, {
      from: targetDate,
      to: addDaysYmd(targetDate, 5),
      minMinutes: slotDuration,
      forGlobalAi: true,
    });
    for (const slot of slotsRes.freeSlots) {
      if (suggestedAlternatives.length >= 3) break;
      const slotStartMin = timeToMinutesShared(slot.start);
      const allocEndMin = Math.min(timeToMinutesShared(slot.end), slotStartMin + slotDuration);
      const endFormatted = `${pad2(Math.floor(allocEndMin / 60))}:${pad2(allocEndMin % 60)}`;
      suggestedAlternatives.push({
        date: slot.date,
        start: slot.start,
        end: endFormatted,
        durationMinutes: allocEndMin - slotStartMin,
        label: `${slot.date} ${slot.start}-${endFormatted}`,
      });
    }
  }

  const summaryParts: string[] = [];
  if (timeConflicts.length > 0) {
    summaryParts.push(`存在 ${timeConflicts.length} 处时间冲突（${timeConflicts.map((c) => `${c.title} ${c.start}-${c.end}`).join('、')}）`);
  }
  if (workloadWarning) summaryParts.push(workloadWarning.message);
  if (priorityPressure) summaryParts.push(priorityPressure.message);
  for (const imp of relatedProjectImpacts) summaryParts.push(imp.message);
  const summaryZh =
    summaryParts.length > 0
      ? summaryParts.join('；')
      : `${targetDate} 无时间冲突与超载风险，可直接推进。`;

  return {
    action,
    targetDate,
    hasRisks,
    riskLevel,
    timeConflicts,
    workloadWarning,
    priorityPressure,
    relatedProjectImpacts,
    suggestedAlternatives,
    summaryZh,
  };
}

/**
 * Formats a ProjectBrief into clean plain text suitable for WeChat/Feishu — ZERO internal IDs.
 */
export function formatProjectBriefText(brief: Omit<ProjectBrief, 'plainText' | 'markdown'>): string {
  const lines: string[] = [];
  const dueInfo = brief.dueDate
    ? brief.daysUntilDue !== null
      ? brief.daysUntilDue < 0
        ? `节点 ${brief.dueDate}（已逾期 ${Math.abs(brief.daysUntilDue)} 天）`
        : brief.daysUntilDue === 0
          ? `节点 ${brief.dueDate}（今天到期）`
          : `节点 ${brief.dueDate}（距今 ${brief.daysUntilDue} 天）`
      : `节点 ${brief.dueDate}`
    : '节点未定';
  lines.push(`【项目同步】${brief.projectName}`);
  lines.push(
    `概况：${brief.stage || '进行中'}${brief.client ? `｜客户：${brief.client}` : ''}｜风险：${brief.risk || '低'}｜${dueInfo}`
  );
  if (brief.progressSummary) {
    lines.push(`当前进展：${brief.progressSummary}`);
  }

  lines.push('');
  lines.push(`近 ${brief.windowDays} 天推进：`);
  if (brief.recentCompleted.length === 0) {
    lines.push('- 暂无已完成记录');
  } else {
    for (const item of brief.recentCompleted) {
      lines.push(`- ${item.title}${item.completedAt ? `（${item.completedAt.slice(0, 10)}）` : ''}`);
    }
  }

  lines.push('');
  lines.push('当前卡点与等待：');
  if (brief.blockersAndWaiting.length === 0) {
    lines.push('- 暂无逾期或外部阻塞项');
  } else {
    for (const b of brief.blockersAndWaiting) {
      if (b.kind === 'waiting') {
        lines.push(
          `- [等待] ${b.title}${b.contact ? `（对接：${b.contact}）` : ''}${b.waitDays > 0 ? `，已等 ${b.waitDays} 天` : ''}${b.followUpCount > 0 ? `，已催 ${b.followUpCount} 次` : ''}`
        );
      } else {
        lines.push(`- [逾期] ${b.title}（已超期 ${b.waitDays} 天）`);
      }
    }
  }

  lines.push('');
  lines.push(`未来 ${brief.windowDays} 天计划：`);
  if (brief.nextActions.length === 0) {
    if (brief.nextStep) {
      lines.push(`- ${brief.nextStep}`);
    } else {
      lines.push('- 暂无已排期待办');
    }
  } else {
    for (const a of brief.nextActions) {
      const prefix = a.kind === 'event' ? '[日程]' : '[待办]';
      const when = a.date ? `${a.date}${a.time ? ` ${a.time}` : ''}` : '待排期';
      lines.push(`- ${prefix} ${a.title}（${when}）`);
    }
  }

  return lines.join('\n');
}

/**
 * Formats a ProjectBrief into clean Markdown — ZERO internal IDs.
 */
export function formatProjectBriefMarkdown(
  brief: Omit<ProjectBrief, 'plainText' | 'markdown'>
): string {
  const lines: string[] = [];
  lines.push(`## ${brief.projectName} · 项目进展同步卡`);
  lines.push('');
  lines.push(
    `- **当前阶段**：${brief.stage || '进行中'}${brief.client ? `　|　**客户**：${brief.client}` : ''}　|　**风险**：${brief.risk || '低'}`
  );
  if (brief.dueDate) {
    const countdown =
      brief.daysUntilDue === null
        ? ''
        : brief.daysUntilDue < 0
          ? `（已逾期 ${Math.abs(brief.daysUntilDue)} 天）`
          : brief.daysUntilDue === 0
            ? '（今天）'
            : `（剩余 ${brief.daysUntilDue} 天）`;
    lines.push(`- **下个节点**：${brief.dueDate}${countdown}`);
  }
  if (brief.progressSummary) {
    lines.push(`- **阶段小结**：${brief.progressSummary}`);
  }

  lines.push('');
  lines.push(`### 近 ${brief.windowDays} 天推进`);
  if (brief.recentCompleted.length === 0) {
    lines.push('- 暂无已完成记录');
  } else {
    for (const item of brief.recentCompleted) {
      lines.push(`- ${item.title}${item.completedAt ? ` _(${item.completedAt.slice(0, 10)})_` : ''}`);
    }
  }

  lines.push('');
  lines.push('### 当前卡点与等待');
  if (brief.blockersAndWaiting.length === 0) {
    lines.push('- 暂无逾期或外部阻塞项');
  } else {
    for (const b of brief.blockersAndWaiting) {
      if (b.kind === 'waiting') {
        lines.push(
          `- **等待**：${b.title}${b.contact ? `（对接人：${b.contact}）` : ''}${b.waitDays > 0 ? `，已等待 ${b.waitDays} 天` : ''}${b.followUpCount > 0 ? `，已跟进 ${b.followUpCount} 次` : ''}`
        );
      } else {
        lines.push(`- **逾期**：${b.title}（超期 ${b.waitDays} 天）`);
      }
    }
  }

  lines.push('');
  lines.push(`### 下一步计划（未来 ${brief.windowDays} 天）`);
  if (brief.nextActions.length === 0) {
    lines.push(brief.nextStep ? `- ${brief.nextStep}` : '- 暂无已排期待办');
  } else {
    for (const a of brief.nextActions) {
      const tag = a.kind === 'event' ? '日程' : '待办';
      const when = a.date ? `${a.date}${a.time ? ` ${a.time}` : ''}` : '待排期';
      lines.push(`- **[${tag}]** ${a.title}（${when}）`);
    }
  }

  return lines.join('\n');
}

/**
 * Deterministic 30-second Project Brief aggregator (M1 + M6 shared).
 * Strictly excludes isolated projects and NEVER emits internal IDs in output text/markdown.
 */
export function buildProjectBrief(
  db: DatabaseSync,
  actor: Actor,
  projectId: string,
  options: { days?: number; todayYmd?: string } = {}
): ProjectBrief | null {
  const today = options.todayYmd && isValidYmd(options.todayYmd) ? options.todayYmd : defaultTodayYmd();
  const days = Math.max(1, Math.min(30, Math.floor(options.days ?? 7)));
  const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: true });
  const project = visibleProjects.find((p) => p.id === projectId && p.ai_scope_policy !== 'isolated');
  if (!project) return null;

  const projectTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => t.project_id === project.id
  );

  const windowStart = addDaysYmd(today, -days);
  const windowEnd = addDaysYmd(today, days);

  const recentCompleted = projectTasks
    .filter((t) => {
      if (t.status !== 'done') return false;
      const doneDay = (t.completed_at || t.updated_at || '').slice(0, 10);
      return doneDay >= windowStart && doneDay <= today;
    })
    .sort((a, b) => (b.completed_at || b.updated_at).localeCompare(a.completed_at || a.updated_at))
    .slice(0, 5)
    .map((t) => ({
      title: t.title,
      completedAt: t.completed_at || t.updated_at,
    }));

  const openTasks = projectTasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const blockersAndWaiting: ProjectBrief['blockersAndWaiting'] = [];

  for (const t of openTasks) {
    if (t.status === 'waiting') {
      const refDate = (t.last_followed_up_at || t.updated_at || t.created_at).slice(0, 10);
      const waitDays = isValidYmd(refDate) ? Math.max(0, diffDaysYmd(refDate, today)) : 0;
      blockersAndWaiting.push({
        title: t.title,
        kind: 'waiting',
        contact: (t.wait_contact || t.waiting_for || '').trim(),
        waitDays,
        followUpDate: t.follow_up_date || '',
        followUpCount: Number(t.follow_up_count ?? 0),
      });
    } else if (t.due_date && isValidYmd(t.due_date) && t.due_date < today) {
      blockersAndWaiting.push({
        title: t.title,
        kind: 'overdue',
        contact: '',
        waitDays: Math.max(1, diffDaysYmd(t.due_date, today)),
        followUpDate: '',
        followUpCount: 0,
      });
    }
  }

  const nextTaskActions = sortTasksByCriticalDate(
    openTasks.filter((t) => {
      if (t.status === 'waiting') return false;
      const d = t.scheduled_date || t.due_date;
      if (!d) return true;
      return d >= today && d <= windowEnd;
    }),
    today
  )
    .slice(0, 6)
    .map((t) => ({
      title: t.title,
      kind: 'task' as const,
      date: t.scheduled_date || t.due_date || '',
      time: t.scheduled_start ? `${t.scheduled_start}${t.scheduled_end ? `-${t.scheduled_end}` : ''}` : '',
      priority: t.priority,
    }));

  const calRange = queryCalendarRange(db, actor, today, windowEnd, { forGlobalAi: true });
  const nextEventActions = calRange.events
    .filter((ev) => ev.projectId === project.id)
    .slice(0, 5)
    .map((ev) => ({
      title: ev.title,
      kind: 'event' as const,
      date: ev.startDate,
      time: ev.allDay ? '全天' : ev.startTime ? `${ev.startTime}${ev.endTime ? `-${ev.endTime}` : ''}` : '',
      priority: '中',
    }));

  const nextActions = [...nextEventActions, ...nextTaskActions].slice(0, 8);
  const daysUntilDue =
    project.due_date && isValidYmd(project.due_date) ? diffDaysYmd(today, project.due_date) : null;

  const base = {
    projectName: project.name,
    client: project.client,
    stage: project.stage,
    status: project.status,
    risk: project.risk,
    dueDate: project.due_date,
    daysUntilDue,
    progressSummary: project.progress_summary,
    nextStep: project.next_step,
    windowDays: days,
    recentCompleted,
    blockersAndWaiting: blockersAndWaiting.slice(0, 8),
    nextActions,
  };

  return {
    ...base,
    plainText: formatProjectBriefText(base),
    markdown: formatProjectBriefMarkdown(base),
  };
}

/**
 * High-signal triage snapshot for external Agent patrols.
 */
export function buildTriageSnapshot(
  db: DatabaseSync,
  actor: Actor,
  options: { limit?: number; todayYmd?: string } = {}
) {
  const today = options.todayYmd && isValidYmd(options.todayYmd) ? options.todayYmd : defaultTodayYmd();
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
  const isolatedIds = getIsolatedProjectIds(db, actor);
  const projects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => p.status !== 'archived' && !isolatedIds.has(p.id)
  );
  const tasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );
  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');

  const pendingCaptures = listUserCaptures(db, actor.userId, { status: 'pending', limit });
  const pendingInbox = (
    db
      .prepare(
        `SELECT id, payload_json, project_id, action_name, summary_zh, source_json, created_at
         FROM inbox_suggestions
         WHERE user_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(actor.userId, limit) as Array<{
      id: string;
      project_id: string | null;
      payload_json:string;
      action_name: string;
      summary_zh: string;
      source_json: string;
      created_at: string;
    }>
  ).filter(r=>safePending(db,actor.userId,r,{suggestionYmd:r.created_at.slice(0,10)}));

  const overdueTasks = sortTasksByCriticalDate(
    openTasks.filter((t) => t.due_date && t.due_date < today),
    today
  ).slice(0, limit);

  const dueFollowUps = openTasks
    .filter((t) => t.status === 'waiting' && (!t.follow_up_date || t.follow_up_date <= today))
    .slice(0, limit);

  const unscheduledHigh = openTasks
    .filter((t) => t.priority === '高' && !t.scheduled_date && t.status !== 'waiting')
    .slice(0, limit);

  const staleProjects = projects
    .filter((p) => {
      const updated = (p.updated_at || '').slice(0, 10);
      return updated && isValidYmd(updated) && diffDaysYmd(updated, today) > 7;
    })
    .slice(0, limit);

  return {
    today,
    counts: {
      pendingCaptures: pendingCaptures.length,
      pendingInbox: pendingInbox.length,
      overdueTasks: overdueTasks.length,
      dueFollowUps: dueFollowUps.length,
      unscheduledHigh: unscheduledHigh.length,
      staleProjects: staleProjects.length,
    },
    pendingCaptures: pendingCaptures.map((c) => ({
      id: c.id,
      content: c.content,
      source: c.source,
      createdAt: c.created_at,
    })),
    pendingInbox: pendingInbox.map((i) => ({
      id: i.id,
      projectId: i.project_id,
      actionName: i.action_name,
      summaryZh: i.summary_zh,
      createdAt: i.created_at,
    })),
    overdueTasks: overdueTasks.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      priority: t.priority,
      dueDate: t.due_date,
      overdueDays: diffDaysYmd(t.due_date, today),
    })),
    dueFollowUps: dueFollowUps.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      waitContact: t.wait_contact || t.waiting_for,
      waitContactRole: t.wait_contact_role,
      followUpDate: t.follow_up_date,
      followUpCount: t.follow_up_count,
    })),
    unscheduledHigh: unscheduledHigh.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      dueDate: t.due_date,
    })),
    staleProjects: staleProjects.map((p) => ({
      id: p.id,
      name: p.name,
      stage: p.stage,
      idleDays: diffDaysYmd((p.updated_at || '').slice(0, 10), today),
    })),
  };
}

/**
 * Morning or evening digest snapshot (strictly excluding isolated projects).
 */
export function buildDigestSnapshot(
  db: DatabaseSync,
  actor: Actor,
  options: { mode?: 'morning' | 'evening'; date?: string } = {}
) {
  const mode = options.mode === 'evening' ? 'evening' : 'morning';
  const date = options.date && isValidYmd(options.date) ? options.date : defaultTodayYmd();
  const isolatedIds = getIsolatedProjectIds(db, actor);
  const projects = listVisibleProjects(db, actor, { forGlobalAi: true }).filter(
    (p) => !isolatedIds.has(p.id)
  );
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  const tasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );
  const openTasks = sortTasksByCriticalDate(
    tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled'),
    date
  );
  const completedToday = tasks.filter(
    (t) => t.status === 'done' && (t.completed_at || t.updated_at || '').slice(0, 10) === date
  );
  const focusTop3 = openTasks.filter((t) => t.pinned_top3_date === date);
  const dueOrOverdue = openTasks.filter((t) => {
    const cd = computeCriticalDate(t);
    return cd !== '' && cd <= date;
  });
  const waitingDue = openTasks.filter(
    (t) => t.status === 'waiting' && (!t.follow_up_date || t.follow_up_date <= date)
  );
  const pendingCaptures = listUserCaptures(db, actor.userId, { status: 'pending', limit: 20 });
  const range = queryCalendarRange(db, actor, date, date, { forGlobalAi: true });
  const tomorrow = addDaysYmd(date, 1);
  const tomorrowRange =
    mode === 'evening'
      ? queryCalendarRange(db, actor, tomorrow, tomorrow, { forGlobalAi: true })
      : null;

  return {
    mode,
    date,
    summary: {
      focusCount: focusTop3.length,
      dueOrOverdueCount: dueOrOverdue.length,
      completedTodayCount: completedToday.length,
      waitingDueCount: waitingDue.length,
      eventsCount: range.events.length,
      pendingCapturesCount: pendingCaptures.length,
    },
    focusTop3: focusTop3.map((t) => ({
      id: t.id,
      title: t.title,
      projectName: t.project_id ? projectMap.get(t.project_id) ?? '' : '',
      priority: t.priority,
      dueDate: t.due_date,
    })),
    dueOrOverdue: dueOrOverdue.slice(0, 12).map((t) => ({
      id: t.id,
      title: t.title,
      projectName: t.project_id ? projectMap.get(t.project_id) ?? '' : '',
      dueDate: t.due_date,
      priority: t.priority,
      overdueDays: t.due_date && t.due_date < date ? diffDaysYmd(t.due_date, date) : 0,
    })),
    completedToday: completedToday.map((t) => ({
      id: t.id,
      title: t.title,
      projectName: t.project_id ? projectMap.get(t.project_id) ?? '' : '',
    })),
    waitingDue: waitingDue.map((t) => ({
      id: t.id,
      title: t.title,
      contact: t.wait_contact || t.waiting_for,
      followUpDate: t.follow_up_date,
      followUpCount: t.follow_up_count,
    })),
    events: range.events.map((e) => ({
      id: e.masterId,
      title: e.title,
      startTime: e.startTime,
      endTime: e.endTime,
      allDay: e.allDay,
    })),
    ...(tomorrowRange
      ? {
          tomorrowPreview: {
            date: tomorrow,
            eventsCount: tomorrowRange.events.length,
            events: tomorrowRange.events.map((e) => ({
              id: e.masterId,
              title: e.title,
              startTime: e.startTime,
              endTime: e.endTime,
              allDay: e.allDay,
            })),
          },
        }
      : {}),
  };
}
