import type { DatabaseSync } from 'node:sqlite';
import {
  computeCriticalDate,
  isChinaWorkday,
  normalizeHolidayOverrides,
  normalizePatrolPrefs,
  sortTasksByCriticalDate,
  type Actor,
} from '@workbench/shared';
import type { ActionEngine } from '../actions/engine.js';
import { filterAndDedupeAiSuggestions } from '../ai/context-builder.js';
import {
  planSmartScheduleProposals,
  planTop3FillProposals,
} from '../ai/scheduler-assist.js';
import {
  listVisibleProjects,
  listVisibleTasks,
  mapUserRow,
  safeJsonParse,
  type DbTaskRow,
  type DbUserRow,
} from '../db/repositories.js';
import type { SseHub, SsePatrolEvent } from '../sse/hub.js';

export interface PatrolRunResult {
  kind: 'morning' | 'eod';
  date: string;
  executed: boolean;
  skippedReason?: string;
  suggestionCount?: number;
  draftDocId?: string;
  sseDelivered?: number;
}

interface PatrolDayRun {
  morningAt?: string;
  eodAt?: string;
}

type PatrolRunsMap = Record<string, PatrolDayRun>;

export interface PatrolRunOptions {
  db: DatabaseSync;
  actor: Actor;
  actionEngine: ActionEngine;
  sseHub: SseHub;
  now?: Date | string | number;
  force?: boolean;
}

