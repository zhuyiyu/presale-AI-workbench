import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  can,
  expandRRuleInRange,
  parseNaturalLanguageSchedule,
  type Actor,
} from '@workbench/shared';
import type { AuthEnv } from '../auth/middleware.js';
import {
  DomainError,
  listUserProjectRoles,
  listVisibleEventsInRange,
  listVisibleProjects,
  listVisibleTasks,
  type DbEventRow,
  type DbTaskRow,
} from '../db/repositories.js';
import { buildGlobalAiContext, buildNaturalChineseSystemPrompt } from '../ai/context-builder.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
import { createRelayAuthorizer, resolveEffectiveModelFromChannel } from './workspace-shared.js';

export interface UnifiedCalendarItem {
  id: string;
  kind: 'event' | 'task_block';
  masterId: string;
  projectId: string | null;
  title: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  category: string;
  location: string;
  meetingUrl: string;
  rrule: string;
  note: string;
  source: string;
  readOnly: boolean;
  canEdit: boolean;
  isRecurringInstance: boolean;
  status?: string;
  priority?: string;
  version: number;
}

export interface ConflictItem {
  id: string;
  kind: 'event' | 'task_block';
  title: string;
  startDate: string;
  startTime: string;
  endTime: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function daysBetweenYmd(startYmd: string, endYmd: string): number {
  const s = Date.parse(`${startYmd}T00:00:00Z`);
  const e = Date.parse(`${endYmd}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 0;
  return Math.round((e - s) / 86400_000);
}

function addDaysYmd(ymd: string, delta: number): string {
  const base = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(base)) return ymd;
  return new Date(base + delta * 86400_000).toISOString().slice(0, 10);
}

function timeToMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function mapEventRowToItem(
  e: DbEventRow,
  canEdit: boolean,
  overrideDate?: { startDate: string; endDate: string; isRecurringInstance: boolean }
): UnifiedCalendarItem {
  const startDate = overrideDate ? overrideDate.startDate : e.start_date;
  const endDate = overrideDate ? overrideDate.endDate : e.end_date;
  const isRecurringInstance = overrideDate ? overrideDate.isRecurringInstance : false;
  return {
    id: isRecurringInstance ? `${e.id}@${startDate}` : e.id,
    kind: 'event',
    masterId: e.id,
    projectId: e.project_id,
    title: e.title,
    startDate,
    endDate,
    startTime: e.start_time,
    endTime: e.end_time,
    allDay: Boolean(e.all_day),
    category: e.category,
    location: e.location,
    meetingUrl: e.meeting_url,
    rrule: e.rrule,
    note: e.note,
    source: e.source,
    readOnly: Boolean(e.read_only),
    canEdit,
    isRecurringInstance,
    version: e.version,
  };
}

function mapScheduledTaskToItem(t: DbTaskRow, canEdit: boolean): UnifiedCalendarItem {
  const hasTime = Boolean(t.scheduled_start);
  return {
    id: `task_block:${t.id}`,
    kind: 'task_block',
    masterId: t.id,
    projectId: t.project_id,
    title: t.title,
    startDate: t.scheduled_date,
    endDate: t.scheduled_date,
    startTime: t.scheduled_start,
    endTime: t.scheduled_end,
    allDay: !hasTime,
    category: 'task',
    location: '',
    meetingUrl: '',
    rrule: '',
    note: t.note,
    source: 'task',
    readOnly: false,
    canEdit,
    isRecurringInstance: false,
    status: t.status,
    priority: t.priority,
    version: t.version,
  };
}

/**
 * Unified calendar range query (Q1 + Task 1.2):
 * Combines normal/multi-day events + server-expanded RRULE occurrences + scheduled task time blocks.
 * Strictly enforces row-level ownership/shared ACL, and when forGlobalAi=true excludes isolated projects.
 */
export function queryCalendarRange(
  db: DatabaseSync,
  actor: Actor,
  fromDate: string,
  toDate: string,
  options: { forGlobalAi?: boolean } = {}
): {
  events: UnifiedCalendarItem[];
  taskBlocks: UnifiedCalendarItem[];
  items: UnifiedCalendarItem[];
} {
  const visibleProjects = listVisibleProjects(db, actor, { forGlobalAi: false });
  const projectById = new Map(visibleProjects.map((p) => [p.id, p]));
  const roleMap = listUserProjectRoles(db, actor.userId);

  const resolveEventCanEdit = (e: DbEventRow): boolean => {
    if (e.read_only) return false;
    const proj = e.project_id ? projectById.get(e.project_id) : undefined;
    const memberRole = e.project_id ? (roleMap.get(e.project_id) ?? null) : null;
    return can(actor, 'event.update', {
      ownerId: e.owner_id,
      projectOwnerId: proj?.owner_id,
      projectVisibility: proj?.visibility,
      projectMemberRole: memberRole,
    });
  };

  const resolveTaskCanEdit = (t: DbTaskRow): boolean => {
    const proj = t.project_id ? projectById.get(t.project_id) : undefined;
    const memberRole = t.project_id ? (roleMap.get(t.project_id) ?? null) : null;
    return can(actor, 'task.update', {
      ownerId: t.owner_id,
      projectOwnerId: proj?.owner_id,
      projectVisibility: proj?.visibility,
      projectMemberRole: memberRole,
    });
  };

  const rawEvents = listVisibleEventsInRange(db, actor, fromDate, toDate, options);
  const expandedEvents: UnifiedCalendarItem[] = [];

  for (const e of rawEvents) {
    const eventCanEdit = resolveEventCanEdit(e);
    if (e.rrule && e.rrule.trim()) {
      const spanDays = daysBetweenYmd(e.start_date, e.end_date);
      const occDates = expandRRuleInRange(e.rrule, e.start_date, fromDate, toDate);
      for (const occStart of occDates) {
        expandedEvents.push(
          mapEventRowToItem(e, eventCanEdit, {
            startDate: occStart,
            endDate: addDaysYmd(occStart, spanDays),
            isRecurringInstance: true,
          })
        );
      }
    } else if (e.start_date <= toDate && e.end_date >= fromDate) {
      expandedEvents.push(mapEventRowToItem(e, eventCanEdit));
    }
  }

  const visibleTasks = listVisibleTasks(db, actor, options);
  const taskBlocks = visibleTasks
    .filter(
      (t) =>
        t.scheduled_date &&
        t.scheduled_date >= fromDate &&
        t.scheduled_date <= toDate &&
        t.status !== 'cancelled'
    )
    .map((t) => mapScheduledTaskToItem(t, resolveTaskCanEdit(t)));

  const items = [...expandedEvents, ...taskBlocks].sort((a, b) => {
    if (a.startDate !== b.startDate) return a.startDate.localeCompare(b.startDate);
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
    if (a.startTime !== b.startTime) return a.startTime.localeCompare(b.startTime);
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });

  return { events: expandedEvents, taskBlocks, items };
}

export function detectScheduleConflicts(
  items: readonly UnifiedCalendarItem[],
  draft: { startDate: string; endDate: string; startTime: string; endTime: string; allDay: boolean }
): ConflictItem[] {
  if (draft.allDay || !draft.startTime) return [];
  const dStart = timeToMinutes(draft.startTime);
  const dEnd = draft.endTime ? timeToMinutes(draft.endTime) : dStart !== null ? dStart + 60 : null;
  if (dStart === null || dEnd === null) return [];

  const conflicts: ConflictItem[] = [];
  for (const item of items) {
    if (item.allDay || !item.startTime) continue;
    if (item.endDate < draft.startDate || item.startDate > draft.endDate) continue;
    const iStart = timeToMinutes(item.startTime);
    const iEnd = item.endTime ? timeToMinutes(item.endTime) : iStart !== null ? iStart + 60 : null;
    if (iStart === null || iEnd === null) continue;
    if (dStart < iEnd && dEnd > iStart) {
      conflicts.push({
        id: item.id,
        kind: item.kind,
        title: item.title,
        startDate: item.startDate,
        startTime: item.startTime,
        endTime: item.endTime,
      });
    }
  }
  return conflicts;
}

const ParseNlBodySchema = z.object({
  text: z.string().min(1).max(4000),
  mode: z.enum(['local', 'ai']).default('local'),
  referenceDate: z.string().optional(),
  model: z.string().optional(),
});

function extractMeetingUrl(text: string): string {
  const m = text.match(/https?:\/\/[^\s<>()"']+/i);
  return m ? m[0] : '';
}

function matchProjectByName(
  db: DatabaseSync,
  actor: Actor,
  text: string
): { projectId: string | null; projectName: string } {
  const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
  const lower = text.toLowerCase();
  for (const p of projects) {
    if (p.name && p.name.length >= 2 && lower.includes(p.name.toLowerCase())) {
      return { projectId: p.id, projectName: p.name };
    }
    if (p.client && p.client.length >= 2 && lower.includes(p.client.toLowerCase())) {
      return { projectId: p.id, projectName: p.name };
    }
  }
  return { projectId: null, projectName: '' };
}

export function createCalendarRoutes(options: {
  db: DatabaseSync;
  relayBridge?: RelayBridge;
}): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, relayBridge } = options;

  app.get('/range', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'calendar.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Calendar module access denied' }, 403);
    }

    const today = new Date().toISOString().slice(0, 10);
    const from = c.req.query('from') ?? today;
    const to = c.req.query('to') ?? addDaysYmd(from, 30);
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      return c.json(
        { ok: false, code: 'validation_error', error: 'from and to must be YYYY-MM-DD' },
        400
      );
    }

    const range = queryCalendarRange(db, actor, from, to, { forGlobalAi: false });
    return c.json({
      ok: true,
      from,
      to,
      ...range,
    });
  });

  app.post('/parse-nl', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'calendar.read')) {
      return c.json({ ok: false, code: 'forbidden', error: 'Calendar access denied' }, 403);
    }

    const raw = await c.req.json().catch(() => null);
    const authorize = createRelayAuthorizer({
      db,
      actor,
      sessionId: c.get('sessionId'),
      scopeId: 'calendar:parse-nl',
      requiredPermission: 'calendar.read',
    });
    const parsedBody = ParseNlBodySchema.safeParse(raw);
    if (!parsedBody.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsedBody.error.message }, 400);
    }

    const { text, mode, referenceDate, model } = parsedBody.data;
    const refDate = referenceDate ? new Date(referenceDate) : new Date();
    const safeRef = Number.isNaN(refDate.getTime()) ? new Date() : refDate;

    // Fast local chrono-node + rrule parse (<5ms)
    const draft = parseNaturalLanguageSchedule(text, safeRef);
    const meetingUrl = extractMeetingUrl(text);
    const matchedProj = matchProjectByName(db, actor, text);
    const range = queryCalendarRange(db, actor, draft.startDate, draft.endDate, {
      forGlobalAi: false,
    });
    const conflicts = detectScheduleConflicts(range.items, draft);

    const localDraft = {
      ...draft,
      projectId: matchedProj.projectId,
      projectName: matchedProj.projectName,
      meetingUrl,
      location: '',
      category: /会议|对齐|评审|回访|晨会|例会|站会/.test(draft.title) ? 'meeting' : 'work',
    };

    if (mode === 'local') {
      return c.json({
        ok: true,
        mode: 'local',
        draft: localDraft,
        items: [localDraft],
        conflicts,
      });
    }

    // AI semantic enrichment via unique relay channel
    const preAuth = authorize({ skipModelCheck: true, stage: 'dispatch' });
    if (!preAuth.ok) {
      const err = preAuth.error;
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission is disabled' }, 403);
    }
    const liveActor = preAuth.actor ?? actor;
    if (!relayBridge) {
      return c.json(
        {
          ok: false,
          code: 'channel_offline',
          error: 'AI 通道当前离线，可直接使用本地快速解析结果',
          draft: localDraft,
          conflicts,
        },
        503
      );
    }
    const { source: routeSource, model: finalModel } = resolveEffectiveModelFromChannel(
      relayBridge,
      liveActor,
      model
    );
    if (routeSource === 'none' && !relayBridge.isOnline(liveActor)) {
      return c.json(
        {
          ok: false,
          code: 'channel_offline',
          error: 'AI 通道当前离线，可直接使用本地快速解析结果',
          draft: localDraft,
          conflicts,
        },
        503
      );
    }

    const today = safeRef.toISOString().slice(0, 10);
    const aiCtx = buildGlobalAiContext(db, liveActor, today);
    const trackedProjectIds = new Set(aiCtx.activeProjects.map((p) => p.id));
    const authorizeWithProjects = createRelayAuthorizer({
      db,
      actor,
      sessionId: c.get('sessionId'),
      scopeId: 'calendar:parse-nl',
      projectIds: trackedProjectIds,
      requiredPermission: 'calendar.read',
    });
    const modelAuth = authorizeWithProjects({ model: finalModel, stage: 'dispatch' });
    if (!modelAuth.ok) {
      const err = modelAuth.error;
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission is disabled' }, 403);
    }
    const sysPrompt = [
      buildNaturalChineseSystemPrompt(aiCtx),
      '任务：将用户输入的会议通知或日程描述解析为 JSON 对象：{"items":[{"title":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","startTime":"HH:MM","endTime":"HH:MM","allDay":false,"projectId":null,"location":"","meetingUrl":"","rrule":"","category":"meeting|work|deadline|personal|other","note":""}]}。',
      `可选项目列表（仅非隐私隔离项目）：${JSON.stringify(aiCtx.activeProjects.map((p) => ({ id: p.id, name: p.name, client: p.client })))}`,
      '只返回合法 JSON，不要包裹解释文字。',
    ].join('\n');

    try {
      const replyText = await relayBridge.ask({
        actor: liveActor,
        scopeId: 'calendar:parse-nl',
        ...(finalModel ? { model: finalModel } : {}),
        requestedCapability: 'restricted',
        authorize: authorizeWithProjects,
        messages: [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: text },
        ],
      });
      const postAuth = authorizeWithProjects({ model: finalModel, stage: 'accept' });
      if (!postAuth.ok) {
        throw postAuth.error ?? new DomainError(403, 'forbidden', '账号权限已变更，解析结果已丢弃');
      }

      const jsonMatch = replyText.match(/\{[\s\S]*\}/);
      const parsedAi = jsonMatch ? (JSON.parse(jsonMatch[0]) as { items?: unknown[] }) : null;
      const rawItems = Array.isArray(parsedAi?.items) && parsedAi.items.length > 0
        ? parsedAi.items
        : [localDraft];

      const enrichedItems = rawItems.map((it) => {
        const obj = (it && typeof it === 'object' ? it : {}) as Record<string, unknown>;
        const startDate =
          typeof obj.startDate === 'string' && DATE_RE.test(obj.startDate)
            ? obj.startDate
            : localDraft.startDate;
        const endDate =
          typeof obj.endDate === 'string' && DATE_RE.test(obj.endDate) ? obj.endDate : startDate;
        const startTime = typeof obj.startTime === 'string' ? obj.startTime : localDraft.startTime;
        const endTime = typeof obj.endTime === 'string' ? obj.endTime : localDraft.endTime;
        const allDay = typeof obj.allDay === 'boolean' ? obj.allDay : !startTime;
        const itemRange = queryCalendarRange(db, actor, startDate, endDate, { forGlobalAi: false });
        const itemConflicts = detectScheduleConflicts(itemRange.items, {
          startDate,
          endDate,
          startTime,
          endTime,
          allDay,
        });
        return {
          title: typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : localDraft.title,
          startDate,
          endDate,
          startTime: allDay ? '' : startTime,
          endTime: allDay ? '' : endTime,
          allDay,
          projectId: typeof obj.projectId === 'string' ? obj.projectId : localDraft.projectId,
          location: typeof obj.location === 'string' ? obj.location : '',
          meetingUrl: typeof obj.meetingUrl === 'string' ? obj.meetingUrl : meetingUrl,
          rrule: typeof obj.rrule === 'string' ? obj.rrule : localDraft.rrule,
          category: typeof obj.category === 'string' ? obj.category : localDraft.category,
          note: typeof obj.note === 'string' ? obj.note : '',
          conflicts: itemConflicts,
        };
      });

      return c.json({
        ok: true,
        mode: 'ai',
        draft: enrichedItems[0] ?? localDraft,
        items: enrichedItems,
        conflicts: enrichedItems[0]?.conflicts ?? conflicts,
      });
    } catch (err) {
      if (err instanceof DomainError && (err.status === 403 || err.code === 'model_not_allowed')) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 403);
      }
      return c.json(
        {
          ok: false,
          code: 'ai_parse_failed',
          error: err instanceof Error ? err.message : 'AI semantic parse failed',
          draft: localDraft,
          conflicts,
        },
        502
      );
    }
  });

  return app;
}
