import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  can,
  hasAgentTokenScope,
  isRestrictedTokenActor,
  isWidgetOnlyTokenActor,
  resolveNewsQuoteContent,
  resolveRelayCapabilityMode,
  type Actor,
  type AiChannelDeploymentMode,
  type Permission,
} from '@workbench/shared';
import type { ActionEngine } from '../actions/engine.js';
import { safePending } from '../actions/suggestion-guard.js';
import { normalizeSuggestion, sanitizePublicSource } from '../actions/suggestion-normalizer.js';
import {
  disabledPublicLocalAgentConfig,
  isLocalCliDisabled,
  readLocalAgentConfig,
  toPublicLocalAgentConfig,
  type LocalAgentBridge,
} from '../ai/local-agent-bridge.js';
import type { RelayBridge, RelayTaskAuthorizeFn } from '../ai/relay-bridge.js';
import { refreshActorFromDb } from '../auth/service.js';
import { DomainError, listVisibleProjects, safeJsonParse } from '../db/repositories.js';
import type { SchedulerStatusSnapshot } from '../jobs/scheduler.js';
import type { SseHub } from '../sse/hub.js';
import { readVoiceSttConfig, toPublicVoiceSttConfig } from './voice.js';

// ---------------------------------------------------------------------------
// Shared workspace route options, DTO types and helpers
// ---------------------------------------------------------------------------

export interface WorkspaceRoutesOptions {
  db: DatabaseSync;
  actionEngine: ActionEngine;
  sseHub?: SseHub;
  relayBridge?: RelayBridge;
  localAgentBridge?: LocalAgentBridge;
  standaloneDesktop?: boolean;
  getSchedulerStatus?: () => SchedulerStatusSnapshot | null;
}

export const AI_MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/;
export const AI_REASONING_LEVELS = new Set(['none', 'low', 'medium', 'high']);
export const DEFAULT_CHAT_MODEL = '';
export const DEFAULT_NEWS_MODEL = '';
export const DEFAULT_NEWS_REASONING = 'low';

export interface AiOverrides {
  chatModel: string;
  chatReasoning: string;
  newsModel: string;
  newsReasoning: string;
}

export interface DbNoteFullRow {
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

export function todayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readJsonUnknown(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function readUserSettingValue(db: DatabaseSync, userId: string, key: string): unknown {
  const row = db
    .prepare('SELECT value_json FROM user_settings WHERE user_id = ? AND setting_key = ?')
    .get(userId, key) as { value_json: string } | undefined;
  if (!row) return null;
  const parsed = safeJsonParse<unknown>(row.value_json, null);
  if (typeof parsed === 'string') return safeJsonParse<unknown>(parsed, null);
  return parsed;
}

export function truncateText(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  return `${raw.slice(0, Math.max(0, max - 1))}…`;
}

export function emptyAiOverrides(): AiOverrides {
  return { chatModel: '', chatReasoning: '', newsModel: '', newsReasoning: '' };
}

export function isValidModelId(value: string): boolean {
  return value.length > 0 && value.length <= 120 && !value.includes('..') && AI_MODEL_RE.test(value);
}

export function validateOverrides(overrides: AiOverrides): void {
  if (overrides.chatModel && !isValidModelId(overrides.chatModel)) overrides.chatModel = '';
  if (overrides.newsModel && !isValidModelId(overrides.newsModel)) overrides.newsModel = '';
  if (overrides.chatReasoning && !AI_REASONING_LEVELS.has(overrides.chatReasoning)) overrides.chatReasoning = '';
  if (overrides.newsReasoning && !AI_REASONING_LEVELS.has(overrides.newsReasoning)) overrides.newsReasoning = '';
}

export function extractSlotOverrides(raw: Record<string, unknown>): Record<string, unknown> | null {
  const containers: Record<string, unknown>[] = [raw];
  if (isPlainObject(raw.slots)) containers.push(raw.slots);
  if (isPlainObject(raw.overrides)) containers.push(raw.overrides);
  const mapped: Record<string, unknown> = {};
  for (const container of containers) {
    for (const slot of ['chat', 'news'] as const) {
      const slotValue = container[slot];
      if (!isPlainObject(slotValue)) continue;
      if (typeof slotValue.model === 'string') mapped[`${slot}Model`] = slotValue.model;
      if (typeof slotValue.reasoning === 'string') mapped[`${slot}Reasoning`] = slotValue.reasoning;
    }
  }
  return Object.keys(mapped).length > 0 ? mapped : null;
}

export function collectOverrideCandidates(raw: unknown, out: Record<string, unknown>[]): void {
  if (!isPlainObject(raw)) return;
  if (isPlainObject(raw.overrides)) out.push(raw.overrides);
  const slotMapped = extractSlotOverrides(raw);
  if (slotMapped) out.push(slotMapped);
  if (isPlainObject(raw.ai)) collectOverrideCandidates(raw.ai, out);
  if (isPlainObject(raw.aiSlots)) collectOverrideCandidates(raw.aiSlots, out);
  if (typeof raw.settings_json === 'string') {
    const parsed = readJsonUnknown(raw.settings_json);
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.ai)) collectOverrideCandidates(parsed.ai, out);
      if (isPlainObject(parsed.aiSlots)) collectOverrideCandidates(parsed.aiSlots, out);
      if (isPlainObject(parsed.overrides)) out.push(parsed.overrides);
      const parsedSlots = extractSlotOverrides(parsed);
      if (parsedSlots) out.push(parsedSlots);
    }
  }
  out.push(raw);
}

export function readAiOverrides(db: DatabaseSync, userId: string): AiOverrides {
  const rows = db
    .prepare('SELECT setting_key, value_json FROM user_settings WHERE user_id = ?')
    .all(userId) as Array<{ setting_key: string; value_json: string }>;
  const byKey = new Map<string, unknown>();
  for (const r of rows) byKey.set(r.setting_key, readJsonUnknown(r.value_json));

  const candidates: Record<string, unknown>[] = [];
  for (const key of ['settings_json', 'app_settings', 'settings', 'ai_settings', 'ai', 'aiSlots']) {
    if (!byKey.has(key)) continue;
    collectOverrideCandidates(byKey.get(key), candidates);
  }

  const overrides = emptyAiOverrides();
  for (const cand of candidates) {
    for (const key of ['chatModel', 'chatReasoning', 'newsModel', 'newsReasoning'] as const) {
      if (typeof cand[key] === 'string') overrides[key] = (cand[key] as string).trim();
    }
  }
  validateOverrides(overrides);
  return overrides;
}

