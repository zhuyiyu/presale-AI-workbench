import { generateId } from '../auth/crypto.js';
import { Hono, type Context } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ACTION_CONTRACTS,
  can,
  resolveRelayCapabilityMode,
  type Actor,
} from '@workbench/shared';
import type { ActionEngine } from '../actions/engine.js';
import { normalizeSuggestion } from '../actions/suggestion-normalizer.js';
import { isPendingSuggestionActionable, safePending } from '../actions/suggestion-guard.js';
import {
  CHAT_SOURCE_PROJECTS_KIND,
  buildGlobalAiContext,
  buildNaturalChineseSystemPrompt,
  collectHydratedProjectIds,
  filterAndDedupeAiSuggestions,
  hydrateUiContext,
  loadSanitizedChatHistoryWithSources,
  stripInternalAttachmentMeta,
  type SuggestionDraft,
} from '../ai/context-builder.js';
import {
  normalizeRelayStage,
  sanitizeHistoryMessageForReplay,
  sanitizeUpstreamErrorText,
  validateAndSummarizeAttachments,
  type ChatMessageContent,
  type RelayBridge,
  type RelayCapabilityMode,
  type RelayChatMessage,
} from '../ai/relay-bridge.js';
import {
  computeCalendarFreeSlots,
  planSmartScheduleProposals,
  planTop3FillProposals,
} from '../ai/scheduler-assist.js';
import { runControlledToolLoop } from '../ai/tool-loop.js';
import { resolveQuoteGuard, type VerifiedQuote } from '../ai/quote-source.js';
import type { AuthEnv } from '../auth/middleware.js';
import { refreshActorFromDb } from '../auth/service.js';
import { nowIso, withImmediateTransaction } from '../db/client.js';
import {
  noopAiQuotaGuard,
  type AiQuotaGuard,
} from '../extensions/contracts.js';
import {
  DomainError,
  listVisibleProjects,
  listVisibleTasks,
  safeJsonParse,
} from '../db/repositories.js';
import type { SseHub } from '../sse/hub.js';
import type { LocalAgentBridge } from '../ai/local-agent-bridge.js';
import {
  resolveAiSettingsView,
  resolveChannelDeploymentInfo,
  resolveChannelView,
  relayCanAttempt,
} from './workspace-shared.js';

const ChatPostBodySchema = z.object({
  scopeId: z.string().min(1).max(120).default('global'),
  message: z.string().max(40_000).default(''),
  model: z.string().max(120).optional(),
  reasoning: z.enum(['none', 'low', 'medium', 'high']).optional(),
  capabilityMode: z.enum(['restricted', 'work_assist', 'learning_generate']).optional(),
  async: z.boolean().optional(),
  allowDirectApply: z.boolean().default(false),
  images: z.array(z.string()).max(6).default([]),
  textAttachments: z
    .array(z.object({ label: z.string().max(160), text: z.string().max(60_000) }))
    .max(6)
    .default([]),
  referencedProjectIds: z.array(z.string()).max(10).default([]),
  uiContext: z
    .object({
      view: z.string().max(40).optional(),
      subView: z.string().max(60).optional(),
      projectId: z.string().nullable().optional(),
      focusedEntityType: z
        .enum(['task', 'project', 'event', 'note', 'news', 'review'])
        .nullable()
        .optional(),
      focusedEntityId: z.string().max(128).nullable().optional(),
      calendarRange: z
        .object({
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        })
        .nullable()
        .optional(),
      // 放宽 schema 上限以保留请求体防护，具体 2000 字业务上限由 resolveQuoteGuard 统一返回中性 422。
      selectedQuote: z.string().max(20_000).optional(),
      // 来源描述符按未知值接收，由 resolveQuoteGuard 统一校验；缺失/畸形一律走中性保护（422），不当作 schema 错误。
      selectedQuoteSource: z.unknown().optional(),
    })
    .optional(),
});

const SmartScheduleBodySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.number().int().min(1).max(14).optional(),
  maxTasks: z.number().int().min(1).max(20).optional(),
});

const Top3FillBodySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function normalizeSuggestionIntent(raw: unknown): SuggestionDraft['intent'] | undefined {
  return raw === 'explicit_command' || raw === 'suggestion' ? raw : undefined;
}

function extractSuggestionsFromReply(replyText: string): {
  cleanReply: string;
  suggestions: SuggestionDraft[];
  parseSkippedCount: number;
  suggestionNotice: string | null;
} {
  const openToken = /```wb-suggestions\b/gi;
  const opens = [...replyText.matchAll(openToken)];
  if (opens.length === 0) {
    return { cleanReply: replyText, suggestions: [], parseSkippedCount: 0, suggestionNotice: null };
  }
  const fenceRe = /```wb-suggestions\s*([\s\S]*?)```/gi;
  const matches = [...replyText.matchAll(fenceRe)];

  // Multiple/duplicate or unclosed blocks: strip from display text, execute ZERO business actions.
  if (opens.length > 1 || matches.length !== 1) {
    const cleanReply = replyText
      .replace(/```wb-suggestions\s*[\s\S]*?```/gi, '')
      .replace(/```wb-suggestions[\s\S]*$/i, '')
      .trim();
    return {
      cleanReply,
      suggestions: [],
      parseSkippedCount: 0,
      suggestionNotice: '检测到重复或未闭合的建议块，已安全忽略，未执行任何业务写入。',
    };
  }

  const match = matches[0]!;
  const cleanReply = replyText.replace(match[0], '').trim();
  try {
    const parsed = JSON.parse(match[1] ?? '[]') as unknown;
    const container =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { suggestions?: unknown; intent?: unknown })
        : null;
    const topLevelIntent = normalizeSuggestionIntent(container?.intent);
    const rawList = Array.isArray(parsed)
      ? parsed
      : container && Array.isArray(container.suggestions)
        ? container.suggestions
        : null;
    if (!rawList) {
      return {
        cleanReply,
        suggestions: [],
        parseSkippedCount: 0,
        suggestionNotice: '建议块格式无效，已安全忽略，未执行任何业务写入。',
      };
    }
    const withinDepth = (val: unknown, depth = 0): boolean => {
      if (depth > 12) return false;
      if (val === null || typeof val !== 'object') return true;
      if (Array.isArray(val)) return val.every((x) => withinDepth(x, depth + 1));
      return Object.values(val as Record<string, unknown>).every((x) => withinDepth(x, depth + 1));
    };
    const suggestions: SuggestionDraft[] = [];
    let parseSkippedCount = rawList.length > 50 ? rawList.length - 50 : 0;
    for (const item of rawList.slice(0, 50)) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !withinDepth(item)) {
        parseSkippedCount += 1;
        continue;
      }
      const obj = item as Record<string, unknown>;
      const actionName = String(obj.actionName ?? obj.action_name ?? obj.targetAction ?? obj.action ?? '');
      if (!actionName) {
        parseSkippedCount += 1;
        continue;
      }
      const intent = normalizeSuggestionIntent(obj.intent) ?? topLevelIntent;
      suggestions.push({
        actionName,
        projectId: typeof obj.projectId === 'string' ? obj.projectId : null,
        payload:
          obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
            ? (obj.payload as Record<string, unknown>)
            : {},
        summaryZh: typeof obj.summaryZh === 'string' ? obj.summaryZh : undefined,
        ...(intent ? { intent } : {}),
      });
    }
    const suggestionNotice =
      parseSkippedCount > 0 ? `有 ${parseSkippedCount} 条建议格式无效，已跳过。` : null;
    return { cleanReply, suggestions, parseSkippedCount, suggestionNotice };
  } catch {
    return {
      cleanReply,
      suggestions: [],
      parseSkippedCount: 0,
      suggestionNotice: '建议块 JSON 解析失败，已安全忽略，未执行任何业务写入。',
    };
  }
}

export interface AiJobPublicView {
  id: string;
  jobId: string;
  scopeId: string;
  kind: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  detail: string;
  round: number;
  elapsedMs: number;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  lastHeartbeatAt: number;
  errorCode: string;
  errorMessage: string;
  cancelRequested: boolean;
  userMessageId: number | null;
  assistantMessageId: number | null;
  result: Record<string, unknown> | null;
  userPreview?: string;
}

