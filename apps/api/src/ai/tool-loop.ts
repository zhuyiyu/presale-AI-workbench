import type { DatabaseSync } from 'node:sqlite';
import { can, computeCriticalDate, sortTasksByCriticalDate, type Actor } from '@workbench/shared';
import {
  DomainError,
  listVisibleProjects,
  listVisibleTasks,
  type DbProjectRow,
  type DbTaskRow,
} from '../db/repositories.js';
import type {
  AiChannelTurnResult,
  AiStructuredSuggestionDto,
} from '@workbench/shared';
import type {
  RelayBridge,
  RelayCapabilityMode,
  RelayChatMessage,
  RelayTaskAuthorizeFn,
} from './relay-bridge.js';
import {
  assessChangeImpact,
  buildEntityContext,
  buildProjectBrief,
} from './intelligence.js';
import { computeCalendarFreeSlots } from './scheduler-assist.js';

export interface WbToolQuery {
  tool: string;
  args: Record<string, unknown>;
}

export interface ToolTraceEntry {
  round: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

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

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function truncateText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(0, maxChars - 1))}…`;
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n =
    typeof raw === 'number' && Number.isFinite(raw)
      ? raw
      : typeof raw === 'string' && raw.trim()
        ? Number(raw)
        : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

function getIsolatedProjectIds(db: DatabaseSync, actor: Actor): Set<string> {
  return new Set(
    listVisibleProjects(db, actor, { forGlobalAi: false })
      .filter((p) => p.ai_scope_policy === 'isolated')
      .map((p) => p.id)
  );
}

/**
 * Extracts all ```wb-query ...``` blocks from model output.
 * Supports either a single JSON object `{ tool, args }` or a JSON array of them.
 */
export function extractWbQueries(text: string): {
  queries: WbToolQuery[];
  textWithoutQueries: string;
} {
  const queries: WbToolQuery[] = [];
  if (typeof text !== 'string' || !text) {
    return { queries, textWithoutQueries: typeof text === 'string' ? text : '' };
  }

  const fenceRe = /```wb-query\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenceRe)) {
    const body = (match[1] ?? '').trim();
    if (!body) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    const rawItems = Array.isArray(parsed) ? parsed : [parsed];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const tool = typeof obj.tool === 'string' ? obj.tool.trim() : '';
      if (!tool) continue;
      const args =
        obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
          ? (obj.args as Record<string, unknown>)
          : {};
      queries.push({ tool, args });
    }
  }

  const textWithoutQueries = text.replace(/```wb-query\s*[\s\S]*?```/gi, '').trim();
  return { queries, textWithoutQueries };
}

/**
 * Executes a strictly whitelisted read-only tool query on behalf of the actor.
 * Any tool name outside the 5 read-only tools returns `tool_not_allowed`.
 */