export function resolveAiSettingsView(
  db: DatabaseSync,
  userId: string,
  relayBridge?: RelayBridge,
  actor?: Actor,
  precomputedChannel?: ReturnType<typeof resolveChannelView>
) {
  const overrides = readAiOverrides(db, userId);
  const channel =
    precomputedChannel ?? (relayBridge && actor ? resolveChannelView(relayBridge, actor) : null);
  const catalog = channel
    ? channel.catalog
    : (relayBridge?.getCatalog(actor) ?? { defaultModel: '', models: [], updatedAt: '' });
  const catalogIds = catalog.models.map((m) => m.id).filter(Boolean);

  const resolveModel = (slot: 'chat' | 'news', stored: string): { value: string; source: string } => {
    if (stored && isValidModelId(stored) && (catalogIds.length === 0 || catalogIds.includes(stored))) {
      return { value: stored, source: 'web' };
    }
    const envName = slot === 'chat' ? 'WB_CHAT_MODEL' : 'WB_NEWS_MODEL';
    const envVal = (process.env[envName] ?? '').trim();
    if (envVal && isValidModelId(envVal)) return { value: envVal, source: 'server' };
    if (catalog.defaultModel && isValidModelId(catalog.defaultModel)) {
      return { value: catalog.defaultModel, source: 'server' };
    }
    return { value: slot === 'chat' ? DEFAULT_CHAT_MODEL : DEFAULT_NEWS_MODEL, source: 'default' };
  };

  const resolveReasoning = (slot: 'chat' | 'news', stored: string): { value: string; source: string } => {
    if (stored && AI_REASONING_LEVELS.has(stored)) return { value: stored, source: 'web' };
    const envName = slot === 'chat' ? 'WB_CHAT_REASONING' : 'WB_NEWS_REASONING';
    const envVal = (process.env[envName] ?? '').trim();
    if (envVal && AI_REASONING_LEVELS.has(envVal)) return { value: envVal, source: 'server' };
    return { value: slot === 'chat' ? '' : DEFAULT_NEWS_REASONING, source: 'default' };
  };

  const chatModel = resolveModel('chat', overrides.chatModel);
  const chatReasoning = resolveReasoning('chat', overrides.chatReasoning);
  const newsModel = resolveModel('news', overrides.newsModel);
  const newsReasoning = resolveReasoning('news', overrides.newsReasoning);

  return {
    overrides,
    effective: {
      chatModel: chatModel.value,
      chatReasoning: chatReasoning.value,
      newsModel: newsModel.value,
      newsReasoning: newsReasoning.value,
    },
    sources: {
      chatModel: chatModel.source,
      chatReasoning: chatReasoning.source,
      newsModel: newsModel.source,
      newsReasoning: newsReasoning.source,
    },
    defaults: {
      chatModel: DEFAULT_CHAT_MODEL,
      chatReasoning: '',
      newsModel: DEFAULT_NEWS_MODEL,
      newsReasoning: DEFAULT_NEWS_REASONING,
    },
    catalog,
  };
}