interface DbAiJobRow {
  id: string;
  user_id: string;
  scope_id: string;
  kind: 'chat' | 'capture_triage' | 'review_generate';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  detail: string;
  round: number;
  user_message_id: number | null;
  assistant_message_id: number | null;
  result_json: string | null;
  error_code: string;
  error_message: string;
  cancel_requested: number;
  last_heartbeat_at: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface ActiveJobRuntime {
  controller: AbortController;
  relayTaskId: string | null;
  userPreview: string;
  cancelledBroadcast: boolean;
}

function sanitizeChatHint(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._:/+-]+/gi, 'Bearer [已脱敏]')
    .replace(/\b(?:sk|wba)[_-][A-Za-z0-9._-]+/g, '[已脱敏]')
    .replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/gi, '[图片]')
    .replace(/\bhttps?:\/\/[^\s]+/gi, '[链接已隐藏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function mapAiJobPublicView(row: DbAiJobRow, runtime?: ActiveJobRuntime): AiJobPublicView {
  let result: Record<string, unknown> | null = null;
  if (row.result_json) {
    const parsed = safeJsonParse<unknown>(row.result_json, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      result = parsed as Record<string, unknown>;
    }
  }
  const startMs = Date.parse(row.started_at);
  const endMs = row.finished_at ? Date.parse(row.finished_at) : Date.now();
  const elapsedMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
  return {
    id: row.id,
    jobId: row.id,
    scopeId: row.scope_id,
    kind: row.kind,
    status: row.status,
    stage: row.stage,
    detail: row.detail,
    round: row.round,
    elapsedMs,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    cancelRequested: Boolean(row.cancel_requested),
    userMessageId: row.user_message_id ?? null,
    assistantMessageId: row.assistant_message_id ?? null,
    result,
    ...(runtime?.userPreview ? { userPreview: runtime.userPreview } : {}),
  };
}

function sanitizeJobError(err: unknown): { code: string; message: string } {
  if (err instanceof DomainError) {
    if (err.code === 'heartbeat_timeout') {
      return { code: 'heartbeat_timeout', message: err.message };
    }
    return {
      code: err.code === 'upstream_error' ? 'upstream_error' : 'ai_failed',
      message: sanitizeUpstreamErrorText(err.message) || 'AI 响应失败',
    };
  }
  const raw = err instanceof Error ? err.message : 'AI 响应失败';
  return { code: 'ai_failed', message: sanitizeUpstreamErrorText(raw) || 'AI 响应失败' };
}

function createJobAbortError(): Error {
  const err = new Error('已手动停止');
  err.name = 'AbortError';
  return err;
}

function addDaysYmdLocal(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function collectFocusPinnedIds(focusRaw: unknown, todayYmd: string): Set<string> {
  const ids = new Set<string>();
  const collect = (items: unknown): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) ids.add(item.trim());
      else if (item && typeof item === 'object' && !Array.isArray(item)) {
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
  if (Array.isArray(entry)) collect(entry);
  else if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    collect(obj.items);
    if (obj.pinned && typeof obj.pinned === 'object' && !Array.isArray(obj.pinned)) {
      collect(Object.keys(obj.pinned as Record<string, unknown>));
    } else {
      collect(obj.pinned);
    }
  }
  return ids;
}

export function isDestructiveOrSensitiveChatAction(actionName: string): boolean {
  if (
    actionName === 'capture.delete' || actionName === 'shutdown.commit' || actionName === 'project.delete' ||
    actionName === 'project.archive' ||
    actionName === 'task.delete' ||
    actionName === 'event.delete' ||
    actionName === 'note.delete'
  ) {
    return true;
  }
  return (
    actionName.startsWith('admin.') ||
    actionName.startsWith('user.token.') ||
    actionName.startsWith('user.policy.') ||
    actionName.startsWith('inbox.')
  );
}

let asyncDispatchGateForTest: ((jobId: string) => Promise<void> | void) | null = null;
export function setAsyncDispatchGateForTest(
  gate: ((jobId: string) => Promise<void> | void) | null
): void {
  asyncDispatchGateForTest = gate;
}