export function executeReadOnlyTool(
  db: DatabaseSync,
  actor: Actor,
  query: WbToolQuery,
  options: { isGlobalScope: boolean; todayYmd: string }
): ToolExecutionResult {
  const tool = typeof query?.tool === 'string' ? query.tool.trim() : '';
  const args =
    query?.args && typeof query.args === 'object' && !Array.isArray(query.args)
      ? query.args
      : {};

  switch (tool) {
    case 'query_projects': {
      const q = typeof args.q === 'string' ? args.q.trim().toLowerCase() : '';
      const status = typeof args.status === 'string' ? args.status.trim() : '';
      const limit = clampLimit(args.limit, 20, 30);
      const isolatedIds = options.isGlobalScope
        ? getIsolatedProjectIds(db, actor)
        : new Set<string>();

      const projects = listVisibleProjects(db, actor, {
        forGlobalAi: options.isGlobalScope,
      })
        .filter(
          (p: DbProjectRow) =>
            !(
              options.isGlobalScope &&
              (p.ai_scope_policy === 'isolated' || isolatedIds.has(p.id))
            )
        )
        .filter((p: DbProjectRow) => (status ? p.status === status : true))
        .filter((p: DbProjectRow) => {
          if (!q) return true;
          return [p.name, p.client, p.type, p.stage, p.progress_summary, p.next_step].some(
            (v) => v.toLowerCase().includes(q)
          );
        });

      return {
        ok: true,
        tool: 'query_projects',
        total: projects.length,
        projects: projects.slice(0, limit).map((p) => ({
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
        })),
      };
    }

    case 'query_tasks': {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const status = typeof args.status === 'string' ? args.status.trim() : '';
      const unscheduledOnly = args.unscheduledOnly === true;
      const overdueOnly = args.overdueOnly === true;
      const limit = clampLimit(args.limit, 30, 40);
      const isolatedIds = options.isGlobalScope
        ? getIsolatedProjectIds(db, actor)
        : new Set<string>();

      let tasks = listVisibleTasks(db, actor, { forGlobalAi: options.isGlobalScope }).filter(
        (t: DbTaskRow) =>
          !(options.isGlobalScope && t.project_id && isolatedIds.has(t.project_id))
      );
      if (projectId) tasks = tasks.filter((t: DbTaskRow) => t.project_id === projectId);
      if (status) tasks = tasks.filter((t: DbTaskRow) => t.status === status);
      if (unscheduledOnly) tasks = tasks.filter((t: DbTaskRow) => !t.scheduled_date);
      if (overdueOnly) {
        tasks = tasks.filter((t: DbTaskRow) => {
          if (t.status === 'done' || t.status === 'cancelled') return false;
          const cd = computeCriticalDate(t);
          return Boolean(cd) && cd < options.todayYmd;
        });
      }

      const sorted = sortTasksByCriticalDate(tasks, options.todayYmd);
      return {
        ok: true,
        tool: 'query_tasks',
        total: sorted.length,
        tasks: sorted.slice(0, limit).map((t) => ({
          id: t.id,
          projectId: t.project_id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueDate: t.due_date,
          followUpDate: t.follow_up_date,
          scheduledDate: t.scheduled_date,
          scheduledStart: t.scheduled_start,
          scheduledEnd: t.scheduled_end,
          waitingFor: t.waiting_for,
        })),
      };
    }

    case 'query_calendar_free_slots': {
      const fromRaw = typeof args.from === 'string' ? args.from.trim() : '';
      const from = YMD_RE.test(fromRaw) ? fromRaw : options.todayYmd;
      const toRaw = typeof args.to === 'string' ? args.to.trim() : '';
      const to = YMD_RE.test(toRaw) ? toRaw : addDaysYmd(from, 6);
      const minRaw =
        typeof args.minMinutes === 'number' && Number.isFinite(args.minMinutes)
          ? args.minMinutes
          : 30;
      const minMinutes = Math.max(0, Math.min(240, Math.floor(minRaw)));

      const result = computeCalendarFreeSlots(db, actor, {
        from,
        to,
        minMinutes,
        forGlobalAi: options.isGlobalScope,
      });
      return {
        ok: true,
        tool: 'query_calendar_free_slots',
        from,
        to,
        days: result.days,
        freeSlots: result.freeSlots,
      };
    }

    case 'query_notes': {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const q = typeof args.q === 'string' ? args.q.trim().toLowerCase() : '';
      const limit = clampLimit(args.limit, 10, 20);
      const isolatedIds = options.isGlobalScope
        ? getIsolatedProjectIds(db, actor)
        : new Set<string>();

      const rows = db
        .prepare(
          `SELECT DISTINCT n.* FROM notes n
           LEFT JOIN projects p ON p.id = n.project_id
           LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
           WHERE (n.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL))
             ${options.isGlobalScope ? "AND (n.project_id IS NULL OR p.ai_scope_policy != 'isolated')" : ''}
           ORDER BY n.pinned DESC, n.created_at DESC`
        )
        .all(actor.userId, actor.userId) as unknown as DbNoteRow[];

      let notes = rows.filter(
        (n) => !(options.isGlobalScope && n.project_id && isolatedIds.has(n.project_id))
      );
      if (projectId) notes = notes.filter((n) => n.project_id === projectId);
      if (q) {
        notes = notes.filter(
          (n) =>
            n.content.toLowerCase().includes(q) || n.category.toLowerCase().includes(q)
        );
      }

      return {
        ok: true,
        tool: 'query_notes',
        total: notes.length,
        notes: notes.slice(0, limit).map((n) => ({
          id: n.id,
          projectId: n.project_id,
          category: n.category,
          content: truncateText(n.content, 800),
          pinned: Boolean(n.pinned),
          createdAt: n.created_at,
          updatedAt: n.updated_at,
        })),
      };
    }

    case 'query_project_detail': {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const notFoundResult: ToolExecutionResult = {
        ok: false,
        error: 'not_found_or_isolated',
        project: null,
        tasks: [],
        docSnippet: '',
      };
      if (!projectId) return notFoundResult;

      const isolatedIds = options.isGlobalScope
        ? getIsolatedProjectIds(db, actor)
        : new Set<string>();
      const project = listVisibleProjects(db, actor, {
        forGlobalAi: options.isGlobalScope,
      }).find((p: DbProjectRow) => p.id === projectId);
      if (
        !project ||
        (options.isGlobalScope &&
          (project.ai_scope_policy === 'isolated' || isolatedIds.has(project.id)))
      ) {
        return notFoundResult;
      }

      const projectTasks = sortTasksByCriticalDate(
        listVisibleTasks(db, actor, { forGlobalAi: options.isGlobalScope })
          .filter((t: DbTaskRow) => t.project_id === projectId)
          .filter(
            (t: DbTaskRow) =>
              !(options.isGlobalScope && t.project_id && isolatedIds.has(t.project_id))
          ),
        options.todayYmd
      )
        .slice(0, 20)
        .map((t) => ({
          id: t.id,
          projectId: t.project_id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          dueDate: t.due_date,
          followUpDate: t.follow_up_date,
          scheduledDate: t.scheduled_date,
          waitingFor: t.waiting_for,
        }));

      const docRow = db
        .prepare(
          `SELECT markdown FROM document_versions
           WHERE owner_id = ? AND project_id = ? AND task_id = ''
           ORDER BY version DESC LIMIT 1`
        )
        .get(project.owner_id, projectId) as { markdown: string } | undefined;
      const docSnippet = docRow ? truncateText(docRow.markdown.trim(), 1000) : '';

      return {
        ok: true,
        tool: 'query_project_detail',
        project: {
          id: project.id,
          name: project.name,
          client: project.client,
          type: project.type,
          stage: project.stage,
          status: project.status,
          priority: project.priority,
          risk: project.risk,
          visibility: project.visibility,
          progressSummary: project.progress_summary,
          nextStep: project.next_step,
          dueDate: project.due_date,
        },
        tasks: projectTasks,
        docSnippet,
      };
    }

    case 'query_entity_context': {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const q = typeof args.q === 'string' ? args.q.trim() : '';
      const limit = clampLimit(args.limit, 10, 20);
      const res = buildEntityContext(db, actor, {
        id,
        q,
        limit,
        todayYmd: options.todayYmd,
      });
      return {
        ...res,
        tool: 'query_entity_context',
      };
    }

    case 'assess_change_impact': {
      const action =
        typeof args.action === 'string' && args.action.trim()
          ? args.action.trim()
          : typeof args.actionName === 'string' && args.actionName.trim()
            ? args.actionName.trim()
            : 'task.update';
      const payload =
        args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
          ? (args.payload as Record<string, unknown>)
          : args;
      const assessment = assessChangeImpact(db, actor, {
        action,
        payload,
        todayYmd: options.todayYmd,
      });
      return {
        ok: true,
        tool: 'assess_change_impact',
        ...assessment,
      };
    }

    case 'query_project_brief': {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      const days = clampLimit(args.days, 7, 30);
      if (!projectId) {
        return { ok: false, tool: 'query_project_brief', error: 'projectId_required' };
      }
      const brief = buildProjectBrief(db, actor, projectId, {
        days,
        todayYmd: options.todayYmd,
      });
      if (!brief) {
        return { ok: false, tool: 'query_project_brief', error: 'not_found_or_isolated' };
      }
      return {
        ok: true,
        tool: 'query_project_brief',
        projectId,
        brief,
      };
    }

    default:
      return { ok: false, error: 'tool_not_allowed' };
  }
}