export function extractAiText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (isPlainObject(value)) {
    for (const key of ['content', 'text', 'overview', 'summary', 'analysis']) {
      const inner = value[key];
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return '';
}

export function computeNewsStats(db: DatabaseSync): {
  total: number;
  summarized: number;
  pending: number;
  processing: number;
  failed: number;
} {
  const rows = db
    .prepare('SELECT data_json, ai_cache_json FROM news_items')
    .all() as Array<{ data_json: string; ai_cache_json: string }>;
  let summarized = 0;
  let pending = 0;
  let processing = 0;
  let failed = 0;

  for (const row of rows) {
    const ai = safeJsonParse<Record<string, unknown>>(row.ai_cache_json, {});
    const data = safeJsonParse<Record<string, unknown>>(row.data_json, {});
    const statusRaw = String(
      ai.status ?? ai.state ?? data.aiStatus ?? data.summaryStatus ?? ''
    ).toLowerCase();
    const hasSummary = Boolean(
      extractAiText(ai.summary) || extractAiText(ai.overview) || extractAiText(ai.summaryText)
    );
    if (hasSummary) summarized += 1;
    else if (statusRaw === 'processing') processing += 1;
    else if (statusRaw === 'failed') failed += 1;
    else pending += 1;
  }

  return { total: rows.length, summarized, pending, processing, failed };
}

export function extractNewsValueScore(
  ai: Record<string, unknown>,
  data: Record<string, unknown>
): number | null {
  for (const source of [ai, data]) {
    for (const key of ['valueScore', 'value_score']) {
      const val = source[key];
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
  }
  const rawValue = ai.value;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return rawValue;
  const checkObj = (obj: Record<string, unknown>): number | null => {
    for (const key of ['score', 'valueScore', 'value_score']) {
      const val = obj[key];
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
    return null;
  };
  if (isPlainObject(rawValue)) return checkObj(rawValue);
  if (typeof rawValue === 'string') {
    const parsed = readJsonUnknown(rawValue);
    if (isPlainObject(parsed)) return checkObj(parsed);
  }
  return null;
}

export interface DbNewsRow {
  id: string;
  data_json: string;
  ai_cache_json: string;
  first_seen_at: string;
  last_seen_at: string;
  state_json?: string | null;
  chat_json?: string | null;
}

export interface MappedNewsItem {
  id: string;
  /** 正文/译文/标题派生的内容版本（正整数），供划词来源 selectedQuoteSource.version 绑定。 */
  version: number;
  title: string;
  titleZh?: string;
  originalTitle?: string;
  translation?: string;
  source: string;
  category: string;
  url: string;
  publishedAt: string;
  summary: string;
  overview: string;
  analysis: string;
  body: string;
  tags: string[];
  valueScore: number | null;
  imageUrl: string;
  read: boolean;
  favorite: boolean;
  later: boolean;
  archived: boolean;
  notes: string;
  chat: unknown[];
  state: Record<string, unknown>;
}

export function mapNewsRow(r: DbNewsRow): MappedNewsItem {
  const data = safeJsonParse<Record<string, unknown>>(r.data_json, {});
  const ai = safeJsonParse<Record<string, unknown>>(r.ai_cache_json, {});
  const rawState = safeJsonParse<Record<string, unknown>>(r.state_json ?? '{}', {});
  const rawChat = safeJsonParse<unknown>(r.chat_json ?? '[]', []);
  const chat = Array.isArray(rawChat) ? rawChat : [];

  const rawTags = Array.isArray(data.tags)
    ? data.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean)
    : [];
  const aiTags = Array.isArray(rawState.aiTags)
    ? rawState.aiTags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
  const tags = [...new Set([...rawTags, ...aiTags])];

  const state: Record<string, unknown> = {
    ...rawState,
    read: Boolean(rawState.read),
    favorite: Boolean(rawState.favorite),
    later: Boolean(rawState.later),
    archived: Boolean(rawState.archived),
    notes: typeof rawState.notes === 'string' ? rawState.notes : '',
  };

  const imageUrl =
    typeof data.imageUrl === 'string' && data.imageUrl
      ? data.imageUrl
      : typeof data.image === 'string' && data.image
        ? `/api/news/image/${encodeURIComponent(data.image)}`
        : '';

  const pickString = (...values: unknown[]): string => {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  const quoteContent = resolveNewsQuoteContent(data, ai);
  return {
    id: r.id,
    version: quoteContent.version,
    title: quoteContent.title,
    titleZh: pickString(data.titleZh, data.title_zh, ai.titleZh, ai.title_zh),
    originalTitle: pickString(data.originalTitle, data.original_title, ai.originalTitle, ai.original_title),
    translation: quoteContent.translation,
    source: String(data.source ?? data.site ?? '资讯源'),
    category: String(data.category ?? '科技与行业'),
    url: String(data.url ?? ''),
    publishedAt: String(data.publishedAt ?? data.published_at ?? r.first_seen_at),
    summary: extractAiText(ai.summary) || String(data.summary ?? ''),
    overview: extractAiText(ai.overview) || String(data.overview ?? ''),
    analysis: extractAiText(ai.analysis) || String(data.analysis ?? ''),
    body: quoteContent.body,
    tags,
    valueScore: extractNewsValueScore(ai, data),
    imageUrl,
    read: Boolean(state.read),
    favorite: Boolean(state.favorite),
    later: Boolean(state.later),
    archived: Boolean(state.archived),
    notes: String(state.notes ?? ''),
    chat,
    state,
  };
}

export function requestedCapabilityFor(actor: Actor): 'restricted' | 'work_assist' {
  return resolveRelayCapabilityMode(actor) === 'full' ? 'work_assist' : 'restricted';
}

export function resolveChannelDeploymentInfo(
  localAgentBridge: LocalAgentBridge | undefined,
  actor: Actor,
  standaloneDesktop?: boolean
): {
  deploymentMode: AiChannelDeploymentMode;
  localBridgeAllowed: boolean;
  localCliAllowed: boolean;
} {
  if (!localAgentBridge) {
    return {
      deploymentMode: standaloneDesktop ? 'standalone' : 'cloud-relay',
      localBridgeAllowed: false,
      localCliAllowed: false,
    };
  }
  const policy = localAgentBridge.getPolicy();
  const decision = localAgentBridge.evaluateActor(actor);
  const deploymentMode: AiChannelDeploymentMode =
    policy.mode === 'standalone' || standaloneDesktop
      ? 'standalone'
      : policy.mode === 'cloud-fixed'
        ? 'cloud-fixed'
        : policy.mode === 'test' && decision.allowed
          ? 'standalone'
          : 'cloud-relay';
  const localBridgeAllowed = Boolean(decision.allowed);
  const localCliAllowed =
    localBridgeAllowed &&
    (policy.mode === 'standalone' || policy.mode === 'test') &&
    !isLocalCliDisabled(policy);
  return { deploymentMode, localBridgeAllowed, localCliAllowed };
}

export function resolveChannelView(
  relayBridge: RelayBridge | undefined,
  actor: Actor
) {
  if (!relayBridge) {
    return {
      source: 'none' as const,
      configured: false,
      online: false,
      protocolVersion: '1.0' as const,
      catalog: { defaultModel: '', models: [], agent: null, protocolVersion: '1.0' as const, instanceId: null, updatedAt: null },
      connectedAgent: null,
      agentDisplayName: '个人 Agent',
      features: {
        memory: { supported: false, eligible: false, enabled: Boolean(actor.aiPolicy.hostMemory), effective: false, reason: 'not_configured' as const },
        hostDocs: { supported: false, eligible: false, enabled: Boolean(actor.aiPolicy.hostDocs), effective: false, reason: 'not_configured' as const },
      },
    };
  }
  if (typeof relayBridge.resolveForActor === 'function') {
    return relayBridge.resolveForActor(actor);
  }
  const online = Boolean(relayBridge.isOnline?.(actor));
  const catalog = relayBridge.getCatalog?.(actor) ?? { defaultModel: '', models: [], updatedAt: '', agent: null };
  const connectedAgent = relayBridge.getConnectedAgent?.(actor) ?? catalog.agent ?? null;
  return {
    source: online ? ('remote' as const) : ('none' as const),
    configured: online,
    online,
    protocolVersion: '1.0' as const,
    catalog: {
      defaultModel: catalog.defaultModel,
      models: catalog.models,
      agent: connectedAgent,
      protocolVersion: '1.0' as const,
      instanceId: null,
      updatedAt: catalog.updatedAt || null,
    },
    connectedAgent,
    agentDisplayName: (connectedAgent?.agentDisplayName || '').trim() || '个人 Agent',
    features: {
      memory: { supported: false, eligible: false, enabled: Boolean(actor.aiPolicy.hostMemory), effective: false, reason: online ? ('protocol_unsupported' as const) : ('not_configured' as const) },
      hostDocs: { supported: false, eligible: false, enabled: Boolean(actor.aiPolicy.hostDocs), effective: false, reason: online ? ('protocol_unsupported' as const) : ('not_configured' as const) },
    },
  };
}

export function relayCanAttempt(relayBridge?: RelayBridge, actor?: Actor): boolean {
  if (!relayBridge) return false;
  if (actor && typeof relayBridge.resolveForActor === 'function') {
    return relayBridge.resolveForActor(actor).source !== 'none';
  }
  return relayIsOnline(relayBridge, actor);
}

export function relayIsOnline(relayBridge?: RelayBridge, actor?: Actor): boolean {
  try {
    return Boolean(relayBridge && relayBridge.isOnline(actor));
  } catch {
    return false;
  }
}

export function resolveEffectiveModelFromChannel(
  relayBridge: RelayBridge | undefined,
  actor: Actor,
  explicitModel?: string
): {
  channel: ReturnType<typeof resolveChannelView>;
  source: 'remote' | 'local' | 'none';
  model: string | undefined;
} {
  const channel = resolveChannelView(relayBridge, actor);
  const trimmedExplicit = typeof explicitModel === 'string' ? explicitModel.trim() : '';
  const defaultModel = (channel.catalog?.defaultModel || '').trim();
  const model = (trimmedExplicit || defaultModel) || undefined;
  return { channel, source: channel.source, model };
}

export function relayPolicyErrorBody(err: unknown): { ok: false; code: string; error: string } | null {
  if (!(err instanceof DomainError) || (err.status !== 403 && err.code !== 'forbidden' && err.code !== 'model_not_allowed' && err.code !== 'version_conflict')) return null;
  return { ok: false, code: err.code === 'version_conflict' ? 'forbidden' : err.code, error: err.message };
}

export type RelayBypassAuthResult =
  | { ok: true; actor: Actor; model: string | undefined; authorize: RelayTaskAuthorizeFn }
  | { ok: false; status: 403; body: { ok: false; code: string; error: string } };

export function prepareRelayBypass(options: {
  db: DatabaseSync;
  actor: Actor;
  relayBridge?: RelayBridge;
  sessionId?: string;
  scopeId: string;
  projectIds?: Iterable<string>;
}): RelayBypassAuthResult {
  const authorize = createRelayAuthorizer(options);
  const deny = (err: unknown, code: string, error: string): RelayBypassAuthResult => {
    const known = err instanceof DomainError;
    return {
      ok: false,
      status: (known ? err.status : 403) as 403,
      body: { ok: false, code: known ? err.code : code, error: known ? err.message : error },
    };
  };
  const preAuth = authorize({ skipModelCheck: true, stage: 'dispatch' });
  if (!preAuth.ok) return deny(preAuth.error, 'forbidden', '账号状态或权限已变更');
  const liveActor = preAuth.actor ?? options.actor;
  const { model } = resolveEffectiveModelFromChannel(options.relayBridge, liveActor);
  const modelAuth = authorize({ model, stage: 'dispatch' });
  if (!modelAuth.ok) return deny(modelAuth.error, 'model_not_allowed', '当前账号无权使用所选模型');
  return { ok: true, actor: liveActor, model, authorize };
}

export function createRelayAuthorizer(options: {
  db: DatabaseSync;
  actor: Actor;
  sessionId?: string;
  scopeId?: string;
  projectIds?: Iterable<string>;
  requiredPermission?: Permission;
  allowHostMemory?: boolean;
  allowHostDocs?: boolean;
  checkActive?: () => boolean;
}): RelayTaskAuthorizeFn {
  const {
    db,
    actor: initialActor,
    sessionId,
    scopeId,
    projectIds,
    requiredPermission,
    allowHostMemory: initialHostMemory = false,
    allowHostDocs: initialHostDocs = false,
    checkActive,
  } = options;
  const scopeProjectId =
    scopeId && scopeId.startsWith('project:') ? scopeId.slice('project:'.length) : null;
  return ({ model, skipModelCheck }) => {
    if (checkActive && !checkActive()) {
      const abortErr = new Error('任务已取消');
      abortErr.name = 'AbortError';
      return { ok: false, error: abortErr };
    }
    const liveActor = refreshActorFromDb(db, initialActor, sessionId);
    if (!liveActor || !can(liveActor, 'ai.chat')) {
      return {
        ok: false,
        error: new DomainError(403, 'forbidden', '账号状态或 AI 权限已变更，任务已终止'),
      };
    }
    if (requiredPermission && !can(liveActor, requiredPermission)) {
      return {
        ok: false,
        error: new DomainError(403, 'forbidden', '账号权限已变更，任务已终止'),
      };
    }
    const trackedProjectIds = new Set<string>();
    if (scopeProjectId) trackedProjectIds.add(scopeProjectId);
    if (projectIds) {
      for (const pid of projectIds) {
        if (typeof pid === 'string' && pid.trim()) trackedProjectIds.add(pid.trim());
      }
    }
    if (trackedProjectIds.size > 0) {
      const visibleIds = new Set(
        listVisibleProjects(db, liveActor, { forGlobalAi: true }).map((p) => p.id)
      );
      for (const pid of trackedProjectIds) {
        if (!visibleIds.has(pid)) {
          return {
            ok: false,
            error: new DomainError(403, 'forbidden', '项目可见性已变更，任务已终止'),
          };
        }
      }
    }
    if (!skipModelCheck) {
      const allowedModels = Array.isArray(liveActor.aiPolicy?.allowedModels)
        ? liveActor.aiPolicy.allowedModels.map((m) => String(m).trim()).filter(Boolean)
        : [];
      if (allowedModels.length > 0 && (!model || !allowedModels.includes(model))) {
        return {
          ok: false,
          error: new DomainError(403, 'model_not_allowed', '当前账号无权使用所选模型'),
        };
      }
    }
    return {
      ok: true,
      actor: liveActor,
      allowHostMemory: initialHostMemory && can(liveActor, 'ai.host_memory'),
      allowHostDocs: initialHostDocs && can(liveActor, 'ai.host_docs'),
    };
  };
}

export function formatClockHm(value: string | null | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  const direct = /[T ](\d{2}):(\d{2})/.exec(trimmed);
  if (direct) return `${direct[1]}:${direct[2]}`;
  const ms = Date.parse(trimmed);
  if (!Number.isNaN(ms)) return new Date(ms).toISOString().slice(11, 16);
  return '';
}

export function normalizeTimestampValue(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      const ms = trimmed.length <= 10 ? n * 1000 : n;
      return new Date(ms).toISOString();
    }
    return trimmed;
  }
  return null;
}

export function resolveHealthSnapshotMeta(db: DatabaseSync): {
  enabled: boolean;
  count: number;
  lastAt: string | null;
  label: string;
} {
  const snapshotDir = (process.env.WB_SNAPSHOT_DIR ?? process.env.WB_BACKUP_DIR ?? '').trim();
  if (snapshotDir) {
    let count = 0;
    let latestMs = 0;
    if (existsSync(snapshotDir)) {
      try {
        for (const name of readdirSync(snapshotDir)) {
          if (!/\.(json|sqlite)$/i.test(name)) continue;
          try {
            const st = statSync(join(snapshotDir, name));
            if (!st.isFile()) continue;
            count += 1;
            if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
          } catch {
            // Skip unreadable entries
          }
        }
      } catch {
        // Ignore directory read errors
      }
    }
    if (count > 0) {
      const lastAt = new Date(latestMs).toISOString();
      const hm = formatClockHm(lastAt);
      return { enabled: true, count, lastAt, label: `快照 ${count} 份（${hm}）` };
    }
    return { enabled: true, count: 0, lastAt: null, label: '快照待首次生成' };
  }

  // No snapshot directory configured: report actual local persistence state.
  let newsSnapshotCount = 0;
  let newsSnapshotLastAt: string | null = null;
  try {
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'news_snapshots'")
      .get() as { name: string } | undefined;
    if (tableRow) {
      const countRow = db
        .prepare('SELECT COUNT(*) AS c FROM news_snapshots')
        .get() as { c: number } | undefined;
      newsSnapshotCount = Number(countRow?.c ?? 0);
      if (newsSnapshotCount > 0) {
        const cols = (
          db.prepare('PRAGMA table_info(news_snapshots)').all() as Array<{ name: string }>
        ).map((col) => col.name);
        const timeCol = ['last_seen_at', 'updated_at', 'created_at', 'ts'].find((c) =>
          cols.includes(c)
        );
        if (timeCol) {
          const latest = db
            .prepare(`SELECT MAX(${timeCol}) AS latest FROM news_snapshots`)
            .get() as { latest: string | null } | undefined;
          newsSnapshotLastAt = normalizeTimestampValue(latest?.latest);
        }
      }
    }
  } catch {
    // Legacy table may not exist
  }

  let changeBatchCount = 0;
  let latestBatchAt: string | null = null;
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS c, MAX(created_at) AS latest FROM change_batches')
      .get() as { c: number; latest: string | null } | undefined;
    changeBatchCount = Number(row?.c ?? 0);
    latestBatchAt = normalizeTimestampValue(row?.latest);
  } catch {
    // Ignore count errors
  }

  let dbFilePath = '';
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
    dbFilePath = rows.find((row) => row.name === 'main')?.file ?? '';
  } catch {
    // Ignore pragma errors
  }
  const dbFileExists = Boolean(
    dbFilePath && dbFilePath !== ':memory:' && existsSync(dbFilePath)
  );

  if (newsSnapshotCount > 0) {
    return {
      enabled: true,
      count: newsSnapshotCount,
      lastAt: newsSnapshotLastAt ?? latestBatchAt,
      label: `快照 ${newsSnapshotCount} 份`,
    };
  }
  if (dbFileExists) {
    let lastAt = latestBatchAt;
    if (!lastAt) {
      try {
        lastAt = statSync(dbFilePath).mtime.toISOString();
      } catch {
        // Ignore stat errors
      }
    }
    return { enabled: true, count: changeBatchCount, lastAt, label: '本地实时落库' };
  }
  if (changeBatchCount > 0) {
    return { enabled: true, count: changeBatchCount, lastAt: latestBatchAt, label: '本地实时落库' };
  }
  return { enabled: false, count: 0, lastAt: null, label: '未启用快照' };
}