export function createAiRoutes(options: {
  db: DatabaseSync;
  relayBridge: RelayBridge;
  localAgentBridge?: LocalAgentBridge;
  standaloneDesktop?: boolean;
  actionEngine: ActionEngine;
  quotaGuard?: AiQuotaGuard;
  sseHub?: SseHub;
  isDraining?: () => boolean;
  onBackgroundJobDrain?: (
    drain: (timeoutMs?: number) => Promise<{ pending: number; persistFailures: number }>
  ) => void;
}): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { db, relayBridge, localAgentBridge, standaloneDesktop, actionEngine } = options;
  const sseHub = options.sseHub;
  const quotaGuard = options.quotaGuard ?? noopAiQuotaGuard;
  const activeJobs = new Map<string, ActiveJobRuntime>();
  const activeJobPromises = new Set<Promise<void>>();
  const activeSyncScopes = new Set<string>();
  let persistFailures = 0;
  const recordPersistFailure = (jobId: string, action: string, err: unknown): void => {
    persistFailures += 1;
    const sanitized = sanitizeJobError(err);
    console.error(
      `[workbench-v3-api] ai_job ${jobId} ${action} persist failed: ${sanitized.code} ${sanitized.message}`
    );
  };
  const scopeOccupancyKey = (userId: string, scopeId: string) => `${userId}\0${scopeId}`;

  const drainBackgroundJobs = async (
    timeoutMs = 5_000
  ): Promise<{ pending: number; persistFailures: number }> => {
    for (const runtime of activeJobs.values()) {
      runtime.controller.abort();
      if (runtime.relayTaskId && typeof relayBridge.cancelTask === 'function') {
        try {
          relayBridge.cancelTask(runtime.relayTaskId);
        } catch {
          // ignore cancel errors during drain
        }
      }
    }
    if (activeJobPromises.size === 0) return { pending: 0, persistFailures };
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled([...activeJobPromises]),
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, Math.max(0, timeoutMs));
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { pending: activeJobPromises.size, persistFailures };
  };
  options.onBackgroundJobDrain?.(drainBackgroundJobs);

  // Reap any orphan queued/running jobs left behind by a previous process restart.
  {
    const ts = nowIso();
    db.prepare(
      `UPDATE ai_jobs
       SET status = 'failed', stage = 'failed', detail = '服务已重启，任务已中断，结果待核对，请先查看历史记录',
           error_code = 'heartbeat_timeout', error_message = '服务已重启，任务已中断，结果待核对，请先查看历史记录',
           updated_at = ?, finished_at = ?
       WHERE status IN ('queued', 'running')`
    ).run(ts, ts);
  }

  app.get('/models', (c) => {
    const actor = c.get('actor');
    const channel = resolveChannelView(relayBridge, actor);
    const deployment = resolveChannelDeploymentInfo(localAgentBridge, actor, standaloneDesktop);
    return c.json({
      ok: true,
      source: channel.source,
      configured: channel.configured,
      online: channel.online,
      protocolVersion: channel.protocolVersion,
      features: channel.features,
      agentDisplayName: channel.agentDisplayName,
      localVerified: 'localVerified' in channel ? Boolean(channel.localVerified) : false,
      deploymentMode: deployment.deploymentMode,
      localBridgeAllowed: deployment.localBridgeAllowed,
      localCliAllowed: deployment.localCliAllowed,
      capabilityMode: resolveRelayCapabilityMode(actor),
      canChat: can(actor, 'ai.chat'),
      canHostMemory: channel.features.memory.effective,
      canHostDocs: channel.features.hostDocs.effective,
      catalog: channel.catalog,
      connectedAgent: channel.connectedAgent,
    });
  });

  app.get('/chat', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }
    const scopeId = c.req.query('scopeId') ?? 'global';
    const rows = db
      .prepare(
        `SELECT id, scope_id, role, content, attachments_json, created_at
         FROM chat_messages
         WHERE user_id = ? AND scope_id = ?
         ORDER BY id DESC LIMIT 100`
      )
      .all(actor.userId, scopeId) as Array<{
      id: number;
      scope_id: string;
      role: string;
      content: string;
      attachments_json: string;
      created_at: string;
    }>;

    return c.json({
      ok: true,
      scopeId,
      roundId: rows[0]?.role==='assistant'?`chat_${rows[0].id}`:null,
      messages: rows.reverse().map((r) => ({
        id: r.id,
        scopeId: r.scope_id,
        role: r.role,
        content: sanitizeHistoryMessageForReplay(r.content),
        attachments: stripInternalAttachmentMeta(
          safeJsonParse<Array<Record<string, unknown>>>(r.attachments_json, [])
        ),
        createdAt: r.created_at,
      })),
    });
  });

  async function runChatFlow(input: {
    actor: Actor;
    d: z.infer<typeof ChatPostBodySchema>;
    effectiveModel?: string;
    effectiveReasoning: 'none' | 'low' | 'medium' | 'high';
    attachmentMeta: Array<Record<string, unknown>>;
    reportProgress?: (stage: string, detail: string, round?: number) => void;
    signal?: AbortSignal;
    sessionId?: string;
    onRelayTaskCreated?: (id: string) => void;
    checkCancelled?: () => boolean;
    verifiedQuote?: VerifiedQuote | null;
    onQuotaCommitted?: () => void;
  }) {
    const { actor, d } = input;
    const today = new Date().toISOString().slice(0, 10);
    const isGlobalScope = true; // Tools and screen hydration must never widen isolation via a client scope.

    const globalCtx = buildGlobalAiContext(db, actor, today);
    const hydrated = hydrateUiContext(db, actor, d.uiContext, {
      isGlobalScope,
      todayYmd: today,
      verifiedQuote: input.verifiedQuote ?? null,
    });
    let systemPrompt = buildNaturalChineseSystemPrompt(globalCtx, {
      hydrated,
      allowDirectWrite: can(actor, 'ai.direct_write'),
      enableToolQueries: true,
    });

    const trackedProjectIds = collectHydratedProjectIds(hydrated, new Set<string>());
    const visibleProjectsForGlobal = listVisibleProjects(db, actor, { forGlobalAi: true });
    const visibleIdsForHistory = new Set(visibleProjectsForGlobal.map((p) => p.id));
    if (d.scopeId.startsWith('project:')) {
      const pid = d.scopeId.slice('project:'.length);
      trackedProjectIds.add(pid);
      const proj = visibleProjectsForGlobal.find((p) => p.id === pid);
      if (proj) {
        const projTasks = listVisibleTasks(db, actor, { forGlobalAi: false }).filter(
          (t) => t.project_id === pid
        );
        systemPrompt += `\n当前聚焦项目：${proj.name}（客户：${proj.client || '未填'}，阶段：${proj.stage}，风险：${proj.risk}，未完成任务：${projTasks.filter((t) => t.status !== 'done').length}）。`;
      }
    } else {
      const promptProjects = globalCtx.activeProjects.slice(0, 15);
      for (const p of promptProjects) {
        trackedProjectIds.add(p.id);
      }
      systemPrompt += `\n当前非隔离活跃项目：${JSON.stringify(promptProjects.map((p) => ({ id: p.id, name: p.name, stage: p.stage, nextStep: p.nextStep })))}`;
      if (d.referencedProjectIds.length > 0) {
        const safeProjects = visibleProjectsForGlobal
          .filter((p) => d.referencedProjectIds.includes(p.id))
          .map((p) => ({
            id: p.id,
            name: p.name,
            client: p.client,
            stage: p.stage,
            priority: p.priority,
            risk: p.risk,
            progressSummary: p.progress_summary,
            nextStep: p.next_step,
            dueDate: p.due_date,
          }));
        if (safeProjects.length > 0) {
          for (const p of safeProjects) {
            trackedProjectIds.add(p.id);
          }
          systemPrompt += `\n用户显式引用项目：${JSON.stringify(safeProjects)}`;
        }
      }
    }

    // History replay (sanitized, NO change_batches injected — Iron Rule 19).
    // Filter out any message tied to a project that is no longer visible/allowed.
    const historyRes = loadSanitizedChatHistoryWithSources(
      db,
      actor.userId,
      d.scopeId,
      16,
      visibleIdsForHistory
    );
    const priorHistory = historyRes.messages;
    for (const pid of historyRes.projectIds) {
      trackedProjectIds.add(pid);
    }

    const attachmentTextBlock =
      d.textAttachments.length > 0
        ? `\n\n--- 附带文本材料 ---\n${d.textAttachments.map((a) => `[${a.label}]\n${a.text}`).join('\n\n')}`
        : '';

    const validatedImageUrls = d.images.length > 0 ? d.images : [];
    const userContent: ChatMessageContent =
      validatedImageUrls.length > 0
        ? [
            { type: 'text', text: `${d.message.trim()}${attachmentTextBlock}` },
            ...validatedImageUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
          ]
        : `${d.message.trim()}${attachmentTextBlock}`;

    const messages: RelayChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...priorHistory,
      { role: 'user', content: userContent },
    ];

    const channelView = resolveChannelView(relayBridge, actor);
    const explicitRestricted = d.capabilityMode === 'restricted';
    const canUseHostMemory = !explicitRestricted && channelView.features.memory.effective;
    const canUseHostDocs = !explicitRestricted && channelView.features.hostDocs.effective;
    const effectiveCapability: RelayCapabilityMode =
      !explicitRestricted &&
      resolveRelayCapabilityMode(actor) === 'full' &&
      (canUseHostMemory || canUseHostDocs)
        ? 'work_assist'
        : 'restricted';
    const refreshCurrentActor = (): Actor | null =>
      refreshActorFromDb(db, actor, input.sessionId);
    const pinnedRoute =
      channelView.source === 'remote'
        ? {
            source: 'remote' as const,
            instanceId:
              typeof relayBridge.getActiveInstanceId === 'function'
                ? relayBridge.getActiveInstanceId()
                : undefined,
            capabilityRevision:
              typeof relayBridge.getCapabilityRevision === 'function'
                ? relayBridge.getCapabilityRevision()
                : undefined,
          }
        : channelView.source === 'local'
          ? {
              source: 'local' as const,
              configRevision: channelView.localConfigFingerprint ?? null,
            }
          : undefined;

    input.reportProgress?.('context', '正在读取页面与历史上下文…', 1);
    const loopRes = await runControlledToolLoop({
      db,
      actor,
      relayBridge,
      scopeId: d.scopeId,
      messages,
      isGlobalScope,
      todayYmd: today,
      model: input.effectiveModel,
      reasoning: input.effectiveReasoning,
      requestedCapability: effectiveCapability,
      maxRounds: 4,
      signal: input.signal,
      onProgress: (p) => input.reportProgress?.(p.stage, p.detail, p.round),
      onRelayTaskCreated: input.onRelayTaskCreated,
      queryHint: sanitizeChatHint(d.message),
      projectHint: sanitizeChatHint(d.scopeId),
      refreshActor: refreshCurrentActor,
      checkJobActive: input.checkCancelled ? () => !input.checkCancelled!() : undefined,
      initialHostMemory: canUseHostMemory,
      initialHostDocs: canUseHostDocs,
      trackedProjectIds,
      pinnedRoute,
    });

    if (input.signal?.aborted || input.checkCancelled?.()) throw createJobAbortError();
    const freshAfterLoop = refreshCurrentActor();
    if (!freshAfterLoop || !can(freshAfterLoop, 'ai.chat')) {
      throw new DomainError(403, 'forbidden', '账号状态或权限已变更，本轮结果未写入');
    }
    input.reportProgress?.('generating', '正在整理回复与建议…', loopRes.roundsUsed || 1);

    const hasStructured = Array.isArray(loopRes.structuredSuggestions);
    const withinDepth = (val: unknown, depth = 0): boolean => {
      if (depth > 12) return false;
      if (val === null || typeof val !== 'object') return true;
      if (Array.isArray(val)) return val.every((x) => withinDepth(x, depth + 1));
      return Object.values(val as Record<string, unknown>).every((x) => withinDepth(x, depth + 1));
    };
    let cleanReply: string;
    let suggestions: SuggestionDraft[];
    let parseSkippedCount = 0;
    let suggestionNotice: string | null = null;
    if (hasStructured) {
      cleanReply = loopRes.finalReply.trim();
      const rawArr = loopRes.structuredSuggestions!;
      parseSkippedCount = rawArr.length > 50 ? rawArr.length - 50 : 0;
      const drafts: SuggestionDraft[] = [];
      for (const rawItem of rawArr.slice(0, 50)) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem) || !withinDepth(rawItem)) {
          parseSkippedCount += 1;
          continue;
        }
        const obj = rawItem as unknown as Record<string, unknown>;
        const actionName = String(obj.actionName ?? obj.action_name ?? obj.targetAction ?? obj.action ?? '').trim();
        if (!actionName || !obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
          parseSkippedCount += 1;
          continue;
        }
        const intent = normalizeSuggestionIntent(obj.intent);
        const payloadObj = obj.payload as Record<string, unknown>;
        drafts.push({
          actionName,
          projectId: typeof payloadObj.projectId === 'string' ? payloadObj.projectId : typeof obj.projectId === 'string' ? obj.projectId : null,
          payload: payloadObj,
          summaryZh: typeof obj.summaryZh === 'string' ? obj.summaryZh : undefined,
          ...(intent ? { intent } : {}),
        });
      }
      suggestions = drafts;
      suggestionNotice = parseSkippedCount > 0 ? `有 ${parseSkippedCount} 条结构化建议格式无效，已跳过。` : null;
    } else {
      const parsedFromText = extractSuggestionsFromReply(loopRes.finalReply);
      cleanReply = parsedFromText.cleanReply;
      suggestions = parsedFromText.suggestions;
      parseSkippedCount = parsedFromText.parseSkippedCount;
      suggestionNotice = parsedFromText.suggestionNotice;
    }
    const replyText = cleanReply || '已检查本轮建议。';

    const userTs = nowIso();
    const storedUserText = sanitizeHistoryMessageForReplay(d.message.trim() || '[发送了图片/附件]');
    const replyTs = nowIso();
    const inserted = withImmediateTransaction(db, () => {
      if (input.signal?.aborted || input.checkCancelled?.()) throw createJobAbortError();
      const txActor = refreshCurrentActor();
      if (!txActor || !can(txActor, 'ai.chat')) {
        throw new DomainError(403, 'forbidden', '账号状态或权限已变更，本轮结果未写入');
      }
      if (
        (canUseHostMemory && !can(txActor, 'ai.host_memory')) ||
        (canUseHostDocs && !can(txActor, 'ai.host_docs'))
      ) {
        throw new DomainError(403, 'forbidden', '宿主能力授权已变更，本轮结果未写入');
      }
      const txAllowedModels = Array.isArray(txActor.aiPolicy?.allowedModels)
        ? txActor.aiPolicy.allowedModels.map((m: string) => String(m).trim()).filter(Boolean)
        : [];
      if (txAllowedModels.length > 0 && input.effectiveModel && !txAllowedModels.includes(input.effectiveModel)) {
        throw new DomainError(403, 'model_not_allowed', '模型权限已变更，本轮结果未写入');
      }
      if (trackedProjectIds.size > 0) {
        const visibleIds = new Set(
          listVisibleProjects(db, txActor, { forGlobalAi: true }).map((p) => p.id)
        );
        for (const pid of trackedProjectIds) {
          if (!visibleIds.has(pid)) {
            throw new DomainError(403, 'forbidden', '项目可见性已变更，本轮结果未写入');
          }
        }
      }
      const sourceMeta: Array<Record<string, unknown>> = [
        { kind: CHAT_SOURCE_PROJECTS_KIND, projectIds: [...trackedProjectIds] },
      ];
      const userRun = db
        .prepare(
          `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
           VALUES (?, ?, 'user', ?, ?, ?)`
        )
        .run(
          txActor.userId,
          d.scopeId,
          storedUserText,
          JSON.stringify([...input.attachmentMeta, ...sourceMeta]),
          userTs
        );
      const assistantRun = db
        .prepare(
          `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
           VALUES (?, ?, 'assistant', ?, ?, ?)`
        )
        .run(txActor.userId, d.scopeId, replyText, JSON.stringify(sourceMeta), replyTs);
      return {
        userMessageId: Number(userRun.lastInsertRowid),
        assistantMessageId: Number(assistantRun.lastInsertRowid),
      };
    });
    input.onQuotaCommitted?.();
    const assistantMessage = { lastInsertRowid: inserted.assistantMessageId };

    // Privacy filter & dedupe for AI-proposed suggestions using tightened live actor
    const safeSuggestions = filterAndDedupeAiSuggestions(db, freshAfterLoop, suggestions, {
      isGlobalScope,
    });
    const scopeProjectId = d.scopeId.startsWith('project:') ? d.scopeId.slice('project:'.length) : null;
    const isTaskInScope = (tid: unknown): boolean => {
      if (!scopeProjectId) return true;
      if (typeof tid !== 'string' || !tid) return false;
      const t = db
        .prepare('SELECT project_id FROM tasks WHERE id = ?')
        .get(tid) as { project_id: string | null } | undefined;
      return Boolean(t && (t.project_id === null || t.project_id === scopeProjectId));
    };
    const isSuggestionInsideProjectScope = (s: SuggestionDraft): boolean => {
      if (!scopeProjectId) return true;
      const norm = normalizeSuggestion({
        actionName: s.actionName,
        projectId: s.projectId,
        payload: s.payload,
        suggestionYmd: today,
        refineTitle: false,
      });
      if (!norm.ok) return false;
      if (norm.projectId && norm.projectId !== scopeProjectId) return false;
      const np = norm.payload;
      if (typeof np.projectId === 'string' && np.projectId && np.projectId !== scopeProjectId) {
        return false;
      }
      const targetId = typeof np.id === 'string' && np.id ? np.id : '';
      if (norm.actionName.startsWith('project.') && norm.actionName !== 'project.create') {
        if (!targetId || targetId !== scopeProjectId) return false;
      }
      if (norm.actionName === 'doc.save') {
        if (typeof np.projectId === 'string' && np.projectId && np.projectId !== scopeProjectId) {
          return false;
        }
      }
      if (norm.actionName.startsWith('task.') && norm.actionName !== 'task.create') {
        const list = Array.isArray(np.taskIds)
          ? np.taskIds
          : norm.multiTaskIds
            ? norm.multiTaskIds
            : Array.isArray(s.payload?.taskIds)
              ? s.payload.taskIds
              : null;
        if (list && list.length > 0) {
          for (const tid of list) {
            if (!isTaskInScope(tid)) return false;
          }
        } else if (targetId) {
          if (!isTaskInScope(targetId)) return false;
        }
      }
      if (norm.actionName.startsWith('event.') && norm.actionName !== 'event.create' && targetId) {
        const e = db
          .prepare('SELECT project_id FROM events WHERE id = ?')
          .get(targetId) as { project_id: string | null } | undefined;
        if (!e || (e.project_id !== null && e.project_id !== scopeProjectId)) return false;
      }
      if (norm.actionName.startsWith('note.') && norm.actionName !== 'note.create' && targetId) {
        const n = db
          .prepare('SELECT project_id FROM notes WHERE id = ?')
          .get(targetId) as { project_id: string | null } | undefined;
        if (!n || (n.project_id !== null && n.project_id !== scopeProjectId)) return false;
      }
      if (norm.actionName === 'shutdown.commit') {
        for (const key of ['taskDispositions', 'tomorrowBlocks'] as const) {
          const items = np[key];
          if (Array.isArray(items)) {
            for (const item of items) {
              if (!item || typeof item !== 'object') return false;
              if (!isTaskInScope((item as Record<string, unknown>).taskId)) return false;
            }
          }
        }
        if (Array.isArray(np.tomorrowTop3Ids)) {
          for (const tid of np.tomorrowTop3Ids) {
            if (!isTaskInScope(tid)) return false;
          }
        }
        if (Array.isArray(np.progressNotes)) {
          for (const note of np.progressNotes) {
            if (!note || typeof note !== 'object') return false;
            const pid = (note as Record<string, unknown>).projectId;
            if (typeof pid === 'string' && pid && pid !== scopeProjectId) return false;
          }
        }
      }
      return true;
    };
    const scopedSuggestions = safeSuggestions.filter((s) => {
      if (!isSuggestionInsideProjectScope(s)) {
        console.warn('[ai/chat] skipped cross-project suggestion in project scope:', s.actionName);
        return false;
      }
      return true;
    });
    const createdSuggestions: unknown[] = [];
    const appliedReceipts: Array<{
      batchId?: string;
      actionName: string;
      summaryZh: string;
      data: unknown;
    }> = [];
    const roundId = `chat_${assistantMessage.lastInsertRowid}`;
    for (const s of scopedSuggestions) {
      if (input.signal?.aborted || input.checkCancelled?.()) throw createJobAbortError();
      const liveActor = refreshCurrentActor();
      if (!liveActor || !can(liveActor, 'ai.chat')) {
        break;
      }
      const canDirectApply =
        d.allowDirectApply === true &&
        can(liveActor, 'ai.direct_write') &&
        s.intent === 'explicit_command' &&
        !isDestructiveOrSensitiveChatAction(s.actionName) &&
        (!s.projectId || s.projectId===s.payload.projectId) && Boolean(ACTION_CONTRACTS[s.actionName]);
      if (canDirectApply) {
        try {
          const res = actionEngine.execute({
            actionName: s.actionName,
            aiDirect:true,
            actor: liveActor,
            via: 'web',
            payload: s.payload,
          });
          appliedReceipts.push({
            batchId: res.batchId,
            actionName: s.actionName,
            summaryZh: s.summaryZh ?? s.actionName,
            data: res.data,
          });
          continue;
        } catch {
          // Gracefully fall back to pending inbox suggestion when direct write fails
        }
      }
      try {
        const res = actionEngine.execute({
          actionName: 'inbox.propose',
          actor: liveActor,
          via: 'web',
          trustedSource: { via: 'ai_chat', scopeId: d.scopeId, roundId, order: suggestions.findIndex(x=>x.payload===s.payload) },
          payload: {
            projectId: s.projectId ?? null,
            targetAction: s.actionName,
            payload: s.payload,
            summaryZh: s.summaryZh ?? '',
          },
        });
        createdSuggestions.push(res.data.suggestion);
      } catch (err) {
        console.warn('[ai/chat] skipped invalid suggestion:', s.actionName, err instanceof Error ? err.message : err);
      }
    }

    return {
      reply: replyText,
      createdAt: replyTs,
      roundId,
      messageId: inserted.assistantMessageId,
      userMessageId: inserted.userMessageId,
      suggestions: createdSuggestions,
      skippedCount:
        parseSkippedCount +
        (suggestions.length - createdSuggestions.length - appliedReceipts.length),
      ...(suggestionNotice ? { suggestionNotice } : {}),
      appliedReceipts,
      toolTrace: loopRes.toolTrace,
      roundsUsed: loopRes.roundsUsed,
      circuitBroken: loopRes.circuitBroken,
    };
  }

  async function runAsyncChatJob(params: {
    jobId: string;
    actor: Actor;
    d: z.infer<typeof ChatPostBodySchema>;
    effectiveModel?: string;
    effectiveReasoning: 'none' | 'low' | 'medium' | 'high';
    attachmentMeta: Array<Record<string, unknown>>;
    startedAt: string;
    sessionId?: string;
    runtime: ActiveJobRuntime;
  }): Promise<void> {
    const { jobId, actor, d, runtime, startedAt } = params;
    const reportProgress = (stage: string, detail: string, roundValue?: number): void => {
      if (runtime.controller.signal.aborted) return;
      const row = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as
        | { status: string }
        | undefined;
      if (!row || (row.status !== 'queued' && row.status !== 'running')) return;
      const cleanStage = normalizeRelayStage(stage);
      const cleanDetail = (detail || '').slice(0, 500);
      const roundNo = Math.max(1, Math.floor(roundValue || 1));
      const ts = nowIso();
      db.prepare(
        `UPDATE ai_jobs
         SET status = 'running', stage = ?, detail = ?, round = ?, updated_at = ?, last_heartbeat_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`
      ).run(cleanStage, cleanDetail, roundNo, ts, Date.now(), jobId);
      const startMs = Date.parse(startedAt);
      sseHub?.broadcastToUsers([actor.userId], {
        type: 'ai.job_progress',
        jobId,
        scopeId: d.scopeId,
        status: 'running',
        stage: cleanStage,
        detail: cleanDetail,
        round: roundNo,
        elapsedMs: Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0,
        timestamp: ts,
      });
    };

    try {
      if (asyncDispatchGateForTest) {
        await asyncDispatchGateForTest(jobId);
      }
      if (runtime.controller.signal.aborted) throw createJobAbortError();
      const failAsyncJobNeutral = (code: string, message: string): void => {
        const ts = nowIso();
        const failed = db
          .prepare(
            `UPDATE ai_jobs
             SET status = 'failed', stage = 'failed', detail = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = ?
             WHERE id = ? AND status IN ('queued', 'running')`
          )
          .run(message, code, message, ts, ts, jobId);
        if (failed.changes > 0) {
          sseHub?.broadcastToUsers([actor.userId], {
            type: 'ai.job_failed', jobId, scopeId: d.scopeId, errorCode: code, errorMessage: message, timestamp: ts,
          });
        }
      };
      // 异步派发前复核：严禁回退旧主体；刷新成功后依次重验聊天权限、目标作用域与划词来源。
      let dispatchActor: Actor | null = null;
      try {
        dispatchActor = refreshActorFromDb(db, actor, params.sessionId);
      } catch {
        dispatchActor = null;
      }
      if (!dispatchActor || !can(dispatchActor, 'ai.chat')) {
        failAsyncJobNeutral('forbidden', '账号状态或 AI 权限已变更');
        return;
      }
      if (
        d.scopeId.startsWith('project:') &&
        !listVisibleProjects(db, dispatchActor, { forGlobalAi: true }).some(
          (p) => p.id === d.scopeId.slice('project:'.length)
        )
      ) {
        failAsyncJobNeutral('forbidden', '当前项目不可用于助手会话');
        return;
      }
      const recheck = resolveQuoteGuard(db, dispatchActor, d.uiContext);
      if (recheck.action === 'isolated') {
        finishAsyncIsolatedQuote({ jobId, actorId: dispatchActor.userId, scopeId: d.scopeId, notice: recheck.notice });
        return;
      }
      if (recheck.action === 'neutral') {
        failAsyncJobNeutral(recheck.code, recheck.message);
        return;
      }
      const verifiedQuote = recheck.action === 'allow' ? recheck.verified : null;
      reportProgress('dispatch', '已派发至个人 Agent…', 1);
      const result = await runChatFlow({
        actor: dispatchActor,
        d,
        effectiveModel: params.effectiveModel,
        effectiveReasoning: params.effectiveReasoning,
        attachmentMeta: params.attachmentMeta,
        reportProgress,
        signal: runtime.controller.signal,
        sessionId: params.sessionId,
        verifiedQuote,
        onRelayTaskCreated: (id) => {
          runtime.relayTaskId = id;
        },
        checkCancelled: () => {
          if (runtime.controller.signal.aborted) return true;
          const row = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as
            | { status: string }
            | undefined;
          return !row || (row.status !== 'queued' && row.status !== 'running');
        },
      });
      if (runtime.controller.signal.aborted) throw createJobAbortError();
      const current = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as
        | { status: string }
        | undefined;
      if (!current || (current.status !== 'queued' && current.status !== 'running')) {
        throw createJobAbortError();
      }
      const ts = nowIso();
      const resultJson = JSON.stringify({
        reply: result.reply,
        createdAt: result.createdAt,
        roundId: result.roundId,
        messageId: result.messageId,
        suggestions: result.suggestions,
        appliedReceipts: result.appliedReceipts,
        toolTrace: result.toolTrace,
        skippedCount: result.skippedCount,
        ...(result.suggestionNotice ? { suggestionNotice: result.suggestionNotice } : {}),
        roundsUsed: result.roundsUsed,
        circuitBroken: result.circuitBroken,
      });
      const completeRun = db.prepare(
        `UPDATE ai_jobs
         SET status = 'completed', stage = 'done', detail = '已完成', round = ?,
             user_message_id = ?, assistant_message_id = ?, result_json = ?,
             error_code = '', error_message = '', updated_at = ?, finished_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`
      ).run(
        result.roundsUsed || 1,
        result.userMessageId ?? null,
        result.messageId ?? null,
        resultJson,
        ts,
        ts,
        jobId
      );
      if (completeRun.changes === 0) return;
      sseHub?.broadcastToUsers([actor.userId], {
        type: 'ai.job_done',
        jobId,
        scopeId: d.scopeId,
        reply: result.reply,
        createdAt: result.createdAt,
        roundId: result.roundId,
        messageId: result.messageId,
        suggestions: result.suggestions,
        appliedReceipts: result.appliedReceipts,
        toolTrace: result.toolTrace,
        skippedCount: result.skippedCount,
        ...(result.suggestionNotice ? { suggestionNotice: result.suggestionNotice } : {}),
        timestamp: ts,
      });
    } catch (err) {
      const current = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as
        | { status: string; scope_id: string }
        | undefined;
      const aborted =
        (err instanceof Error && err.name === 'AbortError') ||
        runtime.controller.signal.aborted ||
        current?.status === 'cancelled';
      const ts = nowIso();
      if (aborted) {
        let shouldBroadcastCancel = current?.status === 'cancelled';
        if (current && current.status !== 'cancelled') {
          const cancelRun = db.prepare(
            `UPDATE ai_jobs
             SET status = 'cancelled', stage = 'cancelled', detail = '已手动停止',
                 cancel_requested = 1, updated_at = ?, finished_at = ?
             WHERE id = ? AND status IN ('queued', 'running')`
          ).run(ts, ts, jobId);
          shouldBroadcastCancel = cancelRun.changes > 0;
          if (!shouldBroadcastCancel) {
            const latest = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(jobId) as
              | { status: string }
              | undefined;
            if (latest?.status !== 'cancelled') return;
            shouldBroadcastCancel = true;
          }
        }
        if (shouldBroadcastCancel && !runtime.cancelledBroadcast) {
          runtime.cancelledBroadcast = true;
          sseHub?.broadcastToUsers([actor.userId], {
            type: 'ai.job_cancelled',
            jobId,
            scopeId: d.scopeId,
            timestamp: ts,
          });
        }
      } else {
        const sanitized = sanitizeJobError(err);
        const failRun = db.prepare(
          `UPDATE ai_jobs
           SET status = 'failed', stage = 'failed', detail = ?,
               error_code = ?, error_message = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status IN ('queued', 'running')`
        ).run(sanitized.message, sanitized.code, sanitized.message, ts, ts, jobId);
        if (failRun.changes === 0) return;
        sseHub?.broadcastToUsers([actor.userId], {
          type: 'ai.job_failed',
          jobId,
          scopeId: d.scopeId,
          errorCode: sanitized.code,
          errorMessage: sanitized.message,
          timestamp: ts,
        });
      }
    } finally {
      activeJobs.delete(jobId);
    }
  }

  // 隔离来源保护分支：只允许固定回复与必要状态落盘，绝不写选文/提问/附件名与内容。
  function writeIsolatedQuoteNotice(actorId: string, scopeId: string, notice: string) {
    const ts = nowIso();
    const run = db
      .prepare(
        `INSERT INTO chat_messages (user_id, scope_id, role, content, attachments_json, created_at)
         VALUES (?, ?, 'assistant', ?, '[]', ?)`
      )
      .run(actorId, scopeId, notice, ts);
    const messageId = Number(run.lastInsertRowid);
    return { ts, messageId, roundId: `chat_${messageId}` };
  }

  function isolatedJobResultJson(notice: string, createdAt: string, roundId: string, messageId: number): string {
    return JSON.stringify({
      reply: notice, createdAt, roundId, messageId, suggestions: [], appliedReceipts: [], toolTrace: [],
      skippedCount: 0, shortCircuited: true, roundsUsed: 1, circuitBroken: false,
    });
  }

  function broadcastIsolatedJobDone(input: {
    actorId: string; jobId: string; scopeId: string; notice: string; createdAt: string; roundId: string; messageId: number;
  }) {
    sseHub?.broadcastToUsers([input.actorId], {
      type: 'ai.job_done', jobId: input.jobId, scopeId: input.scopeId, reply: input.notice,
      createdAt: input.createdAt, roundId: input.roundId, messageId: input.messageId,
      suggestions: [], appliedReceipts: [], toolTrace: [], skippedCount: 0, timestamp: input.createdAt,
    });
  }

  function insertCompletedIsolatedJob(input: {
    jobId: string; actorId: string; scopeId: string; notice: string; createdAt: string; roundId: string; messageId: number;
  }) {
    db.prepare(
      `INSERT INTO ai_jobs (
         id, user_id, scope_id, kind, status, stage, detail, round,
         user_message_id, assistant_message_id, result_json, error_code, error_message,
         cancel_requested, last_heartbeat_at, started_at, updated_at, finished_at
       ) VALUES (?, ?, ?, 'chat', 'completed', 'done', '已完成', 1, NULL, ?, ?, '', '', 0, ?, ?, ?, ?)`
    ).run(
      input.jobId, input.actorId, input.scopeId, input.messageId,
      isolatedJobResultJson(input.notice, input.createdAt, input.roundId, input.messageId),
      Date.now(), input.createdAt, input.createdAt, input.createdAt
    );
    broadcastIsolatedJobDone(input);
  }

  function finishAsyncIsolatedQuote(input: { jobId: string; actorId: string; scopeId: string; notice: string }) {
    const notice = writeIsolatedQuoteNotice(input.actorId, input.scopeId, input.notice);
    const ts = nowIso();
    const updated = db
      .prepare(
        `UPDATE ai_jobs
         SET status = 'completed', stage = 'done', detail = ?, round = 1,
             assistant_message_id = ?, result_json = ?, error_code = '', error_message = '',
             updated_at = ?, finished_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`
      )
      .run(
        input.notice, notice.messageId,
        isolatedJobResultJson(input.notice, notice.ts, notice.roundId, notice.messageId),
        ts, ts, input.jobId
      );
    if (updated.changes === 0) return;
    broadcastIsolatedJobDone({
      actorId: input.actorId, jobId: input.jobId, scopeId: input.scopeId, notice: input.notice,
      createdAt: notice.ts, roundId: notice.roundId, messageId: notice.messageId,
    });
  }

  async function handleChatPost(c: Context<AuthEnv>, forceAsync: boolean) {
    const actor = c.get('actor');
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }

    const raw = await c.req.json().catch(() => null);
    const liveActorAfterBody = refreshActorFromDb(db, actor, c.get('sessionId'));
    if (!liveActorAfterBody || !can(liveActorAfterBody, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: '账号状态或 AI 权限已变更' }, 403);
    }
    const parsed = ChatPostBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }

    const d = parsed.data;
    if (!d.message.trim() && d.images.length === 0 && d.textAttachments.length === 0) {
      return c.json({ ok: false, code: 'validation_error', error: '请输入内容或添加附件' }, 400);
    }

    // 划词来源守卫：带选文请求严格先验目标作用域，再验来源；保护分支在附件、配额、通道与派发前结束。
    const hasSelectedQuote =
      typeof d.uiContext?.selectedQuote === 'string' && d.uiContext.selectedQuote.trim().length > 0;
    if (hasSelectedQuote && d.scopeId.startsWith('project:')) {
      const scopePid = d.scopeId.slice('project:'.length);
      if (!listVisibleProjects(db, liveActorAfterBody, { forGlobalAi: true }).some((p) => p.id === scopePid)) {
        return c.json({ ok: false, error: '当前项目不可用于助手会话' }, 403);
      }
    }
    const quoteGuard = hasSelectedQuote
      ? resolveQuoteGuard(db, liveActorAfterBody, d.uiContext)
      : ({ action: 'none' } as const);
    if (quoteGuard.action !== 'none') {
      if (quoteGuard.action === 'neutral') {
        return c.json({ ok: false, code: quoteGuard.code, error: quoteGuard.message }, 422);
      }
      if (quoteGuard.action === 'isolated') {
        const notice = writeIsolatedQuoteNotice(liveActorAfterBody.userId, d.scopeId, quoteGuard.notice);
        if (forceAsync || d.async === true) {
          const jobId = generateId('job');
          const startedAt = nowIso();
          insertCompletedIsolatedJob({
            jobId, actorId: liveActorAfterBody.userId, scopeId: d.scopeId, notice: quoteGuard.notice,
            createdAt: notice.ts, roundId: notice.roundId, messageId: notice.messageId,
          });
          return c.json(
            { ok: true, jobId, status: 'completed', scopeId: d.scopeId, stage: 'done', detail: quoteGuard.notice, startedAt, shortCircuited: true },
            202
          );
        }
        return c.json({
          ok: true, reply: quoteGuard.notice, createdAt: notice.ts, roundId: notice.roundId, messageId: notice.messageId,
          suggestions: [], skippedCount: 0, appliedReceipts: [], toolTrace: [], roundsUsed: 1, circuitBroken: false, shortCircuited: true,
        });
      }
    }
    const verifiedQuote = quoteGuard.action === 'allow' ? quoteGuard.verified : null;

    let validatedImageUrls: string[] = [];
    let attachmentMeta: Array<Record<string, unknown>> = [];
    try {
      const checked = validateAndSummarizeAttachments(d.images, d.textAttachments);
      validatedImageUrls = checked.validatedImageUrls;
      attachmentMeta = checked.attachmentMeta as unknown as Array<Record<string, unknown>>;
    } catch (err) {
      if (err instanceof DomainError) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      throw err;
    }
    d.images = validatedImageUrls;

    const aiSettings = resolveAiSettingsView(db, liveActorAfterBody.userId, relayBridge, liveActorAfterBody);
    const explicitModel = typeof d.model === 'string' ? d.model.trim() : '';
    const effectiveModel = explicitModel || aiSettings.effective.chatModel || undefined;
    const rawSettingReasoning = aiSettings.effective.chatReasoning;
    const validSettingReasoning =
      rawSettingReasoning === 'none' ||
      rawSettingReasoning === 'low' ||
      rawSettingReasoning === 'medium' ||
      rawSettingReasoning === 'high'
        ? rawSettingReasoning
        : undefined;
    const effectiveReasoning = d.reasoning ?? validSettingReasoning ?? 'low';

    const allowedModels = Array.isArray(liveActorAfterBody.aiPolicy?.allowedModels)
      ? liveActorAfterBody.aiPolicy.allowedModels.map((m: string) => String(m).trim()).filter(Boolean)
      : [];
    if (allowedModels.length > 0 && (!effectiveModel || !allowedModels.includes(effectiveModel))) {
      return c.json(
        { ok: false, code: 'model_not_allowed', error: '当前账号无权使用所选模型' },
        403
      );
    }

    const quota = await quotaGuard.check(actor, { scopeId: d.scopeId, model: effectiveModel });
    if (!quota.allowed) {
      return c.json(
        {
          ok: false,
          code: 'quota_exceeded',
          error: quota.reason ?? 'AI 使用额度已达上限',
        },
        429
      );
    }
    try {

    if (!relayCanAttempt(relayBridge, actor)) {
      return c.json(
        {
          ok: false,
          code: 'channel_offline',
          error: '个人 Agent 通道当前离线，未写入历史记录，恢复后可重试。',
        },
        503
      );
    }

    if (
      d.scopeId.startsWith('project:') &&
      !listVisibleProjects(db, actor, { forGlobalAi: true }).some(
        (p) => p.id === d.scopeId.slice('project:'.length)
      )
    ) {
      return c.json({ ok: false, error: '当前项目不可用于助手会话' }, 403);
    }

    const occupancyKey = scopeOccupancyKey(actor.userId, d.scopeId);
    if (activeSyncScopes.has(occupancyKey)) {
      return c.json(
        {
          ok: false,
          code: 'job_already_running',
          error: '当前会话已有进行中的任务，请先停止或等待完成',
        },
        409
      );
    }

    if (forceAsync || d.async === true) {
      const existing = db
        .prepare(
          `SELECT * FROM ai_jobs
           WHERE user_id = ? AND scope_id = ? AND status IN ('queued', 'running')
           ORDER BY started_at DESC LIMIT 1`
        )
        .get(actor.userId, d.scopeId) as DbAiJobRow | undefined;
      if (existing) {
        if (!activeJobs.has(existing.id)) {
          const ts = nowIso();
          db.prepare(
            `UPDATE ai_jobs
             SET status = 'failed', stage = 'failed', detail = '任务已中断，结果待核对，请先查看历史记录',
                 error_code = 'heartbeat_timeout', error_message = '任务已中断，结果待核对，请先查看历史记录',
                 updated_at = ?, finished_at = ?
             WHERE id = ? AND status IN ('queued', 'running')`
          ).run(ts, ts, existing.id);
        } else {
          return c.json(
            {
              ok: false,
              code: 'job_already_running',
              error: '当前会话已有进行中的任务，请先停止或等待完成',
              job: mapAiJobPublicView(existing, activeJobs.get(existing.id)),
            },
            409
          );
        }
      }
      if (options.isDraining?.()) {
        return c.json(
          { ok: false, code: 'server_draining', error: '服务正在关停中，暂不接收新任务' },
          503
        );
      }
      const jobId = generateId('job');
      const startedAt = nowIso();
      const initialDetail = '正在排队等待个人 Agent…';
      const userPreview = sanitizeChatHint(d.message.trim() || '[发送了图片/附件]');
      db.prepare(
        `INSERT INTO ai_jobs (
           id, user_id, scope_id, kind, status, stage, detail, round,
           result_json, error_code, error_message, cancel_requested,
           last_heartbeat_at, started_at, updated_at, finished_at
         ) VALUES (?, ?, ?, 'chat', 'queued', 'queued', ?, 1, NULL, '', '', 0, ?, ?, ?, NULL)`
      ).run(jobId, actor.userId, d.scopeId, initialDetail, Date.now(), startedAt, startedAt);
      quota.release?.();
      const runtime: ActiveJobRuntime = {
        controller: new AbortController(),
        relayTaskId: null,
        userPreview,
        cancelledBroadcast: false,
      };
      activeJobs.set(jobId, runtime);
      const jobPromise = runAsyncChatJob({
        jobId,
        actor: liveActorAfterBody,
        d,
        effectiveModel,
        effectiveReasoning,
        attachmentMeta,
        startedAt,
        sessionId: c.get('sessionId'),
        runtime,
      })
        .catch((err) => {
          // Unexpected errors are handled inside runAsyncChatJob; record and prevent unhandledRejection.
          recordPersistFailure(jobId, 'unhandled', err);
        })
        .finally(() => {
          activeJobPromises.delete(jobPromise);
        });
      activeJobPromises.add(jobPromise);
      return c.json(
        {
          ok: true,
          jobId,
          status: 'queued',
          scopeId: d.scopeId,
          stage: 'queued',
          detail: initialDetail,
          startedAt,
        },
        202
      );
    }

    const existingAsyncForSync = db
      .prepare(
        `SELECT id FROM ai_jobs
         WHERE user_id = ? AND scope_id = ? AND status IN ('queued', 'running')
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(actor.userId, d.scopeId) as { id: string } | undefined;
    if (existingAsyncForSync && activeJobs.has(existingAsyncForSync.id)) {
      return c.json(
        {
          ok: false,
          code: 'job_already_running',
          error: '当前会话已有进行中的任务，请先停止或等待完成',
        },
        409
      );
    }

    activeSyncScopes.add(occupancyKey);
    try {
      const result = await runChatFlow({
        actor: liveActorAfterBody,
        d,
        effectiveModel,
        effectiveReasoning,
        attachmentMeta,
        signal: c.req.raw.signal,
        sessionId: c.get('sessionId'),
        verifiedQuote,
        onQuotaCommitted: quota.release,
      });
      return c.json({
        ok: true,
        reply: result.reply,
        createdAt: result.createdAt,
        roundId: result.roundId,
        messageId: result.messageId,
        suggestions: result.suggestions,
        skippedCount: result.skippedCount,
        ...(result.suggestionNotice ? { suggestionNotice: result.suggestionNotice } : {}),
        appliedReceipts: result.appliedReceipts,
        toolTrace: result.toolTrace,
        roundsUsed: result.roundsUsed,
        circuitBroken: result.circuitBroken,
      });
    } catch (err) {
      if (err instanceof DomainError && err.status < 500) {
        return c.json({ ok: false, code: err.code, error: err.message }, err.status as 400);
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return c.json({ ok: false, code: 'cancelled', error: '请求已取消' }, 499 as 400);
      }
      const rawMsg = err instanceof Error ? err.message : 'AI 响应失败';
      const msg = sanitizeUpstreamErrorText(rawMsg) || 'AI 响应失败';
      return c.json({ ok: false, code: 'ai_failed', error: msg }, 502);
    } finally {
      activeSyncScopes.delete(occupancyKey);
    }
    } finally {
      quota.release?.();
    }
  }

  app.post('/chat', async (c) => handleChatPost(c, false));
  app.post('/jobs', async (c) => handleChatPost(c, true));

  app.get('/jobs/active', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }
    const scopeId = c.req.query('scopeId') ?? 'global';
    const row = db
      .prepare(
        `SELECT * FROM ai_jobs
         WHERE user_id = ? AND scope_id = ? AND status IN ('queued', 'running')
         ORDER BY started_at DESC LIMIT 1`
      )
      .get(actor.userId, scopeId) as DbAiJobRow | undefined;
    if (!row) return c.json({ ok: true, job: null });
    if (!activeJobs.has(row.id)) {
      const ts = nowIso();
      db.prepare(
        `UPDATE ai_jobs
         SET status = 'failed', stage = 'failed', detail = '任务已中断，结果待核对，请先查看历史记录',
             error_code = 'heartbeat_timeout', error_message = '任务已中断，结果待核对，请先查看历史记录',
             updated_at = ?, finished_at = ?
         WHERE id = ? AND status IN ('queued', 'running')`
      ).run(ts, ts, row.id);
      return c.json({ ok: true, job: null });
    }
    return c.json({ ok: true, job: mapAiJobPublicView(row, activeJobs.get(row.id)) });
  });

  app.get('/jobs/:id', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }
    const id = c.req.param('id');
    const row = db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id) as DbAiJobRow | undefined;
    if (!row || row.user_id !== actor.userId) {
      return c.json({ ok: false, code: 'not_found', error: '任务不存在' }, 404);
    }
    return c.json({ ok: true, job: mapAiJobPublicView(row, activeJobs.get(row.id)) });
  });

  app.post('/jobs/:id/cancel', (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'ai.chat')) {
      return c.json({ ok: false, code: 'forbidden', error: 'AI chat permission disabled' }, 403);
    }
    const id = c.req.param('id');
    const row = db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id) as DbAiJobRow | undefined;
    if (!row || row.user_id !== actor.userId) {
      return c.json({ ok: false, code: 'not_found', error: '任务不存在' }, 404);
    }
    if (row.status === 'cancelled') {
      return c.json({ ok: true, jobId: id, status: 'cancelled' });
    }
    if (row.status === 'completed' || row.status === 'failed') {
      return c.json(
        { ok: false, code: 'job_already_finished', error: '任务已结束，无法停止', status: row.status },
        409
      );
    }
    const ts = nowIso();
    const cancelRun = db.prepare(
      `UPDATE ai_jobs
       SET cancel_requested = 1, status = 'cancelled', stage = 'cancelled',
           detail = '已手动停止', updated_at = ?, finished_at = ?
       WHERE id = ? AND status IN ('queued', 'running')`
    ).run(ts, ts, id);
    if (cancelRun.changes === 0) {
      const latest = db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(id) as
        | { status: string }
        | undefined;
      if (latest?.status === 'cancelled') {
        return c.json({ ok: true, jobId: id, status: 'cancelled' });
      }
      return c.json(
        {
          ok: false,
          code: 'job_already_finished',
          error: '任务已结束，无法停止',
          status: latest?.status ?? 'unknown',
        },
        409
      );
    }
    const runtime = activeJobs.get(id);
    if (runtime) {
      runtime.cancelledBroadcast = true;
      if (runtime.relayTaskId) {
        try {
          relayBridge.cancelTask(runtime.relayTaskId);
        } catch {
          // relay bridge doubles may not implement cancelTask
        }
      }
      runtime.controller.abort();
    }
    sseHub?.broadcastToUsers([actor.userId], {
      type: 'ai.job_cancelled',
      jobId: id,
      scopeId: row.scope_id,
      timestamp: ts,
    });
    return c.json({ ok: true, jobId: id, status: 'cancelled' });
  });

  type AssistVia = 'top3_fill' | 'smart_schedule';
  const listExistingPendingAssist = (actor: Actor, via: AssistVia) => {
    const rows = db
      .prepare(
        `SELECT id, action_name, project_id, payload_json, source_json, summary_zh, created_at
         FROM inbox_suggestions
         WHERE user_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 200`
      )
      .all(actor.userId) as Array<{
      id: string;
      action_name: string;
      project_id: string | null;
      payload_json: string;
      source_json: string;
      summary_zh: string;
      created_at: string;
    }>;
    const valid: Array<{ id: string; roundId: string | null; actionName: string }> = [];
    for (const row of rows) {
      const src = safeJsonParse<Record<string, unknown>>(row.source_json, {});
      if (!src || typeof src !== 'object') continue;
      if (src.via !== via) continue;
      if (src.legacyV2 || src.legacyIndex != null) continue;
      if (typeof src.invalidReasonZh === 'string' && src.invalidReasonZh.trim()) continue;
      if (
        !isPendingSuggestionActionable(db, actor, {
          action_name: row.action_name,
          project_id: row.project_id,
          payload_json: row.payload_json,
          source_json: row.source_json,
          created_at: row.created_at,
        })
      ) {
        continue;
      }
      valid.push({
        id: row.id,
        roundId: typeof src.roundId === 'string' && src.roundId.trim() ? src.roundId : null,
        actionName: row.action_name,
      });
    }
    const existingRoundId = valid.find((v) => v.roundId)?.roundId ?? null;
    return { rows: valid, existingRoundId };
  };

  const countPendingByActions = (actor: Actor, actionNames: Set<string>): number => {
    if (actionNames.size === 0) return 0;
    const rows = db
      .prepare(
        `SELECT action_name, project_id, payload_json, source_json, created_at
         FROM inbox_suggestions
         WHERE user_id = ? AND status = 'pending'`
      )
      .all(actor.userId) as Array<{
      action_name: string;
      project_id: string | null;
      payload_json: string;
      source_json: string;
      created_at: string;
    }>;
    let count = 0;
    for (const row of rows) {
      if (!actionNames.has(row.action_name)) continue;
      if (
        !isPendingSuggestionActionable(db, actor, {
          action_name: row.action_name,
          project_id: row.project_id,
          payload_json: row.payload_json,
          source_json: row.source_json,
          created_at: row.created_at,
        })
      ) {
        continue;
      }
      count++;
    }
    return count;
  };

  const countPinnedTop3ForDate = (actor: Actor, date: string): number => {
    const isolatedIds = new Set(
      listVisibleProjects(db, actor, { forGlobalAi: false })
        .filter((p) => p.ai_scope_policy === 'isolated')
        .map((p) => p.id)
    );
    const visibleTasks = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
      (t) => !t.project_id || !isolatedIds.has(t.project_id)
    );
    const pinned = new Set<string>();
    for (const t of visibleTasks) {
      if (t.pinned_top3_date === date && t.status !== 'done' && t.status !== 'cancelled') {
        pinned.add(t.id);
      }
    }
    const focusRow = db
      .prepare(`SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = 'focus'`)
      .get(actor.userId) as { value_json: string } | undefined;
    if (focusRow) {
      let focusRaw: unknown = safeJsonParse<unknown>(focusRow.value_json, null);
      if (typeof focusRaw === 'string') focusRaw = safeJsonParse<unknown>(focusRaw, null);
      for (const id of collectFocusPinnedIds(focusRaw, date)) pinned.add(id);
    }
    return pinned.size;
  };

  // WP2.3 High-value dedicated endpoint: smart schedule proposals
  app.post('/smart-schedule', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'task.update') || !can(actor, 'inbox.propose')) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前账号无权生成智能排期建议' },
        403
      );
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = SmartScheduleBodySchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }
    const d = parsed.data;
    const existingPending = listExistingPendingAssist(actor, 'smart_schedule');
    const proposals = planSmartScheduleProposals(db, actor, {
      from: d.from,
      days: d.days,
      maxTasks: d.maxTasks,
    });
    const safeSuggestions = filterAndDedupeAiSuggestions(db, actor, proposals, {
      isGlobalScope: true,
    });
    const suggestions: unknown[] = [];
    const roundId = generateId('sched');
    for (const [order, s] of safeSuggestions.entries()) {
      try {
        const res = actionEngine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          trustedSource: { via: 'smart_schedule', roundId, order },
          payload: {
            projectId: s.projectId ?? null,
            targetAction: s.actionName,
            payload: s.payload,
            summaryZh: s.summaryZh ?? '',
          },
        });
        suggestions.push(res.data.suggestion);
      } catch (err) {
        console.warn('[ai/smart-schedule] skipped invalid suggestion:', s.actionName, err instanceof Error ? err.message : err);
      }
    }
    const createdCount = suggestions.length;
    let existingPendingCount = existingPending.rows.length;
    const existingRoundId = existingPending.existingRoundId;
    let statusReason: 'created' | 'existing_pending' | 'no_candidates' | 'no_free_slots' | 'top3_full';
    let summaryZh: string;
    if (createdCount > 0) {
      statusReason = 'created';
      summaryZh = `已生成 ${createdCount} 条智能排期建议，请在待确认建议中查看`;
    } else if (existingPendingCount > 0) {
      statusReason = 'existing_pending';
      summaryZh = `已有 ${existingPendingCount} 条排期建议待你确认`;
    } else if (proposals.length > 0) {
      existingPendingCount = countPendingByActions(
        actor,
        new Set(proposals.map((p) => p.actionName))
      );
      if (existingPendingCount > 0) {
        statusReason = 'existing_pending';
        summaryZh = `已有 ${existingPendingCount} 条排期建议待你确认`;
      } else {
        statusReason = 'no_candidates';
        summaryZh = '当前暂无待排期任务';
      }
    } else {
      const isolatedIds = new Set(
        listVisibleProjects(db, actor, { forGlobalAi: false })
          .filter((p) => p.ai_scope_policy === 'isolated')
          .map((p) => p.id)
      );
      const openUnscheduled = listVisibleTasks(db, actor, { forGlobalAi: true }).filter(
        (t) =>
          t.status !== 'done' &&
          t.status !== 'cancelled' &&
          !t.scheduled_date &&
          (!t.project_id || !isolatedIds.has(t.project_id))
      );
      if (openUnscheduled.length === 0) {
        statusReason = 'no_candidates';
        summaryZh = '当前暂无待排期任务';
      } else {
        const from = d.from ?? new Date().toISOString().slice(0, 10);
        const days = Math.max(1, Math.min(14, Math.floor(d.days ?? 5)));
        const to = addDaysYmdLocal(from, days - 1);
        const free = computeCalendarFreeSlots(db, actor, {
          from,
          to,
          minMinutes: 30,
          forGlobalAi: true,
        });
        if (free.freeSlots.length === 0) {
          statusReason = 'no_free_slots';
          summaryZh = '工作日空档已满，暂无可排期时段';
        } else {
          statusReason = 'no_candidates';
          summaryZh = '当前暂无待排期任务';
        }
      }
    }
    return c.json({
      ok: true,
      createdCount,
      roundId,
      suggestions,
      existingPendingCount,
      existingRoundId,
      statusReason,
      summaryZh,
    });
  });

  // WP2.3 High-value dedicated endpoint: TOP 3 fill proposals
  app.post('/top3-fill', async (c) => {
    const actor = c.get('actor');
    if (!can(actor, 'task.update') || !can(actor, 'inbox.propose')) {
      return c.json(
        { ok: false, code: 'forbidden', error: '当前账号无权生成今日 TOP 3 补位建议' },
        403
      );
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = Top3FillBodySchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return c.json({ ok: false, code: 'validation_error', error: parsed.error.message }, 400);
    }
    const date = parsed.data.date ?? new Date().toISOString().slice(0, 10);
    const existingPending = listExistingPendingAssist(actor, 'top3_fill');
    const proposals = planTop3FillProposals(db, actor, date);
    const safeSuggestions = filterAndDedupeAiSuggestions(db, actor, proposals, {
      isGlobalScope: true,
    });
    const suggestions: unknown[] = [];
    const roundId = generateId('top3');
    for (const [order, s] of safeSuggestions.entries()) {
      try {
        const res = actionEngine.execute({
          actionName: 'inbox.propose',
          actor,
          via: 'web',
          trustedSource: { via: 'top3_fill', roundId, order },
          payload: {
            projectId: s.projectId ?? null,
            targetAction: s.actionName,
            payload: s.payload,
            summaryZh: s.summaryZh ?? '',
          },
        });
        suggestions.push(res.data.suggestion);
      } catch (err) {
        console.warn('[ai/top3-fill] skipped invalid suggestion:', s.actionName, err instanceof Error ? err.message : err);
      }
    }
    const createdCount = suggestions.length;
    let existingPendingCount = existingPending.rows.length;
    const existingRoundId = existingPending.existingRoundId;
    let statusReason: 'created' | 'existing_pending' | 'top3_full' | 'no_candidates';
    let summaryZh: string;
    if (createdCount > 0) {
      statusReason = 'created';
      summaryZh = `已生成 ${createdCount} 条今日 TOP 3 补位建议`;
    } else if (existingPendingCount > 0) {
      statusReason = 'existing_pending';
      summaryZh = `已有 ${existingPendingCount} 条补位建议待你确认`;
    } else if (proposals.length > 0) {
      existingPendingCount = countPendingByActions(actor, new Set(['task.set_top3']));
      if (existingPendingCount > 0) {
        statusReason = 'existing_pending';
        summaryZh = `已有 ${existingPendingCount} 条补位建议待你确认`;
      } else {
        statusReason = 'no_candidates';
        summaryZh = '暂无可补位的待办任务';
      }
    } else if (countPinnedTop3ForDate(actor, date) >= 3) {
      statusReason = 'top3_full';
      summaryZh = '今日 TOP 3 已满，无需补位';
    } else {
      statusReason = 'no_candidates';
      summaryZh = '暂无可补位的待办任务';
    }
    return c.json({
      ok: true,
      createdCount,
      roundId,
      suggestions,
      existingPendingCount,
      existingRoundId,
      statusReason,
      summaryZh,
    });
  });

  return app;
}