export interface TickPatrolEngineOptions {
  db: DatabaseSync;
  actionEngine: ActionEngine;
  sseHub: SseHub;
  now?: Date | string | number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalYmd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatLocalHHMM(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function resolveNow(now?: Date | string | number): Date {
  if (now instanceof Date) {
    return Number.isNaN(now.getTime()) ? new Date() : now;
  }
  if (now !== undefined) {
    const parsed = new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function readSettingJson(db: DatabaseSync, userId: string, settingKey: string): unknown {
  const row = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = ?`
    )
    .get(userId, settingKey) as { value_json: string } | undefined;
  if (!row) return null;
  const first = safeJsonParse<unknown>(row.value_json, null);
  if (typeof first === 'string') return safeJsonParse<unknown>(first, null);
  return first;
}

function readPatrolRuns(db: DatabaseSync, userId: string): PatrolRunsMap {
  const raw = readSettingJson(db, userId, 'patrol_runs');
  const out: PatrolRunsMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [dateKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const day: PatrolDayRun = {};
    if (typeof obj.morningAt === 'string' && obj.morningAt) day.morningAt = obj.morningAt;
    if (typeof obj.eodAt === 'string' && obj.eodAt) day.eodAt = obj.eodAt;
    if (day.morningAt || day.eodAt) out[dateKey] = day;
  }
  return out;
}

function writePatrolRuns(
  db: DatabaseSync,
  userId: string,
  runs: PatrolRunsMap,
  ts: string
): void {
  db.prepare(
    `INSERT INTO user_settings (user_id, setting_key, value_json, updated_at)
     VALUES (?, 'patrol_runs', ?, ?)
     ON CONFLICT(user_id, setting_key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  ).run(userId, JSON.stringify(runs), ts);
}

function readHolidayOverrides(db: DatabaseSync, userId: string) {
  return normalizeHolidayOverrides(readSettingJson(db, userId, 'calendar_holidays'));
}

function sanitizeInlineText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function isCompletedOnDay(completedAt: string, todayYmd: string): boolean {
  if (!completedAt) return false;
  const d = new Date(completedAt);
  if (!Number.isNaN(d.getTime()) && formatLocalYmd(d) === todayYmd) return true;
  return completedAt.slice(0, 10) === todayYmd;
}

/**
 * Morning patrol: fills Today TOP 3 and proposes schedule blocks for today.
 */
export function runMorningPatrolForUser(options: PatrolRunOptions): PatrolRunResult {
  const { db, actor, actionEngine, sseHub } = options;
  const nowDate = resolveNow(options.now);
  const today = formatLocalYmd(nowDate);

  if (options.force !== true) {
    const holidayOverrides = readHolidayOverrides(db, actor.userId);
    if (!isChinaWorkday(today, holidayOverrides)) {
      return { kind: 'morning', date: today, executed: false, skippedReason: 'non_workday' };
    }
    const existing = readPatrolRuns(db, actor.userId);
    if (existing[today]?.morningAt) {
      return {
        kind: 'morning',
        date: today,
        executed: false,
        skippedReason: 'already_ran_today',
      };
    }
  }

  const top3 = planTop3FillProposals(db, actor, today);
  const sched = planSmartScheduleProposals(db, actor, {
    from: today,
    days: 1,
    maxTasks: 3,
  });
  const safeSuggestions = filterAndDedupeAiSuggestions(
    db,
    actor,
    [...top3, ...sched],
    { isGlobalScope: true }
  );

  let created = 0;
  const roundId = `patrol_${today}`;
  for (const suggestion of safeSuggestions) {
    try {
      actionEngine.execute({
        actionName: 'inbox.propose',
        actor,
        via: 'system',
        trustedSource: { via: 'patrol_morning', date: today, roundId, order: created },
          payload: {
          projectId: suggestion.projectId ?? null,
          targetAction: suggestion.actionName,
          payload: suggestion.payload,
          summaryZh: suggestion.summaryZh ?? '',
        },
      });
      created += 1;
    } catch (err) {
      console.warn('[patrol/morning] skipped invalid suggestion:', suggestion.actionName, err instanceof Error ? err.message : err);
    }
  }

  const runs = readPatrolRuns(db, actor.userId);
  runs[today] = { ...(runs[today] ?? {}), morningAt: nowDate.toISOString() };
  writePatrolRuns(db, actor.userId, runs, nowDate.toISOString());

  const event: SsePatrolEvent = {
    type: 'patrol.morning_ready',
    date: today,
    suggestionCount: created,
    summaryZh: `今日晨间巡检已生成 ${created} 条待确认建议`,
    timestamp: nowDate.toISOString(),
  };
  const sseDelivered = sseHub.broadcastToUsers([actor.userId], event);

  return {
    kind: 'morning',
    date: today,
    executed: true,
    suggestionCount: created,
    sseDelivered,
  };
}

function buildEodMarkdown(
  db: DatabaseSync,
  actor: Actor,
  today: string,
  tasks: DbTaskRow[]
): string {
  const projects = listVisibleProjects(db, actor, { forGlobalAi: true });
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));
  const projectLabel = (t: DbTaskRow): string => {
    if (!t.project_id) return '未关联项目';
    return projectNames.get(t.project_id) ?? '项目';
  };

  const completedToday = tasks
    .filter(
      (t) =>
        t.status === 'done' && isCompletedOnDay(t.completed_at, today)
    )
    .sort((a, b) => (b.completed_at || '').localeCompare(a.completed_at || ''));

  const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
  const overdueOrDue = sortTasksByCriticalDate(openTasks, today).filter((t) => {
    const cd = computeCriticalDate(t);
    return Boolean(cd) && cd <= today;
  });
  const waitingTasks = sortTasksByCriticalDate(
    openTasks.filter((t) => t.status === 'waiting'),
    today
  );

  const lines: string[] = [
    `# ${today} 下班前结转总结草稿`,
    '',
    `## 今日完成（${completedToday.length}）`,
  ];
  if (completedToday.length === 0) {
    lines.push('- 今日暂无已完成任务');
  } else {
    for (const t of completedToday) {
      lines.push(`- ${sanitizeInlineText(t.title)}（${projectLabel(t)}）`);
    }
  }

  lines.push('', `## 逾期 / 今日到期未完成（${overdueOrDue.length}）`);
  if (overdueOrDue.length === 0) {
    lines.push('- 暂无逾期或今日到期任务');
  } else {
    for (const t of overdueOrDue) {
      const cd = computeCriticalDate(t);
      lines.push(
        `- ${sanitizeInlineText(t.title)}（${projectLabel(t)}，优先级 ${t.priority}，关键日期 ${cd || '未设'}）`
      );
    }
  }

  lines.push('', `## 等待中（${waitingTasks.length}）`);
  if (waitingTasks.length === 0) {
    lines.push('- 暂无等待跟进事项');
  } else {
    for (const t of waitingTasks) {
      const followUp = t.follow_up_date || computeCriticalDate(t) || '未设';
      lines.push(
        `- ${sanitizeInlineText(t.title)}（${projectLabel(t)}，等待：${sanitizeInlineText(t.waiting_for) || '未填写'}，跟进日期 ${followUp}）`
      );
    }
  }

  lines.push(
    '',
    '## 明日建议',
    '- 优先处理以上逾期/今日到期未完成任务，并跟进等待事项。',
    ''
  );
  return lines.join('\n');
}

/**
 * EOD patrol: composes a carry-over summary draft and saves it as a review document.
 */
export function runEodPatrolForUser(options: PatrolRunOptions): PatrolRunResult {
  const { db, actor, actionEngine, sseHub } = options;
  const nowDate = resolveNow(options.now);
  const today = formatLocalYmd(nowDate);

  if (options.force !== true) {
    const holidayOverrides = readHolidayOverrides(db, actor.userId);
    if (!isChinaWorkday(today, holidayOverrides)) {
      return { kind: 'eod', date: today, executed: false, skippedReason: 'non_workday' };
    }
    const existing = readPatrolRuns(db, actor.userId);
    if (existing[today]?.eodAt) {
      return {
        kind: 'eod',
        date: today,
        executed: false,
        skippedReason: 'already_ran_today',
      };
    }
  }

  const isolatedIds = new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );
  const tasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
    (t) => !t.project_id || !isolatedIds.has(t.project_id)
  );