export interface RunControlledToolLoopOptions {
  db: DatabaseSync;
  actor: Actor;
  relayBridge: RelayBridge;
  scopeId: string;
  messages: RelayChatMessage[];
  isGlobalScope: boolean;
  todayYmd: string;
  model?: string;
  reasoning?: 'none' | 'low' | 'medium' | 'high';
  requestedCapability?: RelayCapabilityMode;
  maxRounds?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { stage: string; detail: string; round?: number }) => void;
  onRelayTaskCreated?: (relayTaskId: string) => void;
  queryHint?: string;
  projectHint?: string;
  refreshActor?: () => Actor | null;
  checkJobActive?: () => boolean;
  initialHostMemory?: boolean;
  initialHostDocs?: boolean;
  trackedProjectIds?: Set<string>;
  pinnedRoute?: {
    source: 'remote' | 'local';
    instanceId?: string | null;
    capabilityRevision?: number;
    configRevision?: string | null;
  };
}

function createToolLoopAbortError(): Error {
  const err = new Error('已手动停止');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createToolLoopAbortError();
  }
}

export interface RunControlledToolLoopResult {
  finalReply: string;
  structuredSuggestions?: AiStructuredSuggestionDto[];
  toolTrace: ToolTraceEntry[];
  roundsUsed: number;
  circuitBroken: boolean;
}

