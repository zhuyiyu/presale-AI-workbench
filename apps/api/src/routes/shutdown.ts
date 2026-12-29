import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { can, computeCriticalDate, isChinaWorkday, sortTasksByCriticalDate, type Actor } from '@workbench/shared';
import { assessChangeImpact } from '../ai/intelligence.js';
import type { RelayBridge } from '../ai/relay-bridge.js';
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
import {
  prepareRelayBypass,
  relayIsOnline,
  requestedCapabilityFor,
} from './workspace-shared.js';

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

const DEFAULT_WORK_TIMEZONE = 'Asia/Shanghai';
const YMD_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const AI_PLAN_MAX_TASKS = 20;

function resolveWorkTimeZone(raw?: string): string {
  const candidate = (raw ?? '').trim() || DEFAULT_WORK_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_WORK_TIMEZONE;
  }
}

export function toBusinessYmd(raw: string, timeZone: string = DEFAULT_WORK_TIMEZONE): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (YMD_RE.test(s)) return s;
  if (YMD_PREFIX_RE.test(s) && !TZ_SUFFIX_RE.test(s)) return s.slice(0, 10);
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) return YMD_PREFIX_RE.test(s) ? s.slice(0, 10) : '';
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
    // fall through
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function readFocusPinnedIds(raw: string, ymd: string): Set<string> {
  const ids = new Set<string>();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return ids; }
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return ids; } }
  const collect = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const obj = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
      const id = typeof item === 'string' ? item.trim()
        : obj && typeof obj.taskId === 'string' ? obj.taskId.trim()
          : obj && typeof obj.task_id === 'string' ? obj.task_id.trim()
            : obj && typeof obj.id === 'string' ? obj.id.trim() : '';
      if (id) ids.add(id);
    }
  };
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (obj.date === ymd) { collect(obj.items); collect(obj.pinned); }
    }
  } else if (parsed && typeof parsed === 'object') {
    const entry = (parsed as Record<string, unknown>)[ymd];
    if (Array.isArray(entry)) collect(entry);
    else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      collect(obj.items); collect(obj.pinned);
    }
  }
  return ids;
}

export interface CreateShutdownRoutesOptions {
  db: DatabaseSync;
  relayBridge?: RelayBridge;
  planTimeoutMs?: number;
}

const DEFAULT_PLAN_TIMEOUT_MS = 7_000;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLAN_ACTIONS = ['defer_tomorrow', 'to_waiting', 'keep_today', 'complete', 'drop'] as const;
type PlanAction = (typeof PLAN_ACTIONS)[number];

const FALLBACK_REASONS: Record<PlanAction, string> = {
  defer_tomorrow: '今天没做完，顺延到明天',
  to_waiting: '需要等对方回复，先转等待',
  keep_today: '还需今天收尾，先留着',
  complete: '今天已收尾，标为完成',
  drop: '暂不推进，放弃今日安排',
};
const ACTION_ALIASES: Record<string, PlanAction> = {
  defer_tomorrow: 'defer_tomorrow', postpone_tomorrow: 'defer_tomorrow', to_waiting: 'to_waiting',
  keep_today: 'keep_today', keep: 'keep_today', complete: 'complete', done: 'complete',
  drop: 'drop', drop_today: 'drop',
};
function normalizePlanAction(raw: unknown): PlanAction | null {
  return typeof raw === 'string' ? ACTION_ALIASES[raw.trim()] ?? null : null;
}
function normalizeReason(raw: unknown, fallback: string): string {
  const cleaned = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim() : '';
  const text = cleaned || fallback;
  const chars = [...text];
  return chars.length > 24 ? `${chars.slice(0, 23).join('')}…` : text;
}
interface TaskPlanInput {
  id: string; projectId: string | null; projectName: string; title: string; status: string;
  priority: string; dueDate: string; waitingFor?: string; followUpDate?: string;
  scheduledDate?: string; pinnedTop3Date?: string;
}
interface TaskRecommendation {
  recommendedAction: PlanAction; recommendedReason: string;
  recommendedWaitingFor?: string; recommendedFollowUpDate?: string;
}
function ruleRecommendation(task: TaskPlanInput, tomorrowDate: string): TaskRecommendation {
  const waitingFor = (task.waitingFor ?? '').trim();
  if (!waitingFor) return { recommendedAction: 'defer_tomorrow', recommendedReason: '今天没做完，顺延到明天' };
  return {
    recommendedAction: 'to_waiting',
    recommendedReason: task.status === 'waiting' ? '已在等待对接人，保持等待' : '已有等待对接人，转等待',
    recommendedWaitingFor: waitingFor.slice(0, 200),
    recommendedFollowUpDate: YMD_RE.test(task.followUpDate ?? '') ? task.followUpDate! : tomorrowDate,
  };
}