export function resolveHealthSiyuanMeta(
  db: DatabaseSync,
  userId: string
): { configured: boolean; connected: boolean; lastSyncAt: string | null; label: string } {
  const configured = Boolean(
    (process.env.SIYUAN_TOKEN ?? '').trim() ||
      (process.env.SIYUAN_API_TOKEN ?? '').trim() ||
      (process.env.SIYUAN_BASE_URL ?? '').trim()
  );

  const row = db
    .prepare(
      `SELECT value_json FROM user_settings
       WHERE user_id = ? AND setting_key = 'siyuan_heartbeat'`
    )
    .get(userId) as { value_json: string } | undefined;

  let heartbeat: Record<string, unknown> | null = null;
  if (row) {
    let parsed: unknown = safeJsonParse<unknown>(row.value_json, null);
    if (typeof parsed === 'string') parsed = safeJsonParse<unknown>(parsed, null);
    if (isPlainObject(parsed)) heartbeat = parsed;
  }

  let connected = false;
  let lastSyncAt: string | null = null;
  if (heartbeat) {
    const timeKeys = [
      'lastSyncAt',
      'last_sync_at',
      'syncedAt',
      'synced_at',
      'updatedAt',
      'updated_at',
      'ts',
      'time',
      'timestamp',
      'lastSync',
      'at',
    ];
    for (const key of timeKeys) {
      const value = normalizeTimestampValue(heartbeat[key]);
      if (value) {
        lastSyncAt = value;
        break;
      }
    }

    const errorText =
      typeof heartbeat.error === 'string' ? heartbeat.error.trim() : '';
    const statusRaw =
      typeof heartbeat.status === 'string'
        ? heartbeat.status.trim().toLowerCase()
        : typeof heartbeat.phase === 'string'
          ? heartbeat.phase.trim().toLowerCase()
          : '';
    const explicitOk =
      typeof heartbeat.ok === 'boolean'
        ? heartbeat.ok
        : typeof heartbeat.connected === 'boolean'
          ? heartbeat.connected
          : typeof heartbeat.success === 'boolean'
            ? heartbeat.success
            : null;
    const positive = new Set(['ok', 'success', 'connected', 'online', 'synced', 'healthy', 'up', 'ready']);
    const negative = new Set(['error', 'failed', 'fail', 'offline', 'disconnected', 'down', 'unhealthy', 'degraded']);

    if (explicitOk === false || errorText || (statusRaw && negative.has(statusRaw))) {
      connected = false;
    } else if (explicitOk === true || (statusRaw && positive.has(statusRaw)) || lastSyncAt) {
      connected = true;
    }
  }

  let label: string;
  if (connected) {
    const hm = formatClockHm(lastSyncAt);
    label = hm ? `思源已同步 ${hm}` : '思源已连接';
  } else if (configured || heartbeat) {
    label = '思源离线';
  } else {
    label = '思源未配置';
  }

  return { configured, connected, lastSyncAt, label };
}