function summarizeToolResult(tool: string, result: ToolExecutionResult): string {
  if (!result.ok) {
    return `执行失败：${result.error ?? 'unknown_error'}`;
  }
  switch (tool) {
    case 'query_projects': {
      const count = Array.isArray(result.projects) ? result.projects.length : 0;
      return `返回 ${count} 个项目`;
    }
    case 'query_tasks': {
      const count = Array.isArray(result.tasks) ? result.tasks.length : 0;
      return `返回 ${count} 个任务`;
    }
    case 'query_calendar_free_slots': {
      const count = Array.isArray(result.freeSlots) ? result.freeSlots.length : 0;
      return `返回 ${count} 个空闲时段`;
    }
    case 'query_notes': {
      const count = Array.isArray(result.notes) ? result.notes.length : 0;
      return `返回 ${count} 条笔记`;
    }
    case 'query_project_detail': {
      const project = result.project as { name?: unknown } | null | undefined;
      const name = project && typeof project.name === 'string' ? project.name : '项目';
      const count = Array.isArray(result.tasks) ? result.tasks.length : 0;
      return `项目「${name}」，${count} 个任务`;
    }
    case 'query_entity_context': {
      const relP = Array.isArray(result.relatedProjects) ? result.relatedProjects.length : 0;
      const relT = Array.isArray(result.relatedTasks) ? result.relatedTasks.length : 0;
      return `关联 ${relP} 个项目、${relT} 个任务`;
    }
    case 'assess_change_impact': {
      const summary = typeof result.summaryZh === 'string' ? result.summaryZh : '完成影响预检';
      return summary;
    }
    case 'query_project_brief': {
      const brief = result.brief as { projectName?: unknown } | undefined;
      const name = brief && typeof brief.projectName === 'string' ? brief.projectName : '项目';
      return `已生成「${name}」同步卡`;
    }
    default:
      return '完成';
  }
}

/**
 * Runs a bounded multi-round read-only tool loop (hard cap: 4 rounds, generous 600s safety cap).
 * Model can emit ```wb-query ...``` blocks; results are fed back until final reply
 * or circuit-break. Progress and cancellation flow through onProgress/signal.
 */