interface AiPlan {
  items: Map<string, { action: PlanAction; reason: string; waitingFor?: string; followUpDate?: string }>;
  top3Ids: string[];
}
function parseAiPlan(raw: string): AiPlan | null {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) text = text.slice(start, end + 1);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { return null; }
  let listRaw: unknown;
  let top3Raw: unknown;
  if (Array.isArray(parsed)) listRaw = parsed;
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const plan = obj.plan && typeof obj.plan === 'object' && !Array.isArray(obj.plan) ? (obj.plan as Record<string, unknown>) : null;
    listRaw = obj.tasks ?? obj.recommendations ?? obj.decisions ?? plan?.tasks ?? plan?.recommendations;
    top3Raw = obj.tomorrowTop3Ids ?? obj.top3TaskIds ?? obj.tomorrowTop3 ?? plan?.tomorrowTop3Ids;
  }
  if (!Array.isArray(listRaw)) return null;
  const items: AiPlan['items'] = new Map();
  for (const entry of listRaw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const rawId = row.taskId ?? row.id ?? row.task_id;
    const taskId = typeof rawId === 'string' ? rawId.trim() : '';
    const action = normalizePlanAction(row.action ?? row.recommendedAction);
    if (!taskId || !action) continue;
    const waitRaw = row.waitingFor ?? row.recommendedWaitingFor;
    const followRaw = row.followUpDate ?? row.recommendedFollowUpDate;
    items.set(taskId, {
      action,
      reason: normalizeReason(row.reason ?? row.recommendedReason, FALLBACK_REASONS[action]),
      ...(typeof waitRaw === 'string' && waitRaw.trim() ? { waitingFor: waitRaw.trim().slice(0, 200) } : {}),
      ...(typeof followRaw === 'string' && YMD_RE.test(followRaw.trim()) ? { followUpDate: followRaw.trim() } : {}),
    });
  }
  if (items.size === 0) return null;
  const top3Ids = Array.isArray(top3Raw)
    ? [...new Set(top3Raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))].slice(0, 3)
    : [];
  return { items, top3Ids };
}