  const markdown = buildEodMarkdown(db, actor, today, tasks);
  const draftDocId = `review:eod:${today}`;
  actionEngine.execute({
    actionName: 'doc.save',
    actor,
    via: 'system',
    payload: {
      projectId: draftDocId,
      taskId: '',
      markdown,
    },
  });

  const runs = readPatrolRuns(db, actor.userId);
  runs[today] = { ...(runs[today] ?? {}), eodAt: nowDate.toISOString() };
  writePatrolRuns(db, actor.userId, runs, nowDate.toISOString());

  const event: SsePatrolEvent = {
    type: 'patrol.eod_ready',
    date: today,
    draftDocId,
    summaryZh: `${today} 下班前结转总结草稿已就绪`,
    timestamp: nowDate.toISOString(),
  };
  const sseDelivered = sseHub.broadcastToUsers([actor.userId], event);

  return {
    kind: 'eod',
    date: today,
    executed: true,
    draftDocId,
    sseDelivered,
  };
}

function buildSystemActor(row: DbUserRow): Actor {
  const mapped = mapUserRow(row);
  return {
    userId: mapped.id,
    username: mapped.username,
    displayName: mapped.displayName,
    role: mapped.role,
    status: mapped.status,
    moduleFlags: mapped.moduleFlags,
    aiPolicy: mapped.aiPolicy,
    authType: 'session',
    allowDirectWrite: false,
    tenantId: row.tenant_id ?? 'default',
  };
}

/**
 * Periodic patrol tick: iterates active users and runs due morning/EOD patrols
 * according to each user's patrol_prefs. Idempotent per user/date/kind.
 */
export function tickPatrolEngine(options: TickPatrolEngineOptions): PatrolRunResult[] {
  const { db, actionEngine, sseHub } = options;
  const nowDate = resolveNow(options.now);
  const hhmm = formatLocalHHMM(nowDate);
  const rows = db
    .prepare("SELECT * FROM users WHERE status = 'active'")
    .all() as unknown as DbUserRow[];
  const results: PatrolRunResult[] = [];

  for (const row of rows) {
    const actor = buildSystemActor(row);
    const prefs = normalizePatrolPrefs(readSettingJson(db, row.id, 'patrol_prefs'));

    if (prefs.morningEnabled && hhmm >= prefs.morningTime) {
      try {
        results.push(
          runMorningPatrolForUser({
            db,
            actor,
            actionEngine,
            sseHub,
            now: nowDate,
          })
        );
      } catch {
        // Isolate single-user failure so other users' patrols still run
      }
    }

    if (prefs.eodEnabled && hhmm >= prefs.eodTime) {
      try {
        results.push(
          runEodPatrolForUser({
            db,
            actor,
            actionEngine,
            sseHub,
            now: nowDate,
          })
        );
      } catch {
        // Isolate single-user failure so other users' patrols still run
      }
    }
  }

  return results;
}