export function getVisibleNotes(db: DatabaseSync, actor: Actor): DbNoteFullRow[] {
  return db
    .prepare(
      `SELECT DISTINCT n.* FROM notes n
       LEFT JOIN projects p ON p.id = n.project_id
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE n.owner_id = ? OR (p.visibility = 'shared' AND pm.user_id IS NOT NULL)
       ORDER BY n.pinned DESC, n.created_at DESC`
    )
    .all(actor.userId, actor.userId) as unknown as DbNoteFullRow[];
}

// ---------------------------------------------------------------------------
// Learning / inbox / change-batch / settings projections shared with bootstrap
// ---------------------------------------------------------------------------

export interface LearningDayRow {
  day: string;
  article_json: string | null;
  progress_json: string;
  status: string;
}

export interface MappedLearningDay {
  day: string;
  status: string;
  article: Record<string, unknown> | null;
  progress: Record<string, unknown>;
}

export const LEARNING_DAY_BASE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isValidLearningDayBase(value: string): boolean {
  if (!LEARNING_DAY_BASE_RE.test(value)) return false;
  const [yRaw, mRaw, dRaw] = value.split('-');
  const y = Number(yRaw), m = Number(mRaw), d = Number(dRaw);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
}

export interface ParsedLearningDayKey { key: string; baseDay: string; suffix: string | null; cardId: string | null; }