async function fetchAiPlan(params: {
  db: DatabaseSync; relayBridge?: RelayBridge; actor: Actor; sessionId?: string;
  today: string; tomorrowDate: string; tasks: TaskPlanInput[]; isolatedIds: Set<string>;
  suggestedTop3: Array<{ taskId: string; title: string; priority: string }>; timeoutMs: number;
}): Promise<AiPlan | null> {
  const { db, relayBridge, actor, today, tomorrowDate, tasks, isolatedIds, timeoutMs } = params;
  if (!relayBridge || !can(actor, 'ai.chat') || !relayIsOnline(relayBridge, actor)) return null;
  const safeTasks = tasks
    .filter((t) => !t.projectId || !isolatedIds.has(t.projectId))
    .slice(0, AI_PLAN_MAX_TASKS);
  if (safeTasks.length === 0) return null;
  const scopeId = `shutdown:${today}`;
  const bypass = prepareRelayBypass({
    db, actor, relayBridge, sessionId: params.sessionId, scopeId,
    projectIds: safeTasks.map((t) => t.projectId).filter((id): id is string => Boolean(id)),
  });
  if (!bypass.ok) return null;
  const { actor: liveActor, model, authorize } = bypass;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      relayBridge.ask({
        actor: liveActor, scopeId, ...(model ? { model } : {}), authorize,
        requestedCapability: requestedCapabilityFor(liveActor), timeoutMs, signal: controller.signal,
        messages: [
          {
            role: 'system',
            content:
              '你是个人工作台的晚间收口助手。根据下面今天未完成的任务，为每条任务预选下班处理动作并给出自然简短的中文理由。只返回一个 JSON 对象，不要代码块或额外解释。格式：{"tasks":[{"taskId":"...","action":"defer_tomorrow|to_waiting|keep_today|complete|drop","reason":"不超过24字的自然中文理由","waitingFor":"仅 to_waiting 填等待对象","followUpDate":"仅 to_waiting 可选 YYYY-MM-DD"}],"tomorrowTop3Ids":["最多3个taskId"]}。动作含义：defer_tomorrow 顺延明天；to_waiting 转为等待他人；keep_today 留在今天继续；complete 标记完成；drop 放弃今日安排。理由像同事随口提醒，不要空话套话。tomorrowTop3Ids 从给定任务或候选明日重点中选择最重要的最多3项。',
          },
          {
            role: 'user',
            content: JSON.stringify({
              today, tomorrowDate,
              tasks: safeTasks.map((t) => ({
                taskId: t.id, title: t.title.slice(0, 80), projectName: t.projectName,
                priority: t.priority, status: t.status, dueDate: t.dueDate,
                waitingFor: t.waitingFor ?? '', followUpDate: t.followUpDate ?? '',
                scheduledToday: t.scheduledDate === today, pinnedTop3Today: t.pinnedTop3Date === today,
              })),
              suggestedTomorrowTop3: params.suggestedTop3.map((x) => ({
                taskId: x.taskId, title: x.title.slice(0, 80), priority: x.priority,
              })),
            }),
          },
        ],
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('ai_plan_timeout')); }, timeoutMs);
      }),
    ]);
    if (!authorize({ model, stage: 'accept' }).ok) return null;
    return parseAiPlan(reply);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createShutdownRoutes(
  input: DatabaseSync | CreateShutdownRoutesOptions
): Hono<AuthEnv> {
  const isOptions =
    typeof input === 'object' && input !== null && 'db' in input && Boolean((input as CreateShutdownRoutesOptions).db);
  const db = isOptions ? (input as CreateShutdownRoutesOptions).db : (input as DatabaseSync);
  const relayBridge = isOptions ? (input as CreateShutdownRoutesOptions).relayBridge : undefined;
  const rawTimeout = isOptions ? (input as CreateShutdownRoutesOptions).planTimeoutMs : undefined;
  const planTimeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(10, rawTimeout)
      : DEFAULT_PLAN_TIMEOUT_MS;
  const app = new Hono<AuthEnv>();

  app.get('/preview', async (c) => {
    const actor = c.get('actor');
    const workTz = resolveWorkTimeZone(c.req.query('tz'));
    const rawDate = (c.req.query('date') ?? '').trim();
    const today = YMD_RE.test(rawDate) ? rawDate : toBusinessYmd(new Date().toISOString(), workTz);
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

    const fixedTomorrow = new Set<string>();
    const pinnedRows = db
      .prepare(
        `SELECT DISTINCT t.id FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
         WHERE (t.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
           AND t.pinned_top3_date = ? AND t.status NOT IN ('done', 'cancelled')`
      )
      .all(actor.userId, actor.userId, tomorrowDate) as Array<{ id: string }>;
    for (const row of pinnedRows) fixedTomorrow.add(row.id);
    const focusRow = db
      .prepare(`SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'focus'`)
      .get(actor.userId) as { value_json: string } | undefined;
    if (focusRow) {
      const focusIds = [...readFocusPinnedIds(focusRow.value_json, tomorrowDate)];
      if (focusIds.length > 0) {
        const marks = focusIds.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT DISTINCT t.id FROM tasks t
             LEFT JOIN projects p ON p.id = t.project_id
             LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?
             WHERE t.id IN (${marks})
               AND (t.owner_id = ? OR (p.visibility = 'shared' AND m.user_id IS NOT NULL))
               AND t.status NOT IN ('done', 'cancelled')`
          )
          .all(actor.userId, ...focusIds, actor.userId) as Array<{ id: string }>;
        for (const row of rows) fixedTomorrow.add(row.id);
      }
    }
    const visibleTaskIds = new Set(allTasks.map((t) => t.id));
    const tomorrowFocusFixedIds: string[] = [];
    let tomorrowFocusHiddenCount = 0;
    for (const id of fixedTomorrow) {
      if (visibleTaskIds.has(id)) tomorrowFocusFixedIds.push(id);
      else tomorrowFocusHiddenCount += 1;
    }
    const visibleFixedTomorrow = new Set(tomorrowFocusFixedIds);

    // Step 1: Today's unfinished due / overdue / follow-up tasks + postpone impact preview
    const unfinishedRaw = sortTasksByCriticalDate(
      allTasks.filter((t: DbTaskRow) => {
        if (t.status === 'done' || t.status === 'cancelled') return false;
        const cd = computeCriticalDate(t);
        return cd !== '' && cd <= today;
      }),
      today
    );

    const unfinishedBase = unfinishedRaw.map((t) => {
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
        pinnedTop3Date: visibleFixedTomorrow.has(t.id) ? tomorrowDate : t.pinned_top3_date,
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
        toBusinessYmd(t.completed_at || t.updated_at || '', workTz) === today
    );
    const notesToday = (
      db
        .prepare(
          `SELECT id, project_id, category, content, created_at
           FROM notes
           WHERE owner_id = ?
           ORDER BY created_at DESC`
        )
        .all(actor.userId) as unknown as DbNoteRow[]
    ).filter(
      (n) =>
        (!n.project_id || !isolatedIds.has(n.project_id)) &&
        toBusinessYmd(n.created_at, workTz) === today
    );

    const visibleProjectName = (projectId: string | null): string =>
      projectId ? projectMap.get(projectId)?.name ?? '' : '';
    const completedTodayItems = completedToday.map((t) => ({
      taskId: t.id,
      id: t.id,
      title: t.title,
      projectId: t.project_id,
      projectName: visibleProjectName(t.project_id),
      completedAt: t.completed_at || t.updated_at || '',
    }));
    const notesTodayItems = notesToday.map((n) => ({
      id: n.id,
      projectId: n.project_id,
      projectName: n.project_id
        ? visibleProjectName(n.project_id) || '关联项目'
        : '日常与通用事项',
      category: n.category || '其他',
      content: n.content.trim(),
      createdAt: n.created_at,
    }));

    const isWaitingFollowUpRow = (t: DbTaskRow): boolean => {
      const waitingFor = (t.waiting_for ?? '').trim();
      const followUp = (t.follow_up_date ?? '').trim();
      return t.status === 'waiting' || waitingFor !== '' || (followUp !== '' && followUp <= today);
    };
    const toDisplayTask = (t: DbTaskRow) => ({
      id: t.id,
      projectId: t.project_id,
      projectName: visibleProjectName(t.project_id),
      title: t.title,
      status: t.status,
      priority: t.priority,
      dueDate: t.due_date,
      waitingFor: t.waiting_for,
      followUpDate: t.follow_up_date,
      scheduledDate: t.scheduled_date,
      pinnedTop3Date: t.pinned_top3_date,
      version: t.version,
    });

    const waitingTasks = sortTasksByCriticalDate(
      allTasks.filter(
        (t: DbTaskRow) =>
          t.status !== 'done' &&
          t.status !== 'cancelled' &&
          (!t.project_id || !isolatedIds.has(t.project_id)) &&
          isWaitingFollowUpRow(t)
      ),
      today
    ).map(toDisplayTask);
    const tomorrowTasks = sortTasksByCriticalDate(
      allTasks.filter((t: DbTaskRow) => {
        if (t.status === 'done' || t.status === 'cancelled') return false;
        if (t.project_id && isolatedIds.has(t.project_id)) return false;
        return (
          t.scheduled_date === tomorrowDate ||
          t.due_date === tomorrowDate ||
          (t.follow_up_date ?? '') === tomorrowDate ||
          t.pinned_top3_date === tomorrowDate ||
          visibleFixedTomorrow.has(t.id)
        );
      }),
      tomorrowDate
    ).map((t) => ({
      ...toDisplayTask(t),
      taskId: t.id,
      pinnedTop3Date: visibleFixedTomorrow.has(t.id) ? tomorrowDate : t.pinned_top3_date,
      scheduledStart: t.scheduled_start,
      scheduledEnd: t.scheduled_end,
    }));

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

    // Step 4: Preselect per-task actions via AI when online & valid, otherwise deterministic rules.
    const mode = (c.req.query('mode') ?? '').trim();
    const aiPlan =
      mode === 'rule'
        ? null
        : await fetchAiPlan({
            db,
            relayBridge,
            actor,
            sessionId: c.get('sessionId'),
            today,
            tomorrowDate,
            tasks: unfinishedBase,
            isolatedIds,
            suggestedTop3: tomorrowTop3,
            timeoutMs: planTimeoutMs,
          });

    let matchedCount = 0;
    const plannedUnfinished = unfinishedBase.map((t) => {
      const rule = ruleRecommendation(t, tomorrowDate);
      const ai = aiPlan?.items.get(t.id);
      let rec = rule;
      if (ai) {
        matchedCount += 1;
        let action = ai.action;
        let reason = ai.reason;
        let waitingFor = ai.waitingFor ?? (t.waitingFor ?? '').trim();
        let followUpDate = ai.followUpDate;
        if (action === 'to_waiting') {
          if (!waitingFor) {
            action = 'defer_tomorrow';
            reason = FALLBACK_REASONS.defer_tomorrow;
            waitingFor = '';
            followUpDate = undefined;
          } else if (!followUpDate) {
            followUpDate = YMD_RE.test(t.followUpDate ?? '') ? t.followUpDate : tomorrowDate;
          }
        } else {
          waitingFor = '';
          followUpDate = undefined;
        }
        rec = {
          recommendedAction: action,
          recommendedReason: normalizeReason(reason, FALLBACK_REASONS[action]),
          ...(action === 'to_waiting' && waitingFor
            ? { recommendedWaitingFor: waitingFor, recommendedFollowUpDate: followUpDate ?? tomorrowDate }
            : {}),
        };
      }
      return { ...t, ...rec };
    });
    const planSource: 'agent' | 'rule' = aiPlan && matchedCount > 0 ? 'agent' : 'rule';

    // Filter both rule and assistant TOP3 candidates by post-disposition status, and never exceed
    // tomorrow's remaining focus slots so preview output can be committed in one shot without 400/409.
    const plannedActionById = new Map(plannedUnfinished.map((t) => [t.id, t.recommendedAction]));
    const eligibleTop3 = (id: string): boolean => {
      const task = taskById.get(id);
      if (!task || task.status === 'done' || task.status === 'cancelled') return false;
      if (task.project_id && isolatedIds.has(task.project_id)) return false;
      const action = plannedActionById.get(id);
      return action !== 'complete' && action !== 'drop' && action !== 'to_waiting';
    };
    const fixedAfterPlanned = new Set<string>();
    for (const id of fixedTomorrow) {
      const action = plannedActionById.get(id);
      if (action === 'complete' || action === 'drop' || action === 'to_waiting') continue;
      fixedAfterPlanned.add(id);
    }
    const pickTop3 = (ids: string[], fixed: Set<string>): typeof tomorrowTop3 => {
      const selected: typeof tomorrowTop3 = [];
      if (fixed.size >= 3) return selected;
      for (const id of ids) {
        if (!eligibleTop3(id) || fixed.has(id)) continue;
        if (fixed.size >= 3) break;
        const task = taskById.get(id)!;
        fixed.add(id);
        selected.push({
          taskId: id,
          title: task.title,
          priority: task.priority,
          projectName: task.project_id ? projectMap.get(task.project_id)?.name ?? '' : '',
          dueDate: task.due_date,
        });
      }
      return selected;
    };
    let scheduledTop3 = pickTop3(tomorrowTop3.map((x) => x.taskId), new Set(fixedAfterPlanned));
    if (planSource === 'agent' && aiPlan && aiPlan.top3Ids.length > 0) {
      const aiSelected = pickTop3(aiPlan.top3Ids, new Set(fixedAfterPlanned));
      if (aiSelected.length > 0) scheduledTop3 = aiSelected;
    }

    return c.json({
      ok: true,
      date: today,
      tomorrowDate,
      unfinishedTasks: plannedUnfinished,
      completedTodayCount: completedTodayItems.length,
      completedToday: completedTodayItems,
      notesToday: notesTodayItems,
      waitingTasks,
      tomorrowTasks,
      progressDrafts,
      tomorrowTop3: scheduledTop3,
      tomorrowFocusFixedIds,
      tomorrowFocusHiddenCount,
      tomorrowBlocks,
      tomorrowFreeSlots,
      planSource,
    });
  });

  return app;
}