export async function runControlledToolLoop(
  options: RunControlledToolLoopOptions
): Promise<RunControlledToolLoopResult> {
  const maxRounds = Math.min(4, Math.max(1, options.maxRounds ?? 4));
  const totalTimeoutMs = options.totalTimeoutMs ?? 600_000;
  const deadlineAt = Date.now() + totalTimeoutMs;
  const toolTrace: ToolTraceEntry[] = [];
  let workingMessages: RelayChatMessage[] = [...options.messages];
  const report = (stage: string, detail: string, round?: number): void => {
    try {
      options.onProgress?.({ stage, detail, ...(round !== undefined ? { round } : {}) });
    } catch {
      // progress observers must never break the loop
    }
  };

  const pinnedRoute = options.pinnedRoute ?? (() => {
    const view = typeof options.relayBridge.resolveForActor === 'function'
      ? options.relayBridge.resolveForActor(options.actor)
      : null;
    if (!view || view.source === 'none') return undefined;
    if (view.source === 'local') {
      return {
        source: 'local' as const,
        configRevision: view.localConfigFingerprint ?? null,
      };
    }
    return {
      source: 'remote' as const,
      instanceId:
        typeof options.relayBridge.getActiveInstanceId === 'function'
          ? options.relayBridge.getActiveInstanceId()
          : undefined,
      capabilityRevision:
        typeof options.relayBridge.getCapabilityRevision === 'function'
          ? options.relayBridge.getCapabilityRevision()
          : undefined,
    };
  })();

  const trackedProjectIds = options.trackedProjectIds ?? new Set<string>();
  if (options.scopeId.startsWith('project:')) {
    trackedProjectIds.add(options.scopeId.slice('project:'.length));
  }

  const collectProjectIdsFromTool = (
    result: ToolExecutionResult,
    query?: { tool?: string; args?: Record<string, unknown> }
  ): void => {
    if (!result.ok) return;
    const addId = (val: unknown) => {
      if (typeof val === 'string' && val.trim()) trackedProjectIds.add(val.trim());
    };
    const addProjectObject = (val: unknown) => {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const obj = val as Record<string, unknown>;
        addId(obj.id);
        addId(obj.projectId);
        addId(obj.project_id);
      }
    };
    const scanNested = (val: unknown, depth = 0): void => {
      if (depth > 3 || !val || typeof val !== 'object') return;
      if (Array.isArray(val)) {
        for (const item of val) scanNested(item, depth + 1);
        return;
      }
      const obj = val as Record<string, unknown>;
      addId(obj.projectId);
      addId(obj.project_id);
      for (const v of Object.values(obj)) {
        if (v && typeof v === 'object') scanNested(v, depth + 1);
      }
    };

    if (query?.tool === 'query_project_brief' && query.args?.projectId) {
      addId(query.args.projectId);
    }
    addId(result.projectId);
    addId(result.project_id);
    addProjectObject(result.project);
    addProjectObject(result.brief);
    for (const key of ['projects', 'relatedProjects'] as const) {
      const list = result[key];
      if (Array.isArray(list)) list.forEach(addProjectObject);
    }
    for (const key of [
      'tasks',
      'relatedTasks',
      'notes',
      'recentNotes',
      'events',
      'upcomingEvents',
    ] as const) {
      const list = result[key];
      if (Array.isArray(list)) scanNested(list);
    }
  };

  const verifyLiveActorForRound = (): Actor => {
    if (options.checkJobActive && !options.checkJobActive()) {
      throw createToolLoopAbortError();
    }
    if (!options.refreshActor) return options.actor;
    const liveActor = options.refreshActor();
    if (!liveActor || !can(liveActor, 'ai.chat')) {
      throw new DomainError(403, 'forbidden', '账号状态或权限已变更，本轮推理已中止');
    }
    if (trackedProjectIds.size > 0) {
      const visibleIds = new Set(
        listVisibleProjects(options.db, liveActor, { forGlobalAi: true }).map((p) => p.id)
      );
      for (const pid of trackedProjectIds) {
        if (!visibleIds.has(pid)) {
          throw new DomainError(403, 'forbidden', '项目可见性已变更，本轮推理已中止');
        }
      }
    }
    const allowedModels = Array.isArray(liveActor.aiPolicy?.allowedModels)
      ? liveActor.aiPolicy.allowedModels.map((m: string) => String(m).trim()).filter(Boolean)
      : [];
    if (allowedModels.length > 0 && options.model && !allowedModels.includes(options.model)) {
      throw new DomainError(403, 'model_not_allowed', '当前账号无权使用所选模型');
    }
    return liveActor;
  };

  for (let round = 1; round <= maxRounds; round += 1) {
    throwIfAborted(options.signal);
    const roundActor = verifyLiveActorForRound();
    const allowHostMemory =
      (options.initialHostMemory ?? (options.requestedCapability === 'work_assist')) &&
      can(roundActor, 'ai.host_memory');
    const allowHostDocs =
      (options.initialHostDocs ?? (options.requestedCapability === 'work_assist')) &&
      can(roundActor, 'ai.host_docs');
    const roundCapability: RelayCapabilityMode =
      options.requestedCapability === 'work_assist' && (allowHostMemory || allowHostDocs)
        ? 'work_assist'
        : options.requestedCapability === 'learning_generate'
          ? 'learning_generate'
          : 'restricted';
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 1000) {
      return {
        finalReply: '已达到本次只读回查总时长上限，请缩小范围或稍后重试。',
        toolTrace,
        roundsUsed: round - 1,
        circuitBroken: true,
      };
    }

    report('thinking', round > 1 ? `正在第 ${round} 轮思考与整理…` : '已派发至个人 Agent，正在思考生成…', round);

    let turnResult: AiChannelTurnResult;
    let replyRaw: string;
    const authorizeForRound: RelayTaskAuthorizeFn = ({ model }) => {
      try {
        const liveActor = verifyLiveActorForRound();
        const allowedModels = Array.isArray(liveActor.aiPolicy?.allowedModels)
          ? liveActor.aiPolicy.allowedModels.map((m: string) => String(m).trim()).filter(Boolean)
          : [];
        if (allowedModels.length > 0 && model && !allowedModels.includes(model)) {
          return {
            ok: false,
            error: new DomainError(403, 'model_not_allowed', '当前账号无权使用所选模型'),
          };
        }
        return {
          ok: true,
          actor: liveActor,
          allowHostMemory: allowHostMemory && can(liveActor, 'ai.host_memory'),
          allowHostDocs: allowHostDocs && can(liveActor, 'ai.host_docs'),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    };

    try {
      turnResult = await options.relayBridge.askTurn({
        actor: roundActor,
        scopeId: options.scopeId,
        messages: workingMessages,
        model: options.model,
        reasoning: options.reasoning,
        requestedCapability: roundCapability,
        allowHostMemory,
        allowHostDocs,
        safetyCapMs: remainingMs,
        signal: options.signal,
        onTaskCreated: options.onRelayTaskCreated,
        onProgress: (p) => {
          report(p.stage || 'thinking', p.detail || '个人 Agent 正在处理…', p.round ?? round);
        },
        queryHint: options.queryHint,
        projectHint: options.projectHint,
        pinnedRoute,
        authorize: authorizeForRound,
      });
      replyRaw = turnResult.kind === 'structured' ? turnResult.reply : turnResult.text;
    } catch (err) {
      if (
        (err instanceof Error && err.name === 'AbortError') ||
        options.signal?.aborted
      ) {
        throw createToolLoopAbortError();
      }
      throw err;
    }
    throwIfAborted(options.signal);
    if (options.checkJobActive && !options.checkJobActive()) {
      throw createToolLoopAbortError();
    }

    if (turnResult.kind === 'structured') {
      report('generating', '正在整理回复与建议…', round);
      return {
        finalReply: turnResult.reply,
        structuredSuggestions: turnResult.suggestions,
        toolTrace,
        roundsUsed: round,
        circuitBroken: false,
      };
    }

    const { queries, textWithoutQueries } = extractWbQueries(replyRaw);
    if (queries.length === 0) {
      report('generating', '正在整理回复与建议…', round);
      return {
        finalReply: replyRaw,
        toolTrace,
        roundsUsed: round,
        circuitBroken: false,
      };
    }

    if (round >= maxRounds) {
      return {
        finalReply:
          textWithoutQueries ||
          '已达到最大只读回查轮次（4 轮），请缩小范围或直接指定要处理的项目与任务。',
        toolTrace,
        roundsUsed: round,
        circuitBroken: true,
      };
    }

    report('tool_query', `正在第 ${round} 轮查询工作台数据…`, round);
    const roundQueries = queries.slice(0, 3);
    const results = roundQueries.map((query) => {
      const toolActor = verifyLiveActorForRound();
      const result = executeReadOnlyTool(options.db, toolActor, query, {
        isGlobalScope: options.isGlobalScope,
        todayYmd: options.todayYmd,
      });
      collectProjectIdsFromTool(result, query);
      toolTrace.push({
        round,
        tool: query.tool,
        args: query.args,
        ok: Boolean(result.ok),
        summary: summarizeToolResult(query.tool, result),
      });
      return { tool: query.tool, args: query.args, result };
    });

    workingMessages = [
      ...workingMessages,
      { role: 'assistant', content: replyRaw },
      {
        role: 'user',
        content: `[系统只读回查结果 第 ${round} 轮]\n${JSON.stringify(results)}\n请基于以上真实数据直接回答用户；若仍缺关键信息可再发 wb-query（剩余 ${maxRounds - round} 轮），否则直接输出最终回复与必要的 wb-suggestions。`,
      },
    ];
  }

  return {
    finalReply: '已达到最大只读回查轮次（4 轮），请缩小范围或直接指定要处理的项目与任务。',
    toolTrace,
    roundsUsed: maxRounds,
    circuitBroken: true,
  };
}