function parseLearningDayKeyCandidate(candidate: string): ParsedLearningDayKey | null {
  const hash = candidate.indexOf('#');
  if (hash < 0) return isValidLearningDayBase(candidate) ? { key: candidate, baseDay: candidate, suffix: null, cardId: null } : null;
  const baseDay = candidate.slice(0, hash);
  const suffix = candidate.slice(hash + 1).trim();
  if (!isValidLearningDayBase(baseDay) || !suffix) return null;
  return { key: `${baseDay}#${suffix}`, baseDay, suffix, cardId: suffix };
}

/** Parses bare YYYY-MM-DD and explicit YYYY-MM-DD#<cardId> keys, including URL-encoded forms. */
export function parseLearningDayKey(rawDay: string): ParsedLearningDayKey | null {
  if (typeof rawDay !== 'string') return null;
  const trimmed = rawDay.trim();
  if (!trimmed) return null;
  const rawParsed = parseLearningDayKeyCandidate(trimmed);
  if (rawParsed) return rawParsed;
  try {
    const decoded = decodeURIComponent(trimmed);
    return decoded !== trimmed ? parseLearningDayKeyCandidate(decoded) : null;
  } catch {
    return null;
  }
}
export const parseLearningCardKey = parseLearningDayKey;

/** Root-level legacy progress fields (everything except the byId card map). */
export function learningRootProgress(rawProgress: Record<string, unknown>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawProgress)) if (key !== 'byId') root[key] = value;
  return root;
}

/** Effective progress for one card; explicit byId fields override legacy root fields on first card. */
export function learningCardProgress(rawProgress: Record<string, unknown>, cardId: string, isFirstCard: boolean): Record<string, unknown> {
  const byId = isPlainObject(rawProgress.byId) ? rawProgress.byId : {};
  const explicit = isPlainObject(byId[cardId]) ? (byId[cardId] as Record<string, unknown>) : {};
  return isFirstCard ? { ...learningRootProgress(rawProgress), ...explicit } : { ...explicit };
}

function normalizeSingleLearningArticle(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  const meta = isPlainObject(raw.meta) ? raw.meta : null;
  if (!out.domain && meta && typeof meta.domain === 'string' && meta.domain.trim()) {
    out.domain = meta.domain.trim();
  }
  if (!out.category && typeof out.domain === 'string' && out.domain) {
    out.category = out.domain;
  }
  if (!out.body && Array.isArray(raw.paragraphs)) {
    const paras = raw.paragraphs
      .map((p) => (isPlainObject(p) && typeof p.text === 'string' ? p.text.trim() : ''))
      .filter(Boolean);
    if (paras.length > 0) out.body = paras.join('\n\n');
    if (!out.sources) {
      const seen = new Set<string>();
      const sources: Array<{ title: string; url: string }> = [];
      for (const p of raw.paragraphs) {
        if (!isPlainObject(p) || typeof p.url !== 'string' || !p.url.trim()) continue;
        const url = p.url.trim();
        if (seen.has(url)) continue;
        seen.add(url);
        const title =
          typeof p.citation === 'string' && p.citation.trim() ? p.citation.trim() : url;
        sources.push({ title, url });
      }
      if (sources.length > 0) out.sources = sources;
    }
  }
  if (!out.summary) {
    if (meta && typeof meta.goal === 'string' && meta.goal.trim()) {
      out.summary = meta.goal.trim();
    } else if (typeof out.body === 'string' && out.body.trim()) {
      const firstPara = out.body.trim().split(/\n\n+/)[0] ?? '';
      out.summary = truncateText(firstPara, 120);
    }
  }
  if (!out.quiz && Array.isArray(raw.questions)) {
    out.quiz = raw.questions
      .filter(isPlainObject)
      .map((q) => ({
        question: String(q.question ?? q.prompt ?? '').trim(),
        options: Array.isArray(q.options) ? q.options.map((o) => String(o)) : [],
        answer: typeof q.answer === 'number' ? q.answer : 0,
        ...(typeof q.hint === 'string' && q.hint.trim() ? { hint: q.hint.trim() } : {}),
        ...(typeof q.explanation === 'string' && q.explanation.trim()
          ? { explanation: q.explanation.trim() }
          : {}),
      }))
      .filter((q) => q.question.length > 0);
  }
  return out;
}

export function mapLearningRow(r: LearningDayRow): MappedLearningDay {
  const parsed = r.article_json ? safeJsonParse<Record<string, unknown>>(r.article_json, {}) : null;
  return {
    day: r.day,
    status: r.status || 'ready',
    article: parsed ? normalizeSingleLearningArticle(parsed) : null,
    progress: safeJsonParse<Record<string, unknown>>(r.progress_json, {}),
  };
}

/**
 * Expands a learning_days row into one or more frontend cards.
 * Supports both V3 single-card rows and migrated V2.5 multi-card `{ items: [...] }` rows.
 */
export function expandLearningRow(r: LearningDayRow): MappedLearningDay[] {
  const parsed = r.article_json ? safeJsonParse<Record<string, unknown>>(r.article_json, {}) : null;
  const parsedProgress = safeJsonParse<unknown>(r.progress_json, {});
  const rawProgress = isPlainObject(parsedProgress) ? parsedProgress : {};
  if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
    const out: MappedLearningDay[] = [];
    parsed.items.forEach((item, idx) => {
      if (!isPlainObject(item)) return;
      const cardId =
        typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `c${idx + 1}`;
      const cardProgress = learningCardProgress(rawProgress, cardId, out.length === 0);
      out.push({
        day: `${r.day}#${cardId}`,
        status: r.status || 'ready',
        article: normalizeSingleLearningArticle(item),
        progress: cardProgress,
      });
    });
    if (out.length > 0) return out;
  }
  return [mapLearningRow(r)];
}

export interface LearningCardTarget {
  key: string; baseDay: string; rowDay: string; cardId: string | null; multi: boolean; isFirstCard: boolean;
  row: LearningDayRow; article: Record<string, unknown>; progress: Record<string, unknown>; storedProgress: Record<string, unknown>;
}
export type LearningCardTargetResolution =
  | { ok: true; target: LearningCardTarget }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string };

function findLearningDayRow(db: DatabaseSync, userId: string, day: string): LearningDayRow | undefined {
  return db.prepare('SELECT day, article_json, progress_json, status FROM learning_days WHERE user_id = ? AND day = ?')
    .get(userId, day) as LearningDayRow | undefined;
}

function buildLearningCardTarget(
  row: LearningDayRow, parsed: ParsedLearningDayKey, card: MappedLearningDay,
  cardId: string | null, multi: boolean, isFirstCard: boolean
): LearningCardTarget {
  const rawProgress = safeJsonParse<Record<string, unknown>>(row.progress_json, {});
  const rootProgress = isPlainObject(rawProgress) ? rawProgress : {};
  const byId = isPlainObject(rootProgress.byId) ? rootProgress.byId : {};
  const storedProgress = multi && cardId !== null
    ? (isPlainObject(byId[cardId]) ? (byId[cardId] as Record<string, unknown>) : {})
    : rootProgress;
  return {
    key: card.day, baseDay: parsed.baseDay, rowDay: row.day, cardId, multi, isFirstCard, row,
    article: isPlainObject(card.article) ? card.article : {},
    progress: isPlainObject(card.progress) ? card.progress : {},
    storedProgress,
  };
}

/** Unified card lookup: standalone rows use root progress; parent cards use byId; bare dates target first card. */
export function resolveLearningCardTarget(
  db: DatabaseSync, userId: string, rawKey: string | ParsedLearningDayKey
): LearningCardTargetResolution {
  const parsed = typeof rawKey === 'string' ? parseLearningDayKey(rawKey) : rawKey;
  if (!parsed) return { ok: false, status: 400, code: 'validation_error', error: 'day 格式非法' };
  const notFound: LearningCardTargetResolution = { ok: false, status: 404, code: 'not_found', error: 'Learning day not found' };
  const ambiguous: LearningCardTargetResolution = {
    ok: false, status: 409, code: 'ambiguous_learning_day', error: '学习卡片目标存在歧义，请刷新后重试',
  };
  const expandRow = (row: LearningDayRow | undefined) => {
    const cards = row ? expandLearningRow(row) : [];
    return { row, cards, multi: Boolean(row) && cards.length > 0 && cards.every((card) => card.day.startsWith(`${row!.day}#`)) };
  };
  const build = (row: LearningDayRow, cards: MappedLearningDay[], card: MappedLearningDay, multi: boolean) => {
    const cardId = multi ? card.day.slice(row.day.length + 1) : null;
    return { ok: true as const, target: buildLearningCardTarget(row, parsed, card, cardId, multi, multi && card === cards[0]) };
  };
  const exact = expandRow(findLearningDayRow(db, userId, parsed.key));
  if (parsed.suffix === null) {
    if (!exact.row || exact.cards.length === 0) return notFound;
    const selected = exact.multi
      ? exact.cards[0]!
      : exact.cards.find((card) => card.day === parsed.key) ?? exact.cards[0]!;
    const sameKeyInRow = exact.cards.filter((card) => card.day === selected.day);
    if (sameKeyInRow.length !== 1) return ambiguous;
    if (exact.multi) {
      const standalone = expandRow(findLearningDayRow(db, userId, selected.day));
      if (standalone.cards.some((card) => card.day === selected.day)) return ambiguous;
    }
    return build(exact.row, exact.cards, selected, exact.multi);
  }
  const parent = expandRow(findLearningDayRow(db, userId, parsed.baseDay));
  const candidates = [
    ...exact.cards.filter((card) => card.day === parsed.key).map((card) => ({ row: exact.row!, cards: exact.cards, card, multi: exact.multi })),
    ...parent.cards.filter((card) => card.day === parsed.key).map((card) => ({ row: parent.row!, cards: parent.cards, card, multi: parent.multi })),
  ];
  if (candidates.length > 1) return ambiguous;
  if (candidates.length === 0) return notFound;
  const selected = candidates[0]!;
  return build(selected.row, selected.cards, selected.card, selected.multi);
}

/** Persists one card's progress branch without touching sibling cards or legacy root fields. */
export function saveLearningCardProgress(
  db: DatabaseSync, userId: string, target: LearningCardTarget, nextCardProgress: Record<string, unknown>
): Record<string, unknown> {
  const latestRow = findLearningDayRow(db, userId, target.rowDay);
  const latestParsed = latestRow ? safeJsonParse<Record<string, unknown>>(latestRow.progress_json, {}) : {};
  const latestRoot = isPlainObject(latestParsed) ? latestParsed : {};
  if (target.multi && target.cardId !== null) {
    const byId = isPlainObject(latestRoot.byId) ? latestRoot.byId : {};
    const nextRoot: Record<string, unknown> = { ...latestRoot, byId: { ...byId, [target.cardId]: nextCardProgress } };
    db.prepare('UPDATE learning_days SET progress_json = ? WHERE user_id = ? AND day = ?')
      .run(JSON.stringify(nextRoot), userId, target.rowDay);
    return target.isFirstCard ? { ...learningRootProgress(nextRoot), ...nextCardProgress } : { ...nextCardProgress };
  }
  db.prepare('UPDATE learning_days SET progress_json = ? WHERE user_id = ? AND day = ?')
    .run(JSON.stringify(nextCardProgress), userId, target.rowDay);
  return { ...nextCardProgress };
}

export function loadUserSettingsSanitized(
  db: DatabaseSync,
  userId: string,
  options: { actor?: Actor; localAgentBridge?: LocalAgentBridge } = {}
): Record<string, unknown> {
  const rows = db
    .prepare('SELECT setting_key, value_json, updated_at FROM user_settings WHERE user_id = ?')
    .all(userId) as Array<{ setting_key: string; value_json: string; updated_at: string }>;
  const settings: Record<string, unknown> = {};
  for (const r of rows) {
    if (r.setting_key === 'local_agent_config') {
      // SECURITY: never leak localToken plaintext back to browser GET requests.
      const cfg = options.localAgentBridge
        ? options.actor
          ? options.localAgentBridge.getConfigForActor(options.actor)
          : options.localAgentBridge.getConfig(userId)
        : null;
      settings[r.setting_key] = cfg
        ? toPublicLocalAgentConfig(cfg)
        : disabledPublicLocalAgentConfig();
      continue;
    }
    if (r.setting_key === 'voice_stt') {
      // SECURITY: never leak BYOK STT apiKey plaintext back to browser/export/bootstrap.
      settings[r.setting_key] = toPublicVoiceSttConfig(readVoiceSttConfig(db, userId));
      continue;
    }
    settings[r.setting_key] = safeJsonParse(r.value_json, null);
  }
  if (!('voice_stt' in settings)) {
    settings.voice_stt = toPublicVoiceSttConfig(readVoiceSttConfig(db, userId));
  }
  if (!('local_agent_config' in settings)) {
    const cfg = options.localAgentBridge
      ? options.actor
        ? options.localAgentBridge.getConfigForActor(options.actor)
        : options.localAgentBridge.getConfig(userId)
      : null;
    if (cfg) settings.local_agent_config = toPublicLocalAgentConfig(cfg);
  }
  return settings;
}

const RESTRICTED_AGENT_SETTINGS_KEYS = new Set([
  'stage_templates',
  'work_schedule',
  'patrol_prefs',
  'desktop_notifications',
]);

const DEFAULT_DESKTOP_NOTIFICATIONS = {
  enabled: true,
  meetingBefore10m: true,
  eodReady: true,
};

/**
 * Projects user settings for restricted tokens by purpose:
 * - widget:rw tokens only receive desktop notification preferences.
 * - agent:* tokens only receive business-safe preferences (no host paths, voice keys, or local agent config).
 */
export function projectSettingsForActor(
  settings: Record<string, unknown>,
  actor: Actor
): Record<string, unknown> {
  if (!isRestrictedTokenActor(actor)) return settings;
  if (isWidgetOnlyTokenActor(actor)) {
    return {
      desktop_notifications:
        settings.desktop_notifications ?? { ...DEFAULT_DESKTOP_NOTIFICATIONS },
    };
  }
  // Agent-scoped restricted tokens receive only business-safe preference keys.
  // Unknown/other restricted scopes default to an empty projection (fail-closed).
  if (!hasAgentTokenScope(actor)) return {};
  const projected: Record<string, unknown> = {};
  for (const key of RESTRICTED_AGENT_SETTINGS_KEYS) {
    if (key in settings) projected[key] = settings[key];
  }
  return projected;
}

export function loadUserSettingsForActor(
  db: DatabaseSync,
  actor: Actor,
  options: { localAgentBridge?: LocalAgentBridge } = {}
): Record<string, unknown> {
  const full = loadUserSettingsSanitized(db, actor.userId, {
    actor,
    localAgentBridge: options.localAgentBridge,
  });
  return projectSettingsForActor(full, actor);
}

export function countUnreadLearningDays(db: DatabaseSync, userId: string): number {
  const rows = db
    .prepare('SELECT progress_json FROM learning_days WHERE user_id = ?')
    .all(userId) as Array<{ progress_json: string }>;
  let unread = 0;
  for (const row of rows) {
    const progress = safeJsonParse<Record<string, unknown>>(row.progress_json, {});
    if (progress?.read !== true) unread += 1;
  }
  return unread;
}

export interface DbInboxSuggestionRow {
  id: string;
  user_id: string;
  project_id: string | null;
  action_name: string;
  status: string;
  source_json: string;
  payload_json: string;
  summary_zh: string;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface MappedInboxSuggestion {
  id: string;
  projectId: string | null;
  actionName: string;
  status: string;
  source: Record<string, unknown>;
  payload: Record<string, unknown>;
  summaryZh: string;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export function mapInboxSuggestionRow(r: DbInboxSuggestionRow): MappedInboxSuggestion {
  const rawPayload = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
  const rawSource = safeJsonParse<Record<string, unknown>>(r.source_json, {});
  const norm =
    r.status === 'pending'
      ? normalizeSuggestion({
          actionName: r.action_name,
          projectId: r.project_id,
          payload: rawPayload,
          summaryZh: r.summary_zh,
          suggestionYmd: r.created_at.slice(0, 10),
          refineTitle: false,
          manualEdit: Boolean(rawSource.manualEdit),
        })
      : null;
  const invalidSummary =
    typeof rawSource.invalidReasonZh === 'string' && rawSource.invalidReasonZh.trim()
      ? rawSource.invalidReasonZh.trim()
      : r.summary_zh;
  return {
    id: r.id,
    projectId: norm && norm.ok ? norm.projectId : r.project_id,
    actionName: norm && norm.ok ? norm.actionName : r.action_name,
    status: r.status,
    source: sanitizePublicSource(rawSource),
    payload: norm && norm.ok ? norm.payload : rawPayload,
    summaryZh: norm && norm.ok ? (rawSource.manualEdit && r.summary_zh.trim() ? r.summary_zh : norm.summaryZh) : invalidSummary,
    result: r.result_json ? safeJsonParse<Record<string, unknown>>(r.result_json, {}) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listInboxSuggestions(
  db: DatabaseSync,
  userId: string,
  status = 'pending'
): MappedInboxSuggestion[] {
  const rows = db
    .prepare(
      `SELECT * FROM inbox_suggestions
       WHERE user_id = ? AND status = ?
       ORDER BY created_at DESC LIMIT 100`
    )
    .all(userId, status) as unknown as DbInboxSuggestionRow[];
  return rows
    .filter((r) =>
      status !== 'pending' ||
      safePending(db, userId, r, {
        allowInvalidLegacy: true,
        suggestionYmd: r.created_at.slice(0, 10),
      })
    )
    .map(mapInboxSuggestionRow);
}

export interface DbChangeBatchRow {
  id: string;
  user_id: string;
  project_id: string | null;
  action_name: string;
  via: string;
  entries_json: string;
  summary_zh: string;
  undone: number;
  undone_at: string;
  created_at: string;
}

export interface MappedChangeBatch {
  id: string;
  userId: string;
  projectId: string | null;
  actionName: string;
  via: string;
  entries: Array<Record<string, unknown>>;
  summaryZh: string;
  undone: boolean;
  undoneAt: string;
  createdAt: string;
}

export function mapChangeBatchRow(r: DbChangeBatchRow): MappedChangeBatch {
  return {
    id: r.id,
    userId: r.user_id,
    projectId: r.project_id,
    actionName: r.action_name,
    via: r.via,
    entries: safeJsonParse<Array<Record<string, unknown>>>(r.entries_json, []),
    summaryZh: r.summary_zh,
    undone: Boolean(r.undone),
    undoneAt: r.undone_at,
    createdAt: r.created_at,
  };
}

export function getRecentChangeSummary(
  db: DatabaseSync,
  userId: string
): { recentChangeCount: number; latestActiveChange: MappedChangeBatch | null } {
  const countRow = db
    .prepare('SELECT COUNT(*) AS c FROM change_batches WHERE user_id = ? AND undone = 0')
    .get(userId) as { c: number } | undefined;
  const latestRow = db
    .prepare(
      `SELECT * FROM change_batches
       WHERE user_id = ? AND undone = 0
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(userId) as DbChangeBatchRow | undefined;
  return {
    recentChangeCount: Number(countRow?.c ?? 0),
    latestActiveChange: latestRow ? mapChangeBatchRow(latestRow) : null,
  };
}

