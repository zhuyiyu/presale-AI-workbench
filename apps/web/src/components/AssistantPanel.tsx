import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { insertTextAtCursor } from '../hooks/useVoiceInput';
import { MarkdownView } from './MarkdownView';
import { AssistantJobProgress } from './AssistantJobProgress';
import { VoiceTrigger } from './VoiceInput';
import { apiFetch, todayYmdLocal } from '../lib/api';
import { ApiError } from '../lib/api';
import {
  ISOLATED_QUOTE_NOTICE,
  QUOTE_SOURCE_UNVERIFIED_CODE,
  QUOTE_SOURCE_UNVERIFIED_NOTICE,
  decideQuoteSend,
  quoteChipMatchesContext,
  type QuoteChipState,
  type QuoteSendContext,
} from '../lib/selection-quote';
import type { QuoteSourceDescriptor } from '@workbench/shared';
import {
  createBoundedIdSet,
  resolvePost202JobAction,
  selectRoundSuggestions,
} from '../lib/assistant-round';
import { classifyTerminalJobEvent, createJobRecoveryController, normalizeJobDoneResult, resolveCancelFailureAction, shouldApplyHistoryLoad, shouldBufferEarlyTerminal, shouldSubscribeAiJobRecovery, type JobRecoveryController, type RecoveryLookupOutcome } from '../lib/assistant-job-recovery';
import type {
  AiJobPublicView,
  ChatMessageItem,
  ChatToolTraceEntry,
  InboxSuggestionItem,
} from '../lib/types';
import {
  ASSISTANT_TEST_QUESTION,
  resolveAssistantConnectionPresentation,
  resolveAssistantHistoryRecheckAction,
  resolveAssistantLocalVerifyResolution,
  resolveAssistantRecheckResolution,
  resolveChannelFailureReadbackResolution,
  type AssistantCardActionKind,
  type AssistantCardActionResolution,
} from '../lib/assistant-connection';
import { parseReviewLocateTarget, useWorkbench } from '../store/useWorkbenchStore';

const VIEW_LABELS: Record<string, string> = {
  today: '今日聚焦',
  calendar: '日历',
  learning: '每日一知',
  tasks: '全部任务',
  projects: '项目',
  board: '阶段看板',
  notes: '随手记',
  review: '周月复盘',
  apps: '应用导航',
  news: '新闻',
  settings: '设置',
  admin: '管理后台',
};

const DIFF_FIELD_LABELS: Record<string, string> = {
  projectId: '关联项目',
  title: '标题',
  name: '项目名称',
  priority: '优先级',
  status: '状态',
  dueDate: '截止日期',
  due: '截止日期',
  bidDue: '截标日期',
  followUpDate: '跟进日期',
  followUp: '跟进日期',
  waitingFor: '等待对象',
  waiting: '等待中',
  taskIds: '涉及任务',
  text: '内容',
  start: '开始时间',
  end: '结束时间',
  stage: '阶段',
  risk: '风险',
  startDate: '开始日期',
  endDate: '结束日期',
  startTime: '开始时间',
  endTime: '结束时间',
  scheduledDate: '排期日期',
  scheduledStart: '开始时间',
  scheduledEnd: '结束时间',
  allDay: '全天',
  rrule: '重复规则',
  location: '地点',
  meetingUrl: '会议链接',
  module: '模块',
  note: '备注',
  content: '内容',
  category: '分类',
  description: '描述',
  pinned: '置顶',
  days: '延后天数',
  date: '日期',
  done: '已完成',
  completedAt: '完成时间',
  pinnedTop3Date: '今日重点日期',
  client: '客户',
  type: '项目类型',
  visibility: '可见性',
  aiScopePolicy: 'AI 范围策略',
  modules: '模块列表',
  progressSummary: '进展摘要',
  progress: '进展',
  nextStep: '下一步',
  extra: '扩展信息',
  archived: '已归档',
  taskId: '关联任务',
  markdown: '文档内容',
  targetAction: '目标操作',
  payload: '参数内容',
  source: '来源',
  summaryZh: '摘要',
  payloadOverride: '参数覆盖',
  batchId: '变更批次',
  userId: '用户',
  role: '角色',
  username: '用户名',
  displayName: '显示名称',
  password: '密码',
  newPassword: '新密码',
  moduleFlags: '模块开关',
  aiPolicy: 'AI 策略',
  scopes: '权限范围',
  allowDirectWrite: '允许直写',
  tokenId: '访问密钥',
  key: '配置项',
  value: '配置值',
  waitContact: '对接人',
  waitContactRole: '对接人角色',
  followUpCount: '已催次数',
  lastFollowedUpAt: '最近催办时间',
  estimatedMinutes: '预计时长（分钟）',
  snoozeWorkdays: '顺延工作日',
  nextFollowUpDate: '下次跟进日期',
  appendProjectNote: '写入项目跟进记录',
  aiSuggestionId: '关联建议',
  taskDispositions: '未完任务处置',
  progressNotes: '当日进展沉淀',
  tomorrowTop3Ids: '明日重点 TOP3',
  tomorrowBlocks: '明日专注时间块',
};

const QUOTE_ENTITY_LABELS: Record<string, string> = {
  news: '来自新闻',
  task: '来自任务',
  event: '来自日程',
  note: '来自随手记',
  project: '来自项目',
};

export function formatQuoteChipPreview(raw: string, maxChars = 64): string {
  const normalized = (raw || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const chars = Array.from(normalized);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : normalized;
}

export function formatQuoteChipSourceLabel(source: QuoteSourceDescriptor | null | undefined): string {
  if (!source) return '';
  return QUOTE_ENTITY_LABELS[source.entityType] ?? '来自页面摘录';
}

function formatCompactReceiptSummary(summaryZh: string): string {
  const cleaned = (summaryZh || '').trim().replace(/^(?:已生效|确认并生效)[：:]\s*/, '');
  return cleaned || summaryZh;
}

interface QuickPromptDef {
  label: string;
  kind: 'send' | 'prefill' | 'top3' | 'smartSchedule';
  prompt?: string;
  requiresProject?: boolean;
}

const TODAY_QUICK_PROMPTS: QuickPromptDef[] = [
  {
    label: '今日建议',
    kind: 'send',
    prompt: '请根据我今天的任务、日程和待跟进事项，给出今日建议。',
  },
  { label: '补位 TOP3', kind: 'top3' },
  {
    label: '生成周报',
    kind: 'send',
    prompt: '请基于本周的任务完成情况和随手记，生成一份周报草稿。',
  },
];

const CALENDAR_QUICK_PROMPTS: QuickPromptDef[] = [
  { label: '智能排期', kind: 'smartSchedule' },
  { label: '拆解日程', kind: 'prefill' },
  {
    label: '查本周空档',
    kind: 'send',
    prompt: '请帮我查看本周工作日空闲时段，给出适合安排深度工作的窗口。',
  },
];

const PROJECT_QUICK_PROMPTS: QuickPromptDef[] = [
  {
    label: '项目跟进',
    kind: 'send',
    prompt: '请梳理当前项目的最新进展、风险和需要我跟进的事项。',
    requiresProject: true,
  },
  {
    label: '风险排查',
    kind: 'send',
    prompt: '请排查当前在手项目的逾期、停滞与潜在风险，按轻重缓急列出。',
  },
  {
    label: '梳理任务',
    kind: 'send',
    prompt: '请梳理当前项目下待推进任务，给出下一步拆解建议。',
  },
];

/** WP2.3: always returns EXACTLY 3 concise pills so the 3-column quick row stays on one line. */
function getViewQuickPrompts(view: string): QuickPromptDef[] {
  if (view === 'calendar') return CALENDAR_QUICK_PROMPTS;
  if (view === 'projects' || view === 'board') return PROJECT_QUICK_PROMPTS;
  return TODAY_QUICK_PROMPTS;
}

export interface FailedDraftContext { userId: string | null; accountGeneration: number; scopeId: string; view: string; projectId: string | null; focusedEntityKey: string | null; quoteContextGeneration: number }
export interface FailedDraftQuoteRef { applySeq: number; sourceKey: string }
export type PanelQuoteContext = QuoteSendContext & { scopeId: string };
export interface FailedDraft extends FailedDraftContext {
  tempId: string;
  content: string;
  images: string[];
  texts: Array<{ label: string; text: string }>;
  refProjectIds: string[];
  errorText: string;
  createdAt: string;
  quoteRef: FailedDraftQuoteRef | null;
}
export type FailedDraftRetryAction = { kind: 'drop' } | { kind: 'prefill'; content: string } | { kind: 'retry'; withQuote: boolean };
const quoteSourceKey = (s: QuoteSourceDescriptor): string => `${s.entityType}|${s.entityId}|${s.projectId ?? ''}|${s.field}|${s.version}`;
export function isQuoteContextCurrent(e: PanelQuoteContext, c: PanelQuoteContext): boolean {
  return e.userId === c.userId && e.accountGeneration === c.accountGeneration && e.scopeId === c.scopeId && e.view === c.view && e.projectId === c.projectId && e.focusedEntityKey === c.focusedEntityKey && e.generation === c.generation;
}
export function resolveQuoteSourceUnverified(err: unknown, message: string): { notice: string; prefill: string } | null {
  return err instanceof ApiError && err.status === 422 && err.code === QUOTE_SOURCE_UNVERIFIED_CODE ? { notice: QUOTE_SOURCE_UNVERIFIED_NOTICE, prefill: message } : null;
}
export function resolveFailedDraftRetry(input: { draft: FailedDraft; current: PanelQuoteContext & { quoteChip: QuoteChipState | null; isSourceCurrent: (source: QuoteSourceDescriptor) => boolean } }): FailedDraftRetryAction {
  const { draft, current } = input;
  if (!draft.userId || draft.userId !== current.userId || draft.accountGeneration !== current.accountGeneration) return { kind: 'drop' };
  const sameContext = draft.scopeId === current.scopeId && draft.view === current.view && draft.projectId === current.projectId && draft.focusedEntityKey === current.focusedEntityKey && draft.quoteContextGeneration === current.generation;
  if (!sameContext) return { kind: 'prefill', content: draft.content };
  const chip = current.quoteChip;
  if (!draft.quoteRef) return chip ? { kind: 'prefill', content: draft.content } : { kind: 'retry', withQuote: false };
  const quoteValid = Boolean(chip && chip.kind === 'verified' && chip.source && chip.applySeq === draft.quoteRef.applySeq && quoteSourceKey(chip.source) === draft.quoteRef.sourceKey && current.isSourceCurrent(chip.source) && quoteChipMatchesContext(chip, { userId: current.userId, accountGeneration: current.accountGeneration, view: current.view, projectId: current.projectId, focusedEntityKey: current.focusedEntityKey, generation: current.generation }));
  return quoteValid ? { kind: 'retry', withQuote: true } : { kind: 'prefill', content: draft.content };
}

interface ActiveJobState {
  jobId: string;
  scopeId: string;
  status: 'queued' | 'running';
  stage: string;
  detail: string;
  round: number;
  startedAt: string;
  elapsedMs: number;
  userPreview: string;
  quoteGeneration: number;
  hasQuote?: boolean;
}

export interface QuoteJobTracker {
  register(jobId: string, scopeKey: string, generation: number): void;
  beginPendingSubmit(scopeKey: string): () => void;
  hasPendingSubmit(scopeKey: string): boolean;
  invalidateForScope(scopeKey: string, jobId?: string | null): void;
  invalidateJob(jobId: string): void;
  isInvalidated(jobId: string): boolean;
  isQuoted(jobId: string): boolean;
  matchesGeneration(jobId: string, generation: number): boolean;
  clearAll(): void;
}
export function createQuoteJobTracker(maxSize = 100): QuoteJobTracker {
  const quoted = new Map<string, { scopeKey: string; generation: number }>();
  const invalidated = new Set<string>();
  const pendingSubmits = new Map<number, string>();
  let pendingSeq = 0;
  const evict = <K,>(col: { size: number; keys(): IterableIterator<K>; delete(k: K): boolean }) => {
    while (col.size > maxSize) { const k = col.keys().next().value; if (k === undefined) break; col.delete(k); }
  };
  const markInvalidated = (jobId: string) => { if (!jobId) return; invalidated.delete(jobId); invalidated.add(jobId); evict(invalidated); };
  return {
    register(jobId, scopeKey, generation) { quoted.set(jobId, { scopeKey, generation }); evict(quoted); },
    beginPendingSubmit(scopeKey) {
      const id = ++pendingSeq;
      pendingSubmits.set(id, scopeKey);
      return () => { pendingSubmits.delete(id); };
    },
    hasPendingSubmit(scopeKey) {
      for (const value of pendingSubmits.values()) if (value === scopeKey) return true;
      return false;
    },
    invalidateForScope(scopeKey, jobId) { if (jobId) markInvalidated(jobId); for (const [id, m] of quoted) if (m.scopeKey === scopeKey) markInvalidated(id); },
    invalidateJob: markInvalidated,
    isInvalidated: (jobId) => invalidated.has(jobId),
    isQuoted: (jobId) => quoted.has(jobId),
    matchesGeneration: (jobId, generation) => { const m = quoted.get(jobId); return !m || m.generation === generation; },
    clearAll() { quoted.clear(); invalidated.clear(); pendingSubmits.clear(); },
  };
}

interface OptimisticDraft {
  content: string;
  images: string[];
  texts: Array<{ label: string; text: string }>;
  refProjectIds: string[];
  quoteRef: FailedDraftQuoteRef | null;
}

const ENTITY_ZH: Record<string, string> = {
  task: '任务',
  note: '随手记',
  event: '日程',
  project: '项目',
  doc: '文档',
  document: '文档',
  review: '复盘',
  focus: '聚焦',
  user: '账号',
  settings: '设置',
};

const SCHEDULE_BREAKDOWN_PREFILL =
  '请帮我把下面这段会议通知拆解成日程（标题、日期、起止时间、地点），生成待确认建议：\n';

/** Concise onboarding prompt matching SettingsView's agent connect prompt (zero hardcoded domains). */
export function buildQuickAgentPrompt(origin: string): string {
  return `你是连接到「个人工作台」的个人 Agent（如 OpenCode CLI、WorkBuddy、Claude Code、Codex 或自定义 Agent）。请按以下说明接入并协助我。

一、接入信息
Base URL: ${origin}
鉴权请求头: Authorization: Bearer <YOUR_TOKEN>

二、第 1 步：自检动作与权限
GET ${origin}/api/agent/schema

三、第 2 步：读取工作台数据
GET ${origin}/api/agent/status
GET ${origin}/api/agent/today
GET ${origin}/api/agent/projects
GET ${origin}/api/agent/tasks

四、第 3 步：提交建议或修改
POST ${origin}/api/agent/apply
Content-Type: application/json
Authorization: Bearer <YOUR_TOKEN>

不确定或破坏性操作（删除、归档、覆盖等）一律使用 inbox.propose 交由我确认。

五、安全与隐私规则
1. 严禁读取、修改或泄露任何隐私隔离项目（ai_scope_policy = 'isolated'）。
2. 严禁在日志、回复或外部内容中打印、回显或泄露 Bearer 令牌。
3. 只处理与我当前意图直接相关的数据，修改后简要回报变更摘要。`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'sr-only';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const ACTION_LABEL_ZH: Record<string, string> = {
  'project.create': '新建项目',
  'project.update': '更新项目',
  'project.update_progress': '更新项目进展',
  'project.archive': '归档项目',
  'project.delete': '删除项目',
  'task.create': '新建任务',
  'task.update': '调整任务',
  'task.toggle_done': '完成状态',
  'task.postpone': '顺延任务',
  'task.to_waiting': '转为等待跟进',
  'task.schedule_block': '安排时间块',
  'task.set_top3': '设今日重点',
  'task.record_followup': '记录催办跟进',
  'task.delete': '删除任务',
  'event.create': '新建日程',
  'event.update': '调整日程',
  'event.move': '移动日程',
  'event.delete': '删除日程',
  'note.create': '新建随手记',
  'note.update': '更新随手记',
  'note.delete': '删除随手记',
  'capture.create': '新建捕获',
  'capture.update_status': '更新捕获状态',
  'capture.delete': '删除捕获',
  'doc.save': '保存文档',
  'shutdown.commit': '下班收口',
  // V2.5 legacy action aliases
  project_progress: '更新项目进展',
  project_stage: '更新项目阶段',
  update_project: '更新项目',
  create_project: '新建项目',
  archive_project: '归档项目',
  delete_project: '删除项目',
  create_task: '新建任务',
  update_task: '调整任务',
  complete_task: '完成任务',
  postpone_task: '顺延任务',
  waiting_task: '转为等待跟进',
  schedule_task: '安排时间块',
  top3: '设今日重点',
  delete_task: '删除任务',
  create_note: '新建随手记',
  update_note: '更新随手记',
  delete_note: '删除随手记',
  create_event: '新建日程',
  update_event: '调整日程',
  move_event: '移动日程',
  delete_event: '删除日程',
};

function actionSemanticBadge(
  actionName: string,
  payload?: Record<string, unknown>
): { label: string; cls: string } {
  const lower = (actionName || '').toLowerCase();
  const op = lower.split('.')[1] ?? lower;
  if (op === 'create' || op.startsWith('create_') || op.startsWith('add_')) {
    return { label: '+ 新增', cls: 'is-create' };
  }
  if (
    op === 'complete' ||
    op === 'toggle_done' ||
    op.startsWith('complete_') ||
    ((lower === 'task.update' || lower === 'update_task') && payload?.status === 'done')
  ) {
    return { label: '✓ 完成', cls: 'is-complete' };
  }
  if (op === 'archive' || op === 'delete' || op.startsWith('archive_') || op.startsWith('delete_')) {
    return { label: '✓ 归档', cls: 'is-archive' };
  }
  return { label: '~ 修改', cls: 'is-update' };
}

function receiptOpBadge(op: string): { label: string; cls: string } {
  if (op === 'create') return { label: '+ 新增', cls: 'is-create' };
  if (op === 'delete') return { label: '✓ 归档', cls: 'is-archive' };
  return { label: '~ 修改', cls: 'is-update' };
}

/** Chinese action label: 新建任务 / 调整任务 / 更新项目进展 / 设今日重点 … */
function actionLabelZh(actionName: string): string {
  const trimmed = (actionName || '').trim();
  const direct = ACTION_LABEL_ZH[trimmed] ?? ACTION_LABEL_ZH[trimmed.toLowerCase()];
  if (direct) return direct;
  const [entity = '', op = ''] = trimmed.split('.');
  const noun = ENTITY_ZH[entity];
  if (!noun) return '调整工作项';
  if (op === 'create') return `新建${noun}`;
  if (op === 'update') return entity === 'project' || entity === 'doc' ? `更新${noun}` : `调整${noun}`;
  if (op === 'archive') return `归档${noun}`;
  if (op === 'delete') return `删除${noun}`;
  if (op === 'complete') return `完成${noun}`;
  return `调整${noun}`;
}

function entityTypeOfAction(actionName: string): string {
  const lower = (actionName || '').toLowerCase();
  if (lower.includes('task') || lower === 'top3') return 'task';
  if (lower.includes('project')) return 'project';
  if (lower.includes('event')) return 'event';
  if (lower.includes('note')) return 'note';
  if (lower.includes('doc')) return 'document';
  const entity = lower.split('.')[0] ?? '';
  return entity === 'doc' ? 'document' : entity;
}

export function shouldSendComposerOnKeyDown(e: {
  key: string;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
}): boolean {
  if (e.key !== 'Enter') return false;
  if (e.nativeEvent?.isComposing || e.keyCode === 229) return false;
  return !e.shiftKey || Boolean(e.ctrlKey || e.metaKey);
}

export function canLocate(entry: Record<string, unknown> | null | undefined): boolean {
  if (!entry) return false;
  const type = String(entry.entityType || entry.entity || '').trim();
  if (!type) return false;
  if (type === 'review' || type === 'focus' || type === 'event') return true;
  return Boolean(entry.entityId || entry.id || entry.projectId);
}

export function resolveReceiptLocateArgs(
  entry: Record<string, unknown>,
  projectId?: string | null
): { entityType: string; entityId: string; projectId?: string | null } {
  const rawType = String(entry.entityType || entry.entity || '').trim();
  const rawId = typeof entry.entityId === 'string' ? entry.entityId : typeof entry.id === 'string' ? entry.id : '';
  const after = (entry.afterRow && typeof entry.afterRow === 'object' ? entry.afterRow : {}) as Record<string, unknown>;
  if (rawType === 'review') {
    const candidates = [rawId, entry.periodKey, entry.period, after.project_id].filter((x): x is string => typeof x === 'string');
    return { entityType: 'review', entityId: candidates.find((c) => parseReviewLocateTarget(c).mode !== null) ?? rawId };
  }
  if (rawType === 'document') {
    const reviewKey = [after.project_id, rawId].find((x): x is string => typeof x === 'string' && parseReviewLocateTarget(x).mode !== null);
    if (reviewKey) return { entityType: 'review', entityId: reviewKey };
  }
  if (rawType === 'settings' && (rawId.endsWith(':focus') || after.setting_key === 'focus')) {
    return { entityType: 'focus', entityId: '' };
  }
  if (rawType === 'focus') {
    const hit = [entry.taskId, entry.focusTaskId, after.taskId, rawId].find(
      (x): x is string => typeof x === 'string' && Boolean(x.trim()) && x.trim() !== 'focus' && !x.trim().endsWith(':focus')
    );
    return { entityType: 'focus', entityId: hit ?? '' };
  }
  return { entityType: rawType, entityId: rawId, projectId };
}

function displayValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '无';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

async function compressPastedImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('解析图片失败'));
      img.onload = () => {
        const maxDim = 1280;
        let w = img.width;
        let h = img.height;
        if (w > maxDim || h > maxDim) {
          const ratio = Math.min(maxDim / w, maxDim / h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('浏览器不支持图片压缩'));
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export function invalidReason(item: InboxSuggestionItem): string {
  const reason = item.source?.invalidReasonZh;
  if (!reason) return '';
  return typeof reason === 'string' && /^[\u4e00-\u9fff0-9，。；、（）「」：·\- ]+$/.test(reason)
    ? reason : '建议已失效，请忽略并重新生成';
}

export function sortRoundSuggestions(items: InboxSuggestionItem[]): InboxSuggestionItem[] {
  return [...items].sort((a, b) => {
    const ar = typeof a.source?.roundId === 'string' ? a.source.roundId : '';
    const br = typeof b.source?.roundId === 'string' ? b.source.roundId : '';
    const ao = typeof a.source?.order === 'number' && Number.isFinite(a.source.order) ? a.source.order : null;
    const bo = typeof b.source?.order === 'number' && Number.isFinite(b.source.order) ? b.source.order : null;
    if (ar && ar === br && ao !== null && bo !== null) return ao - bo;
    return 0;
  });
}

export function buildInboxUpdatePayload(
  item: Pick<InboxSuggestionItem, 'id' | 'summaryZh'>,
  nextPayload: Record<string, unknown>,
  editSummary: string
): { id: string; payload: Record<string, unknown>; summaryZh?: string } {
  const trimmedSummary = editSummary.trim();
  const body: { id: string; payload: Record<string, unknown>; summaryZh?: string } = {
    id: item.id,
    payload: nextPayload,
  };
  if (trimmedSummary && trimmedSummary !== item.summaryZh) {
    body.summaryZh = trimmedSummary;
  }
  return body;
}

function failureReason(error: unknown) {
  const text = error instanceof Error ? error.message : '';
  if (/版本|冲突|更新|version|conflict/i.test(text)) return '内容已变更，请刷新核对';
  if (/权限|forbidden/i.test(text)) return '没有操作权限';
  if (/不存在|已处理|删除|失效/.test(text)) return '目标不存在或建议已处理';
  if (/未知操作|不支持|参数|格式/.test(text)) return '建议格式不受支持，请重新生成';
  return '操作未完成，请刷新核对后重试';
}

export function resolveAssistantScopeProjectId(
  scopeMode: 'global' | 'project',
  selectedProjectId: string | null,
  preservedProjectId: string | null
): string | null {
  return scopeMode === 'project' ? (selectedProjectId ?? preservedProjectId) : selectedProjectId;
}

export function resolveAssistantEffectiveScopeId(
  scopeMode: 'global' | 'project',
  selectedProjectId: string | null,
  preservedProjectId: string | null
): string {
  const pid = resolveAssistantScopeProjectId(scopeMode, selectedProjectId, preservedProjectId);
  return scopeMode === 'project' && pid ? `project:${pid}` : 'global';
}

export function AssistantPanel() {
  const {
    activeView,
    setActiveView,
    selectedProjectId,
    assistantScopeMode: scopeMode,
    setAssistantScopeMode: setScopeMode,
    preservedAssistantProjectId,
    clearPreservedAssistantProject,
    projects,
    inbox: pending,
    actor,
    tasks,
    changes,
    recentChangeCount,
    tokens,
    aiConnection,
    aiConfigVersion,
    models,
    defaultModel,
    quoteChip,
    clearQuoteChip,
    quoteContextGeneration,
    isQuoteSourceCurrent,
    recordQuoteSourceMeta,
    releaseQuoteSourceMeta,
    assistantDraftPrefill,
    setAssistantDraftPrefill,
    assistantAutoSend,
    setAssistantAutoSend,
    assistantFocusRound,
    setAssistantFocusRound,
    setAssistantOpen,
    viewSubLabel,
    focusedEntity,
    calendarRange,
    refreshSlice,
    ensureSliceLoaded,
    readbackAiChannel,
    commitAiReceipt,
    clearAiReceipt,
    getAiChannelSession,
    isAiChannelSessionCurrent,
    navigateToAgentSettings,
    accountGeneration,
    getAccountSession,
    sseStatus,
    beginBulkRefresh,
    flushBulkRefresh,
    refreshSlicesCoordinated,
    locateEntity,
    subscribeAiJobEvent,
    runAction,
    showToast,
  } = useWorkbench();

  const [selectedModel, setSelectedModel] = useState('');
  const [showChangesDrawer, setShowChangesDrawer] = useState(false);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [failedDrafts, setFailedDrafts] = useState<FailedDraft[]>([]);
  const [toolTraceByMsgTs, setToolTraceByMsgTs] = useState<Record<string, ChatToolTraceEntry[]>>({});
  const [dismissedReceiptId, setDismissedReceiptId] = useState<string | null>(null);
  const [showAllPending, setShowAllPending] = useState(false);
  const [showEarlierPending, setShowEarlierPending] = useState(false);
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<ActiveJobState | null>(null);
  const [jobNotice, setJobNotice] = useState<string | null>(null);
  const [allowDirectApply, setAllowDirectApply] = useState(false);
  const [stoppingJobId, setStoppingJobId] = useState<string | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);
  const [channelCheckBusy, setChannelCheckBusy] = useState(false);
  const channelCheckBusyRef = useRef(false);
  const channelCheckSeqRef = useRef(0);
  const failedIdRef = useRef(1);
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [textAttachments, setTextAttachments] = useState<Array<{ label: string; text: string }>>([]);
  const [refProjectIds, setRefProjectIds] = useState<string[]>([]);
  const [plusOpen, setPlusOpen] = useState<'closed' | 'menu' | 'projects'>('closed');
  const [pendingCollapsed, setPendingCollapsed] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSummary, setEditSummary] = useState('');
  const [editFields, setEditFields] = useState<Record<string, string>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const historyLoadSeqRef = useRef(0);
  const historyRequestRef = useRef(0);
  const activeRequestRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const plusWrapRef = useRef<HTMLDivElement | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);

  const scopeProjectId = resolveAssistantScopeProjectId(scopeMode, selectedProjectId, preservedAssistantProjectId);
  const effectiveScopeId = resolveAssistantEffectiveScopeId(scopeMode, selectedProjectId, preservedAssistantProjectId);
  const chatEnabled = actor?.aiPolicy?.chat !== false;
  const hasChatMessages = messages.length > 0 || failedDrafts.length > 0;
  const hasExternalTokens = useMemo(
    () => tokens.some((t) => !t.revokedAt),
    [tokens]
  );
  const channelCheckFeedback = aiConnection.receipt
    ? {
        tone: aiConnection.receipt.ok ? ('ok' as const) : ('error' as const),
        text: aiConnection.receipt.text,
      }
    : null;
  const connectionPresentation = useMemo(
    () =>
      resolveAssistantConnectionPresentation({
        chatEnabled,
        channel: aiConnection.channel,
        hasExternalTokens,
      }),
    [aiConnection.channel, chatEnabled, hasExternalTokens]
  );
  const historyRecheckAction = useMemo(
    () =>
      resolveAssistantHistoryRecheckAction({
        chatEnabled,
        channelOnline: aiConnection.online,
        hasChatMessages,
        connection: connectionPresentation,
      }),
    [chatEnabled, aiConnection.online, hasChatMessages, connectionPresentation]
  );

  useEffect(() => {
    if (!aiConnection.online && chatEnabled && actor) {
      void ensureSliceLoaded('tokens');
    }
  }, [aiConnection.online, chatEnabled, actor, accountGeneration, ensureSliceLoaded]);

  useEffect(() => {
    channelCheckSeqRef.current += 1;
    channelCheckBusyRef.current = false;
    setChannelCheckBusy(false);
  }, [accountGeneration, actor?.userId, aiConfigVersion]);

  const handleAssistantCardAction = useCallback(
    async (kind: AssistantCardActionKind) => {
      if (kind === 'goto_local_agent' || kind === 'goto_external_agent') {
        navigateToAgentSettings(kind === 'goto_local_agent' ? 'local' : 'external');
        if (typeof window !== 'undefined' && window.innerWidth <= 1000) {
          setAssistantOpen(false);
        }
        return;
      }
      if (channelCheckBusyRef.current || channelCheckBusy) return;
      const actionSession = getAiChannelSession();
      const opSeq = ++channelCheckSeqRef.current;
      const isOpCurrent = () =>
        channelCheckSeqRef.current === opSeq && isAiChannelSessionCurrent(actionSession);
      const applyResolution = (resolution: AssistantCardActionResolution) => {
        if (resolution.kind === 'discard' || !isOpCurrent()) return;
        if (resolution.kind === 'toast') {
          commitAiReceipt(
            { kind: 'local-verify', ok: true, text: resolution.message },
            actionSession
          );
          showToast(resolution.message);
          return;
        }
        if (resolution.kind === 'clear') {
          clearAiReceipt();
          return;
        }
        commitAiReceipt(
          {
            kind: kind === 'verify_local' ? 'local-verify' : 'recheck',
            ok: resolution.tone === 'ok',
            text: resolution.text,
          },
          actionSession
        );
      };
      channelCheckBusyRef.current = true;
      setChannelCheckBusy(true);
      clearAiReceipt();
      try {
        if (kind === 'verify_local') {
          let testOk = true;
          let testError = '';
          try {
            const res = await apiFetch<{ ok?: boolean; latencyMs?: number; error?: string }>(
              '/api/settings/local-agent/test',
              { method: 'POST', body: {} }
            );
            if (res.ok === false) {
              testOk = false;
              testError = res.error || '本机助手验证失败，请检查配置后重试。';
            }
          } catch (err) {
            testOk = false;
            testError =
              err instanceof Error && err.message
                ? err.message
                : '本机助手验证失败，请检查配置后重试。';
          }
          if (!isOpCurrent()) return;
          const readback = await readbackAiChannel({
            affectedSource: 'local',
            expectedSession: actionSession,
          });
          if (!isOpCurrent() || readback.outcome === 'stale') return;
          applyResolution(
            resolveAssistantLocalVerifyResolution({
              sessionCurrent: isOpCurrent(),
              testOk,
              testError,
              refreshOutcome: readback.outcome,
              channel: readback.channel,
            })
          );
          return;
        }
        const readback = await readbackAiChannel({
          affectedSource: 'active',
          expectedSession: actionSession,
        });
        if (!isOpCurrent()) return;
        applyResolution(
          resolveAssistantRecheckResolution({
            sessionCurrent: isOpCurrent(),
            refreshOutcome: readback.outcome,
            channel: readback.channel,
          })
        );
      } finally {
        if (isOpCurrent()) {
          channelCheckBusyRef.current = false;
          setChannelCheckBusy(false);
        }
      }
    },
    [
      channelCheckBusy,
      clearAiReceipt,
      commitAiReceipt,
      getAiChannelSession,
      isAiChannelSessionCurrent,
      navigateToAgentSettings,
      readbackAiChannel,
      setAssistantOpen,
      showToast,
    ]
  );
  const viewLabel = VIEW_LABELS[activeView] ?? activeView;
  const normalizedSubLabel = viewSubLabel.trim();
  const screenAwarenessLabel =
    normalizedSubLabel && normalizedSubLabel !== viewLabel
      ? `屏幕感知 · ${viewLabel} · ${normalizedSubLabel}`
      : `屏幕感知 · ${viewLabel}`;

  const [round, setRound] = useState<{ messageId: number; ids: string[]; roundId?: string } | null>(null);
  const [completed, setCompleted] = useState<string[]>([]);
  const locked = useRef(false);
  const generation = useRef(0);
  const request = useRef(0);
  const activeJobRef = useRef<ActiveJobState | null>(null);
  const effectiveScopeRef = useRef(effectiveScopeId);
  effectiveScopeRef.current = effectiveScopeId;
  React.useLayoutEffect(() => { activeJobRef.current = activeJob; }, [activeJob]);
  const finishingJobsRef = useRef<Set<string>>(new Set());
  const settledJobsRef = useRef(createBoundedIdSet(100));
  const quoteJobTrackerRef = useRef<QuoteJobTracker>(createQuoteJobTracker(100));
  const submittingScopeRef = useRef<string | null>(null);
  const submittingQuotedRef = useRef(false);
  const earlyTerminalRef = useRef(new Map<string, { type: string; data: Record<string, unknown>; scopeId: string }>());
  const markFinishingJob = useCallback((jobId: string) => {
    const set = finishingJobsRef.current;
    set.add(jobId);
    while (set.size > 100) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
    }
  }, []);
  const optimisticDraftRef = useRef<OptimisticDraft | null>(null);
  const recoveryRef = useRef<JobRecoveryController | null>(null);
  const hasMountedScopeRef = useRef(false);
  const sseStatusRef = useRef(sseStatus);
  sseStatusRef.current = sseStatus;
  const accountKey = `${actor?.userId ?? ''}|${accountGeneration}`;
  const prevAccountKeyRef = useRef(accountKey);
  const inbox = useMemo(() => pending.filter(i => i.status === 'pending' && !completed.includes(i.id)), [pending, completed]);
  const liveInbox = useRef(inbox);
  React.useLayoutEffect(() => { liveInbox.current = inbox; }, [inbox]);
  React.useLayoutEffect(() => {
    setScopeMode('global');
  }, [actor?.userId, accountGeneration]);
  React.useLayoutEffect(() => {
    const isInitialMount = !hasMountedScopeRef.current;
    hasMountedScopeRef.current = true;
    const accountChanged = prevAccountKeyRef.current !== accountKey; prevAccountKeyRef.current = accountKey;
    setRound(null);
    setMessages([]);
    setSelectedIds([]);
    setEditingId(null);
    setShowEarlierPending(false);
    setBulkFeedback(null);
    setSending(false);
    setActiveJob(null);
    setJobNotice(null);
    setAllowDirectApply(false);
    if (accountChanged) setFailedDrafts([]);
    if (accountChanged) quoteJobTrackerRef.current.clearAll();
    else if (activeJobRef.current?.hasQuote) {
      quoteJobTrackerRef.current.invalidateJob(activeJobRef.current.jobId);
      releaseQuoteSourceMeta(`job:${activeJobRef.current.jobId}`);
    }
    submittingQuotedRef.current = false;
    setInput('');
    setAttachedImages([]);
    setTextAttachments([]);
    setRefProjectIds([]);
    if (!isInitialMount) {
      clearQuoteChip();
    }
    optimisticDraftRef.current = null;
    earlyTerminalRef.current.clear();
    historyLoadSeqRef.current += 1;
    recoveryRef.current?.reset();
    return () => { generation.current++; request.current++; historyRequestRef.current++; activeRequestRef.current++; };
  }, [actor?.userId, accountGeneration, effectiveScopeId]);

  // 引用发送上下文：账号/会话/视图/项目/业务焦点/代次绑定；统一代次变化即清提示并丢弃晚到回调。
  const quoteSendContext = useMemo<PanelQuoteContext>(() => ({ userId: actor?.userId ?? null, accountGeneration, scopeId: effectiveScopeId, view: activeView, projectId: selectedProjectId, focusedEntityKey: focusedEntity ? `${focusedEntity.type}:${focusedEntity.id}` : null, generation: quoteContextGeneration }), [actor?.userId, accountGeneration, effectiveScopeId, activeView, selectedProjectId, focusedEntity, quoteContextGeneration]);
  const quoteSendContextRef = useRef<PanelQuoteContext>(quoteSendContext);
  quoteSendContextRef.current = quoteSendContext;
  const quoteChipRef = useRef<QuoteChipState | null>(null);
  quoteChipRef.current = quoteChip;
  useEffect(() => {
    setJobNotice(null);
    releaseQuoteSourceMeta('notice:422');
    const current = activeJobRef.current;
    const scopeKey = `${accountKey}|${effectiveScopeRef.current}`;
    quoteJobTrackerRef.current.invalidateForScope(scopeKey, current?.hasQuote ? current.jobId : null);
    if (current?.hasQuote) {
      releaseQuoteSourceMeta(`job:${current.jobId}`);
      setActiveJob(null); setSending(false); optimisticDraftRef.current = null;
    } else if (!current && submittingQuotedRef.current) {
      setSending(false); submittingScopeRef.current = null; submittingQuotedRef.current = false;
    }
  }, [quoteContextGeneration]);
  // 应用引用后聚焦助手输入框（保留已有草稿，绝不覆盖、绝不自动提交）
  const quoteApplySeq = quoteChip?.applySeq ?? 0;
  useEffect(() => {
    const el = composerTextareaRef.current;
    if (!quoteApplySeq || !el) return;
    el.focus();
    try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ }
  }, [quoteApplySeq]);

  const currentProject = useMemo(
    () => projects.find((p) => p.id === scopeProjectId) ?? null,
    [projects, scopeProjectId]
  );

  const referenceableProjects = useMemo(
    () => projects.filter((p) => p.status !== 'archived' && p.ai_scope_policy !== 'isolated'),
    [projects]
  );

  const activeChangeCount = useMemo(() => {
    if (changes.length > 1 || showChangesDrawer) {
      return changes.filter((c) => !c.undone).length;
    }
    return Math.max(recentChangeCount, changes.filter((c) => !c.undone).length);
  }, [changes, recentChangeCount, showChangesDrawer]);

  // Fall back to global scope when the project selection disappears
  useEffect(() => {
    if (scopeMode === 'project' && !scopeProjectId) setScopeMode('global');
  }, [scopeMode, scopeProjectId]);

  // Sync draft prefill from Notes "交给 AI" or Calendar "交给右侧助手拆解"
  useEffect(() => {
    if (assistantDraftPrefill) {
      setInput(assistantDraftPrefill);
      setAssistantDraftPrefill('');
      composerTextareaRef.current?.focus();
    }
  }, [assistantDraftPrefill, setAssistantDraftPrefill]);

  // Drop selections that are no longer pending
  useEffect(() => {
    setSelectedIds((prev) => {
      const next = prev.filter((id) => inbox.some((i) => i.id === id));
      return next.length === prev.length ? prev : next;
    });
    setEditingId((prev) => (prev && inbox.some((i) => i.id === prev) ? prev : null));
  }, [inbox]);

  // Close the "+" popover on outside click / Escape
  useEffect(() => {
    if (plusOpen === 'closed') return;
    const onDown = (e: MouseEvent) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target as Node)) {
        setPlusOpen('closed');
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPlusOpen('closed');
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [plusOpen]);

  // Load chat history for current scope
  useEffect(() => {
    if (!chatEnabled) {
      setMessages([]);
      return;
    }
    const initial = historyRequestRef.current;
    const historySeq = ++historyLoadSeqRef.current;
    let active = true;
    void (async () => {
      try {
        const res = await apiFetch<{ messages: ChatMessageItem[] }>(
          `/api/ai/chat?scopeId=${encodeURIComponent(effectiveScopeId)}`
        );
        if (shouldApplyHistoryLoad(active, initial, historyRequestRef.current, historySeq, historyLoadSeqRef.current)) {
          setMessages(res.messages);
        }
      } catch {
        if (shouldApplyHistoryLoad(active, initial, historyRequestRef.current, historySeq, historyLoadSeqRef.current)) {
          setMessages([]);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [effectiveScopeId, actor?.userId, accountGeneration, chatEnabled]);

  const adoptJobFromView = useCallback((job: AiJobPublicView, scopeId: string): boolean => {
    if (job.status !== 'queued' && job.status !== 'running') return false;
    const jobId = job.jobId || job.id;
    if (settledJobsRef.current.has(jobId) || quoteJobTrackerRef.current.isInvalidated(jobId)) return false;
    if (quoteJobTrackerRef.current.isQuoted(jobId) && !quoteJobTrackerRef.current.matchesGeneration(jobId, quoteSendContextRef.current.generation)) {
      quoteJobTrackerRef.current.invalidateJob(jobId);
      return false;
    }
    if (activeJobRef.current && activeJobRef.current.jobId !== jobId) return false;
    // Do NOT bump historyLoadSeqRef here: adopting a running job issues no replacement history GET,
    // so the initial mount history load must still be allowed to populate prior messages.
    setActiveJob({
      jobId,
      scopeId: job.scopeId || scopeId,
      status: job.status,
      stage: job.stage || 'queued',
      detail: job.detail || '正在排队等待个人 Agent…',
      round: job.round || 1,
      startedAt: job.startedAt || new Date().toISOString(),
      elapsedMs: job.elapsedMs || 0,
      userPreview: job.userPreview || '',
      quoteGeneration: quoteSendContextRef.current.generation,
      hasQuote: quoteJobTrackerRef.current.isQuoted(jobId),
    });
    setSending(true);
    return true;
  }, []);

  const applyJobDone = useCallback(
    async (jobId: string, scopeId: string, result: AiJobPublicView['result']) => {
      releaseQuoteSourceMeta(`job:${jobId}`);
      releaseQuoteSourceMeta('notice:422');
      settledJobsRef.current.mark(jobId);
      if (quoteJobTrackerRef.current.isInvalidated(jobId)) return;
      if (finishingJobsRef.current.has(jobId)) return;
      // A successful right-sidebar reply proves the channel is usable; re-read authoritative status
      // so the header never stays stuck on offline/unverified after a real answer.
      void readbackAiChannel({ affectedSource: 'active' });
      if (scopeId !== effectiveScopeRef.current) {
        void refreshSlicesCoordinated(['inbox']);
        return;
      }
      const startSession = getAccountSession();
      const startLocalGen = generation.current;
      const startQuoteGen = quoteSendContextRef.current.generation;
      const isQuotedJob = Boolean(activeJobRef.current?.jobId === jobId ? activeJobRef.current.hasQuote : quoteJobTrackerRef.current.isQuoted(jobId));
      const historySeq = ++historyLoadSeqRef.current;
      const isCurrentActive = !activeJobRef.current || activeJobRef.current.jobId === jobId;
      setActiveJob((prev) => (prev?.jobId === jobId ? null : prev));
      if (isCurrentActive) {
        setSending(false);
        setJobNotice(null);
        optimisticDraftRef.current = null;
      }
      markFinishingJob(jobId);
      try {
        const refreshed = await apiFetch<{ messages: ChatMessageItem[]; roundId?: string | null }>(
          `/api/ai/chat?scopeId=${encodeURIComponent(scopeId)}`
        );
        const curSession = getAccountSession();
        const isScopeCurrent =
          curSession.generation === startSession.generation &&
          curSession.userId === startSession.userId &&
          startLocalGen === generation.current &&
          (!isQuotedJob || startQuoteGen === quoteSendContextRef.current.generation) &&
          !quoteJobTrackerRef.current.isInvalidated(jobId) &&
          scopeId === effectiveScopeRef.current;
        if (!isScopeCurrent) {
          return;
        }
        // Refresh invalidation runs independently for every valid committed receipt.
        if (result?.appliedReceipts && result.appliedReceipts.length > 0) {
          void refreshSlicesCoordinated(['projects', 'tasks', 'events', 'notes', 'changes']);
          showToast(`已执行 ${result.appliedReceipts.length} 项修改（可一键撤销）`);
        } else if (result?.reply) {
          showToast('助手已回复');
        }
        if (result?.suggestions && result.suggestions.length > 0) {
          void refreshSlicesCoordinated(['inbox']);
        }
        // Only the latest history request may update messages, focus, and selection state.
        if (historySeq !== historyLoadSeqRef.current) {
          return;
        }
        setMessages(refreshed.messages);
        const ids = (result?.suggestions ?? [])
          .map((s) => s?.id)
          .filter((id): id is string => typeof id === 'string' && !!id.trim());
        if (ids.length > 0) setSelectedIds([]);
        const reply =
          (result?.messageId != null
            ? refreshed.messages.find((m) => m.id === result.messageId)
            : undefined) ?? refreshed.messages.at(-1);
        const messageMatched =
          (result?.messageId != null && reply?.id === result.messageId) ||
          (!!result?.roundId && refreshed.roundId === result.roundId) ||
          (!!result?.createdAt &&
            reply?.createdAt === result.createdAt &&
            reply?.content === result.reply);
        if (
          actor?.userId &&
          reply?.role === 'assistant' &&
          reply.scopeId === scopeId &&
          messageMatched
        ) {
          setAssistantFocusRound(null);
          if (ids.length && new Set(ids).size === ids.length) {
            setRound({ messageId: reply.id, ids, roundId: result?.roundId });
          } else {
            setRound(null);
          }
        }
        if (result?.toolTrace && result.toolTrace.length > 0 && result.createdAt) {
          const trace = result.toolTrace;
          const ts = result.createdAt;
          setToolTraceByMsgTs((prev) => ({ ...prev, [ts]: trace }));
        }
        if (result?.suggestionNotice) {
          const hasAnySuccess =
            (result.appliedReceipts?.length ?? 0) > 0 || (result.suggestions?.length ?? 0) > 0;
          setJobNotice(
            hasAnySuccess
              ? result.suggestionNotice
              : `${result.suggestionNotice} 未生成可确认的建议，数据未改动。`
          );
        }
      } catch {
        const curSession = getAccountSession();
        if (
          curSession.generation === startSession.generation &&
          curSession.userId === startSession.userId &&
          startLocalGen === generation.current &&
          (!isQuotedJob || startQuoteGen === quoteSendContextRef.current.generation) &&
          !quoteJobTrackerRef.current.isInvalidated(jobId) &&
          scopeId === effectiveScopeRef.current
        ) {
          if (result?.appliedReceipts && result.appliedReceipts.length > 0) {
            void refreshSlicesCoordinated(['projects', 'tasks', 'events', 'notes', 'changes']);
          }
          if (result?.suggestions && result.suggestions.length > 0) {
            void refreshSlicesCoordinated(['inbox']);
          }
          showToast('任务已完成，但会话历史读取失败，请稍后刷新核对', 'error');
        }
      }
    },
    [actor?.userId, readbackAiChannel, refreshSlice, refreshSlicesCoordinated, releaseQuoteSourceMeta, showToast]
  );

  const runFailureChannelReadback = useCallback(
    (kind: 'chat-failure' | 'submit-error', failureText: string, extraCurrent?: () => boolean) => {
      const failSession = getAiChannelSession();
      const isCurrent = () =>
        isAiChannelSessionCurrent(failSession) && (extraCurrent ? extraCurrent() : true);
      void readbackAiChannel({
        affectedSource: 'active',
        expectedSession: failSession,
      }).then((readback) => {
        if (!isCurrent() || readback.outcome === 'stale') return;
        const resolution = resolveChannelFailureReadbackResolution({
          sessionCurrent: isCurrent(),
          refreshOutcome: readback.outcome,
          channel: readback.channel,
          failureText,
        });
        if (resolution.kind === 'discard' || !isCurrent()) return;
        if (resolution.kind === 'clear') clearAiReceipt();
        else if (resolution.kind === 'feedback') {
          commitAiReceipt({ kind, ok: false, text: resolution.text }, failSession);
        }
      });
    },
    [clearAiReceipt, commitAiReceipt, getAiChannelSession, isAiChannelSessionCurrent, readbackAiChannel]
  );

  const applyJobFailure = useCallback(
    (jobId: string, scopeId: string, errorMessage: string) => {
      releaseQuoteSourceMeta(`job:${jobId}`);
      releaseQuoteSourceMeta('notice:422');
      settledJobsRef.current.mark(jobId);
      if (quoteJobTrackerRef.current.isInvalidated(jobId)) return;
      runFailureChannelReadback('chat-failure', errorMessage || '发送失败（通道异常）');
      if (scopeId !== effectiveScopeRef.current) return;
      const current = activeJobRef.current;
      if (current && (current.jobId !== jobId || (current.hasQuote && current.quoteGeneration !== quoteSendContextRef.current.generation))) return;
      const draft = optimisticDraftRef.current;
      setActiveJob((prev) => (prev?.jobId === jobId ? null : prev));
      setSending(false);
      setJobNotice(null);
      optimisticDraftRef.current = null;
      if (finishingJobsRef.current.has(jobId)) return;
      markFinishingJob(jobId);
      const text = errorMessage || '发送失败（通道异常）';
      if (scopeId === effectiveScopeRef.current) {
        const content =
          (current?.jobId === jobId ? current?.userPreview : '') || draft?.content || '';
        if (content) {
          const ctxNow = quoteSendContextRef.current;
          const failed: FailedDraft = {
            tempId: `failed-${Date.now()}-${failedIdRef.current++}`,
            content,
            images: draft?.images ?? [],
            texts: draft?.texts ?? [],
            refProjectIds: draft?.refProjectIds ?? [],
            errorText: text,
            createdAt: new Date().toISOString(),
            userId: ctxNow.userId, accountGeneration: ctxNow.accountGeneration, scopeId: ctxNow.scopeId,
            view: ctxNow.view, projectId: ctxNow.projectId, focusedEntityKey: ctxNow.focusedEntityKey,
            quoteContextGeneration: ctxNow.generation, quoteRef: draft?.quoteRef ?? null,
          };
          setFailedDrafts((prev) => [...prev, failed]);
        }
        showToast(text, 'error');
      }
    },
    [releaseQuoteSourceMeta, runFailureChannelReadback, showToast]
  );

  const applyJobCancelled = useCallback((jobId: string, scopeId: string) => {
    releaseQuoteSourceMeta(`job:${jobId}`);
    releaseQuoteSourceMeta('notice:422');
    settledJobsRef.current.mark(jobId);
    if (quoteJobTrackerRef.current.isInvalidated(jobId)) return;
    if (scopeId !== effectiveScopeRef.current) return;
    const current = activeJobRef.current;
    if (current && (current.jobId !== jobId || (current.hasQuote && current.quoteGeneration !== quoteSendContextRef.current.generation))) return;
    setActiveJob((prev) => (prev?.jobId === jobId ? null : prev));
    setSending(false);
    setRound(null);
    setJobNotice('已手动停止');
    optimisticDraftRef.current = null;
    if (finishingJobsRef.current.has(jobId)) return;
    markFinishingJob(jobId);
  }, [markFinishingJob, releaseQuoteSourceMeta]);

  const cancelActiveJob = useCallback(async () => {
    const job = activeJobRef.current;
    if (!job || stoppingJobId === job.jobId) return;
    const id = job.jobId;
    const scopeForCancel = job.scopeId;
    const cancelSession = getAccountSession();
    const cancelLocalGen = generation.current; const cancelQuoteGen = quoteSendContextRef.current.generation;
    const isCancelCurrent = () => {
      const cur = getAccountSession();
      return (
        cur.generation === cancelSession.generation &&
        cur.userId === cancelSession.userId &&
        cancelLocalGen === generation.current &&
        (!job.hasQuote || cancelQuoteGen === quoteSendContextRef.current.generation) &&
        scopeForCancel === effectiveScopeRef.current &&
        activeJobRef.current?.jobId === id
      );
    };
    setStoppingJobId(id);
    setJobNotice('正在停止…');
    try {
      const res = await apiFetch<{ ok: true; jobId: string; status: string }>(
        `/api/ai/jobs/${encodeURIComponent(id)}/cancel`,
        { method: 'POST', body: {} }
      );
      if (!isCancelCurrent()) return;
      if (res.status === 'cancelled') {
        releaseQuoteSourceMeta(`job:${id}`);
        settledJobsRef.current.mark(id);
        markFinishingJob(id);
        setActiveJob((prev) => (prev?.jobId === id ? null : prev));
        setSending(false);
        setRound(null);
        setJobNotice('已手动停止');
        optimisticDraftRef.current = null;
        showToast('已手动停止');
      } else {
        setJobNotice(null);
      }
    } catch {
      if (!isCancelCurrent()) return;
      try {
        const check = await apiFetch<{ ok: true; job: AiJobPublicView }>(
          `/api/ai/jobs/${encodeURIComponent(id)}`
        );
        if (!isCancelCurrent()) return;
        const action = resolveCancelFailureAction(check.job.status, Boolean(check.job.result));
        if (action === 'done') {
          setJobNotice(null);
          void applyJobDone(id, check.job.scopeId || job.scopeId, check.job.result ?? null);
          return;
        }
        if (action === 'failed') {
          setJobNotice(null);
          applyJobFailure(id, check.job.scopeId || job.scopeId, check.job.errorMessage || '任务已失败');
          return;
        }
        if (action === 'cancelled') {
          applyJobCancelled(id, check.job.scopeId || job.scopeId);
          return;
        }
      } catch {
        if (!isCancelCurrent()) return;
        // fall through to error toast while keeping draft intact
      }
      if (!isCancelCurrent()) return;
      setJobNotice(null);
      showToast('停止任务失败，请稍后重试', 'error');
    } finally {
      setStoppingJobId((prev) => (prev === id ? null : prev));
    }
  }, [stoppingJobId, markFinishingJob, applyJobDone, applyJobFailure, applyJobCancelled, releaseQuoteSourceMeta, showToast]);

  // Per-job recovery: one disconnect period per job; connected clears any pending retry.
  useEffect(() => {
    recoveryRef.current?.sync(activeJob?.jobId ?? null, sseStatus);
  }, [sseStatus, activeJob?.jobId]);

  // Restore any in-flight async job after refresh / scope switch.
  useEffect(() => {
    if (!actor?.userId || !chatEnabled) return;
    let disposed = false;
    const scope = effectiveScopeId;
    const scopeKey = `${accountKey}|${scope}`;
    const requestAtStart = activeRequestRef.current;
    void (async () => {
      if (quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) return;
      try {
        const res = await apiFetch<{ ok: true; job: AiJobPublicView | null }>(
          `/api/ai/jobs/active?scopeId=${encodeURIComponent(scope)}`
        );
        if (disposed || requestAtStart !== activeRequestRef.current || quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) return;
        if (res.job && (res.job.status === 'queued' || res.job.status === 'running')) {
          adoptJobFromView(res.job, scope);
        }
      } catch {
        // ignore restore errors
      }
    })();
    return () => {
      disposed = true;
    };
  }, [actor?.userId, chatEnabled, effectiveScopeId, accountGeneration, adoptJobFromView]);

  // Subscribe to live AI job SSE events + reconnect + visibilitychange targeted lookup.
  useEffect(() => {
    if (!shouldSubscribeAiJobRecovery(actor?.userId, chatEnabled)) return;
    let disposed = false;
    const lookup = async (): Promise<RecoveryLookupOutcome> => {
      let failed = false;
      let reachedTerminal = false;
      const stale = (): RecoveryLookupOutcome => ({ failed, reachedTerminal, hasActiveJob: false, stale: true });
      const lookupSession = getAccountSession();
      const lookupLocalGen = generation.current;
      const lookupReqSeq = request.current;
      const isLookupCurrent = (expectedJobId?: string, expectedScope?: string) => {
        const cur = getAccountSession();
        if (disposed) return false;
        if (cur.generation !== lookupSession.generation || cur.userId !== lookupSession.userId) return false;
        if (lookupLocalGen !== generation.current) return false;
        if (expectedScope && expectedScope !== effectiveScopeRef.current) return false;
        if (expectedJobId && activeJobRef.current?.jobId !== expectedJobId) return false;
        return true;
      };
      try {
        const current = activeJobRef.current;
        if (current) {
          if (quoteJobTrackerRef.current.isInvalidated(current.jobId)) return stale();
          const res = await apiFetch<{ ok: true; job: AiJobPublicView }>(
            `/api/ai/jobs/${encodeURIComponent(current.jobId)}`
          );
          if (!isLookupCurrent(current.jobId, current.scopeId) || quoteJobTrackerRef.current.isInvalidated(current.jobId)) return stale();
          const job = res.job;
          if (job.status === 'completed') {
            reachedTerminal = true;
            void applyJobDone(current.jobId, job.scopeId || current.scopeId, job.result ?? null);
          } else if (job.status === 'failed') {
            reachedTerminal = true;
            applyJobFailure(current.jobId, job.scopeId || current.scopeId, job.errorMessage || '发送失败（通道异常）');
          } else if (job.status === 'cancelled') {
            reachedTerminal = true;
            applyJobCancelled(current.jobId, job.scopeId || current.scopeId);
          }
        } else {
          const scope = effectiveScopeRef.current;
          const scopeKey = `${accountKey}|${scope}`;
          if (quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) return stale();
          const res = await apiFetch<{ ok: true; job: AiJobPublicView | null }>(
            `/api/ai/jobs/active?scopeId=${encodeURIComponent(scope)}`
          );
          if (!isLookupCurrent(undefined, scope)) return stale();
          // Never let a stale no-ID active lookup override a newer submit or active job.
          if (request.current !== lookupReqSeq || activeJobRef.current || quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) return stale();
          if (res.job && (res.job.status === 'queued' || res.job.status === 'running')) adoptJobFromView(res.job, scope);
        }
      } catch {
        failed = true;
      }
      return { failed, reachedTerminal, hasActiveJob: Boolean(activeJobRef.current) };
    };
    const recovery = createJobRecoveryController({ lookup });
    recoveryRef.current = recovery;
    recovery.sync(activeJobRef.current?.jobId ?? null, sseStatusRef.current);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') recovery.foreground(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unsubscribe = subscribeAiJobEvent((type, d) => {
      if (type === 'sse.reconnected') {
        recovery.reconnect();
        return;
      }
      const jobId = String(d.jobId ?? '');
      if (!jobId || quoteJobTrackerRef.current.isInvalidated(jobId)) return;
      if (type === 'ai.job_progress' || type === 'ai.job.progress') {
        setActiveJob((prev) => {
          if (!prev || prev.jobId !== jobId) return prev;
          return {
            ...prev,
            status: d.status === 'queued' ? 'queued' : 'running',
            stage: typeof d.stage === 'string' && d.stage ? d.stage : prev.stage,
            detail: typeof d.detail === 'string' && d.detail ? d.detail : prev.detail,
            round: typeof d.round === 'number' && d.round > 0 ? d.round : prev.round,
            elapsedMs: typeof d.elapsedMs === 'number' ? d.elapsedMs : prev.elapsedMs,
          };
        });
        return;
      }
      const current = activeJobRef.current;
      const scopeId = String(d.scopeId ?? current?.scopeId ?? effectiveScopeRef.current);
      if (!current) {
        // Buffer full pre-202 terminal event so failure/draft/receipts are never dropped.
        if (shouldBufferEarlyTerminal(submittingScopeRef.current, scopeId, effectiveScopeRef.current)) {
          settledJobsRef.current.mark(jobId);
          earlyTerminalRef.current.set(jobId, { type, data: d, scopeId });
        }
        return;
      }
      if (current.jobId !== jobId) return;
      if (current.hasQuote && current.quoteGeneration !== quoteSendContextRef.current.generation) return;
      const terminal = classifyTerminalJobEvent(type);
      if (terminal) recovery.terminal();
      if (terminal === 'done') {
        void applyJobDone(jobId, scopeId, normalizeJobDoneResult(d));
      } else if (terminal === 'failed') {
        applyJobFailure(
          jobId,
          scopeId,
          typeof d.errorMessage === 'string' && d.errorMessage ? d.errorMessage : '发送失败（通道异常）'
        );
      } else if (terminal === 'cancelled') {
        applyJobCancelled(jobId, scopeId);
      }
    });
    return () => {
      disposed = true;
      recovery.dispose();
      if (recoveryRef.current === recovery) recoveryRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribe();
    };
  }, [actor?.userId, chatEnabled, subscribeAiJobEvent, adoptJobFromView, applyJobDone, applyJobFailure, applyJobCancelled]);

  // One-shot inactivity lookup 45s after the last active-job progress (controller owns the timer).
  useEffect(() => {
    recoveryRef.current?.touch();
  }, [activeJob?.jobId, activeJob?.scopeId, activeJob?.stage, activeJob?.detail, activeJob?.round, activeJob?.elapsedMs]);

  // Focus a top3-fill / smart-schedule round: clear any ai_chat round, open pending section, show all and scroll to top.
  useEffect(() => {
    if (!assistantFocusRound) return;
    setRound(null);
    setScopeMode('global');
    clearPreservedAssistantProject();
    setPendingCollapsed(false);
    setShowEarlierPending(false);
    setShowAllPending(true);
    const el = scrollAreaRef.current;
    if (el) el.scrollTop = 0;
  }, [assistantFocusRound?.nonce]);

  const latestActiveBatch = useMemo(
    () => changes.find((b) => !b.undone) ?? null,
    [changes]
  );
  const latestActiveBatchId = latestActiveBatch?.id ?? null;

  const pendingPreviewLimit = hasChatMessages ? 1 : 2;


  // WP2.5: collapse pending preview back to the compact limit when the queue shrinks
  useEffect(() => {
    if (inbox.length <= pendingPreviewLimit) setShowAllPending(false);
  }, [inbox.length, pendingPreviewLimit]);

  // Keep the newest conversation bubble visible after send / retry / response updates
  const prevScrollStateRef = useRef({ messages: 0, failedDrafts: 0, sending: false });
  useEffect(() => {
    const prev = prevScrollStateRef.current;
    const messagesIncreased = messages.length > prev.messages;
    const failedIncreased = failedDrafts.length > prev.failedDrafts;
    const sendingStarted = sending && !prev.sending;
    prevScrollStateRef.current = {
      messages: messages.length,
      failedDrafts: failedDrafts.length,
      sending,
    };
    if (showChangesDrawer) return;
    if (messagesIncreased || failedIncreased || sendingStarted) {
      const el = scrollAreaRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, failedDrafts.length, sending, showChangesDrawer]);

  // Keep the live async progress bubble (stage / elapsed / stop button) fully visible
  useEffect(() => {
    if (!activeJob || showChangesDrawer) return;
    const el = scrollAreaRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeJob?.jobId, activeJob?.stage, activeJob?.detail, activeJob?.round, activeJob?.elapsedMs, showChangesDrawer]);


  const addImageFile = useCallback(
    async (file: File) => {
      if (attachedImages.length >= 4) {
        showToast('单条消息最多附加 4 张图片', 'error');
        return;
      }
      try {
        const dataUrl = await compressPastedImage(file);
        setAttachedImages((prev) => [...prev, dataUrl]);
        showToast('已压缩并附加截图');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '图片处理失败', 'error');
      }
    },
    [attachedImages.length, showToast]
  );

  const addTextFile = useCallback(
    async (file: File) => {
      const text = await file.text();
      setTextAttachments((prev) => [...prev.slice(-3), { label: file.name, text: text.slice(0, 30_000) }]);
      showToast(`已附加文本「${file.name}」`);
    },
    [showToast]
  );

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      for (const file of Array.from(files)) {
        if (file.type.startsWith('image/')) await addImageFile(file);
        else await addTextFile(file);
      }
    },
    [addImageFile, addTextFile]
  );

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (!file) continue;
        e.preventDefault();
        await addImageFile(file);
      }
    }
  };

  const handleUploadTextFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    await handleFiles(files);
    e.target.value = '';
  };

  const handleUploadImageFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      await addImageFile(file);
    }
    e.target.value = '';
  };

  const failedLabelFor = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : '';
    const lower = raw.toLowerCase();
    if (raw.includes('离线') || lower.includes('offline')) return '发送失败（通道离线）';
    if (raw.includes('超时') || lower.includes('timed out') || lower.includes('timeout')) {
      return '发送失败（响应超时）';
    }
    return '发送失败（通道异常）';
  };

  const submitMessage = async (
    text: string,
    withAttachments: boolean,
    override?: {
      images: string[];
      texts: Array<{ label: string; text: string }>;
      refProjectIds: string[];
      failedTempId?: string;
    }
  ) => {
    const fromRetry = Boolean(override);
    const failedId = override?.failedTempId;
    const message = text.trim();
    const images = override ? override.images : withAttachments ? attachedImages : [];
    const texts = override ? override.texts : withAttachments ? textAttachments : [];
    const refs = override ? override.refProjectIds : withAttachments ? refProjectIds : [];
    if (!message && images.length === 0 && texts.length === 0) return;
    if (locked.current || sending) return;
    const submitContext = quoteSendContextRef.current;
    // 保护分支在附件处理、配额、通道与派发前结束：隔离/未确认来源只保留内存提示与纯问题草稿。
    const quoteDecision = decideQuoteSend(quoteChipRef.current, submitContext);
    if (quoteDecision === 'blocked_isolated' || quoteDecision === 'blocked_unverified') {
      clearQuoteChip();
      setJobNotice(quoteDecision === 'blocked_isolated' ? ISOLATED_QUOTE_NOTICE : QUOTE_SOURCE_UNVERIFIED_NOTICE);
      if (fromRetry) { setInput(message); if (failedId) setFailedDrafts((prev) => prev.filter((x) => x.tempId === failedId)); }
      return;
    }
    const sendQuote = quoteDecision === 'send_with_quote' ? quoteChipRef.current : null;
    const quoteRef = sendQuote?.source ? { applySeq: sendQuote.applySeq, sourceKey: quoteSourceKey(sendQuote.source) } : null;
    const token = ++request.current;
    const scopeForRequest = effectiveScopeId;
    setAssistantFocusRound(null);
    setRound(null);
    setJobNotice(null);
    releaseQuoteSourceMeta('notice:422');
    submittingScopeRef.current = scopeForRequest;
    submittingQuotedRef.current = Boolean(sendQuote);
    const releasePendingSubmit = sendQuote
      ? quoteJobTrackerRef.current.beginPendingSubmit(`${accountKey}|${scopeForRequest}`)
      : null;
    setSending(true);
    setShowChangesDrawer(false);
    const turnAllowDirectApply = Boolean(allowDirectApply);
    setAllowDirectApply(false);
    try {
      const res = await apiFetch<{
        ok: true;
        jobId: string;
        status: string;
        scopeId: string;
        stage?: string;
        detail?: string;
        startedAt?: string;
      }>('/api/ai/jobs', {
        method: 'POST',
        body: {
          scopeId: scopeForRequest,
          message,
          allowDirectApply: turnAllowDirectApply,
          model: selectedModel || undefined,
          images,
          textAttachments: texts,
          referencedProjectIds: refs,
          uiContext: {
            view: activeView,
            subView: viewSubLabel || undefined,
            projectId: selectedProjectId,
            focusedEntityType: focusedEntity?.type ?? (selectedProjectId ? 'project' : null),
            focusedEntityId: focusedEntity?.id ?? selectedProjectId ?? null,
            calendarRange: activeView === 'calendar' ? calendarRange : null,
            selectedQuote: sendQuote?.text || undefined,
            selectedQuoteSource: sendQuote?.source ?? undefined,
          },
        },
      });
      const quoteStale = Boolean(sendQuote) && !isQuoteContextCurrent(submitContext, quoteSendContextRef.current);
      if (quoteStale) {
        quoteJobTrackerRef.current.invalidateJob(res.jobId);
        earlyTerminalRef.current.delete(res.jobId);
        releaseQuoteSourceMeta(`job:${res.jobId}`);
        if (activeJobRef.current?.jobId === res.jobId) {
          setActiveJob(null);
          setSending(false);
          optimisticDraftRef.current = null;
        } else if (token === request.current && !activeJobRef.current) {
          setSending(false);
        }
      }
      if (token !== request.current || quoteStale) {
        releasePendingSubmit?.();
        return;
      }
      const preview = message || '[发送了图片/附件]';
      // Capture full draft BEFORE clearing inputs so early terminal failures can restore it.
      optimisticDraftRef.current = { content: preview, images, texts, refProjectIds: refs, quoteRef };
      const resolvedScope = res.scopeId || scopeForRequest;
      if (sendQuote) quoteJobTrackerRef.current.register(res.jobId, `${accountKey}|${resolvedScope}`, submitContext.generation);
      releasePendingSubmit?.();
      if (sendQuote?.source) recordQuoteSourceMeta(sendQuote.source, submitContext.generation, `job:${res.jobId}`);
      if (override?.failedTempId) setFailedDrafts((prev) => prev.filter((x) => x.tempId === failedId));
      if (withAttachments && !fromRetry) {
        setInput('');
        setAttachedImages([]);
        setTextAttachments([]);
        setRefProjectIds([]);
      }
      if (sendQuote && quoteChipRef.current?.applySeq === sendQuote.applySeq) clearQuoteChip();
      setAllowDirectApply(false);
      if (resolvePost202JobAction(settledJobsRef.current, res.jobId) === 'already_settled') {
        const scope = res.scopeId || scopeForRequest;
        const early = earlyTerminalRef.current.get(res.jobId);
        earlyTerminalRef.current.delete(res.jobId);
        if (early && early.scopeId === effectiveScopeRef.current) {
          const d = early.data;
          const terminal = classifyTerminalJobEvent(early.type);
          if (terminal === 'failed') {
            applyJobFailure(
              res.jobId,
              scope,
              typeof d.errorMessage === 'string' && d.errorMessage ? d.errorMessage : '发送失败（通道异常）'
            );
          } else if (terminal === 'cancelled') {
            applyJobCancelled(res.jobId, scope);
          } else {
            void applyJobDone(res.jobId, scope, normalizeJobDoneResult(d));
          }
        } else {
          // Authoritative fallback lookup if buffer missed the payload.
          void apiFetch<{ ok: true; job: AiJobPublicView }>(
            `/api/ai/jobs/${encodeURIComponent(res.jobId)}`
          )
            .then((chk) => {
              if (scope !== effectiveScopeRef.current || (Boolean(sendQuote) && !isQuoteContextCurrent(submitContext, quoteSendContextRef.current)) || quoteJobTrackerRef.current.isInvalidated(res.jobId)) return;
              if (chk.job.status === 'failed') {
                applyJobFailure(res.jobId, scope, chk.job.errorMessage || '发送失败（通道异常）');
              } else if (chk.job.status === 'cancelled') {
                applyJobCancelled(res.jobId, scope);
              } else {
                void applyJobDone(res.jobId, scope, chk.job.result ?? null);
              }
            })
            .catch(() => {
              if (Boolean(sendQuote) && !isQuoteContextCurrent(submitContext, quoteSendContextRef.current)) return;
              setSending(false);
              void refreshSlicesCoordinated(['inbox']);
            });
        }
        return;
      }
      setActiveJob({
        jobId: res.jobId,
        scopeId: resolvedScope,
        status: 'queued',
        stage: res.stage || 'queued',
        detail: res.detail || '正在排队等待个人 Agent…',
        round: 1,
        startedAt: res.startedAt || new Date().toISOString(),
        elapsedMs: 0,
        userPreview: preview,
        quoteGeneration: submitContext.generation,
        hasQuote: Boolean(sendQuote),
      });
      setSending(true);
    } catch (err) {
      releasePendingSubmit?.();
      if (token !== request.current || (Boolean(sendQuote) && !isQuoteContextCurrent(submitContext, quoteSendContextRef.current))) return;
      // 来源无法确认（服务端 422）：中性提示、保留/回填可编辑问题，严禁静默去掉引用自动重发
      const unverified = resolveQuoteSourceUnverified(err, message);
      if (unverified) {
        const unverifiedSource = sendQuote?.source ?? quoteChipRef.current?.source;
        if (unverifiedSource) recordQuoteSourceMeta(unverifiedSource, submitContext.generation, 'notice:422');
        setSending(false); setJobNotice(unverified.notice); setInput(unverified.prefill); clearQuoteChip(); composerTextareaRef.current?.focus();
        return;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === 'job_already_running') {
        const recSession = getAccountSession();
        const recLocalGen = generation.current;
        const scopeKey = `${accountKey}|${scopeForRequest}`;
        const isRecCurrent = () => {
          const cur = getAccountSession();
          return (
            cur.generation === recSession.generation &&
            cur.userId === recSession.userId &&
            recLocalGen === generation.current &&
            token === request.current &&
            scopeForRequest === effectiveScopeRef.current
          );
        };
        if (quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) {
          if (isRecCurrent()) {
            setSending(false);
            showToast('当前会话已有进行中的任务，请稍候', 'error');
          }
          return;
        }
        try {
          const activeRes = await apiFetch<{ ok: true; job: AiJobPublicView | null }>(
            `/api/ai/jobs/active?scopeId=${encodeURIComponent(scopeForRequest)}`
          );
          if (!isRecCurrent()) return;
          if (quoteJobTrackerRef.current.hasPendingSubmit(scopeKey)) {
            setSending(false);
            showToast('当前会话已有进行中的任务，请稍候', 'error');
            return;
          }
          if (activeRes.job && !activeJobRef.current && adoptJobFromView(activeRes.job, scopeForRequest)) {
            showToast('当前会话已有进行中的任务，已为你恢复进度');
            return;
          }
        } catch {
          if (!isRecCurrent()) return;
          // fall through
        }
        if (!isRecCurrent()) return;
        setSending(false);
        showToast('当前会话已有进行中的任务，请稍候', 'error');
        return;
      }
      setSending(false);
      showToast(failedLabelFor(err), 'error');
      runFailureChannelReadback('submit-error', failedLabelFor(err), () => token === request.current);
      // WP2.5: offline/validation failures are rejected before any DB write, so keep
      // the message as a client-only failed bubble with retry/delete actions.
      if (failedId) { setFailedDrafts((prev) => prev.map((x) => (x.tempId === failedId ? { ...x, errorText: failedLabelFor(err) } : x))); return; }
      const draft: FailedDraft = {
        tempId: `failed-${Date.now()}-${failedIdRef.current++}`,
        content: message || '[发送了图片/附件]',
        images,
        texts,
        refProjectIds: refs,
        errorText: failedLabelFor(err),
        createdAt: new Date().toISOString(),
        userId: submitContext.userId, accountGeneration: submitContext.accountGeneration, scopeId: submitContext.scopeId,
        view: submitContext.view, projectId: submitContext.projectId, focusedEntityKey: submitContext.focusedEntityKey,
        quoteContextGeneration: submitContext.generation, quoteRef,
      };
      setFailedDrafts((prev) => [...prev, draft]);
      if (withAttachments && !fromRetry) {
        setInput('');
        setAttachedImages([]);
        setTextAttachments([]);
        setRefProjectIds([]);
      }
    } finally {
      releasePendingSubmit?.();
      if (token === request.current) { submittingScopeRef.current = null; submittingQuotedRef.current = false; }
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatEnabled || sending) return;
    await submitMessage(input, true);
  };

  const retryFailedDraft = (f: FailedDraft) => {
    if (sending) return;
    const action = resolveFailedDraftRetry({ draft: f, current: { ...quoteSendContextRef.current, quoteChip: quoteChipRef.current, isSourceCurrent: isQuoteSourceCurrent } });
    if (action.kind === 'drop') { setFailedDrafts((prev) => prev.filter((x) => x.tempId !== f.tempId)); return; }
    if (action.kind === 'prefill') {
      setFailedDrafts((prev) => prev.filter((x) => x.tempId !== f.tempId)); clearQuoteChip(); setInput(action.content);
      setJobNotice(null); releaseQuoteSourceMeta('notice:422'); composerTextareaRef.current?.focus(); return;
    }
    void submitMessage(f.content, false, { images: f.images, texts: f.texts, refProjectIds: f.refProjectIds, failedTempId: f.tempId });
  };

  const handleQuickPrompt = async (q: QuickPromptDef) => {
    if (!chatEnabled) return;
    if (q.kind === 'send') {
      if (q.prompt) setAssistantAutoSend(q.prompt);
      return;
    }
    if (q.kind === 'prefill') {
      setInput(SCHEDULE_BREAKDOWN_PREFILL);
      window.setTimeout(() => {
        const el = composerTextareaRef.current;
        if (!el) return;
        el.focus();
        const len = el.value.length;
        try {
          el.setSelectionRange(len, len);
        } catch {
          // ignore selection errors
        }
      }, 0);
      return;
    }
    if (quickBusy) return;
    setQuickBusy(true);
    try {
      if (q.kind === 'top3') {
        const res = await apiFetch<{
          ok: true;
          createdCount?: number;
          roundId?: string;
          existingRoundId?: string | null;
          summaryZh?: string;
          suggestions?: Array<{ id?: string }>;
        }>('/api/ai/top3-fill', { method: 'POST', body: { date: todayYmdLocal() } });
        await refreshSlicesCoordinated(['inbox']);
        setAssistantOpen(true);
        setAssistantFocusRound({
          roundId:
            (res.createdCount ?? 0) > 0
              ? res.roundId ?? null
              : res.existingRoundId ?? res.roundId ?? null,
          via: 'top3_fill',
          ids: (res.suggestions ?? [])
            .map((s) => s.id)
            .filter((id): id is string => typeof id === 'string' && !!id.trim()),
          notice: res.summaryZh,
          nonce: Date.now(),
        });
        showToast(res.summaryZh || '今日 TOP 3 补位建议已生成');
      } else {
        const res = await apiFetch<{
          ok: true;
          createdCount?: number;
          roundId?: string;
          existingRoundId?: string | null;
          summaryZh?: string;
          suggestions?: Array<{ id?: string }>;
        }>('/api/ai/smart-schedule', {
          method: 'POST',
          body: { from: todayYmdLocal(), days: 5 },
        });
        await refreshSlicesCoordinated(['inbox']);
        setAssistantOpen(true);
        setAssistantFocusRound({
          roundId:
            (res.createdCount ?? 0) > 0
              ? res.roundId ?? null
              : res.existingRoundId ?? res.roundId ?? null,
          via: 'smart_schedule',
          ids: (res.suggestions ?? [])
            .map((s) => s.id)
            .filter((id): id is string => typeof id === 'string' && !!id.trim()),
          notice: res.summaryZh,
          nonce: Date.now(),
        });
        showToast(res.summaryZh || '智能排期建议已生成');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setQuickBusy(false);
    }
  };

  const handleUndo = async (batchId: string) => {
    try {
      await runAction('inbox.undo', { batchId }, { toastMessage: '已撤销本次写入' });
    } catch {
      // runAction already toasted the error
    }
  };

  // Quick prompt pills / Notes "交给 AI" -> auto-send exactly once
  const submitRef = useRef(submitMessage);
  submitRef.current = submitMessage;
  const autoConsumedRef = useRef(false);
  useEffect(() => {
    if (!assistantAutoSend) {
      autoConsumedRef.current = false;
      return;
    }
    if (autoConsumedRef.current) return;
    autoConsumedRef.current = true;
    const text = assistantAutoSend;
    setAssistantAutoSend('');
    void submitRef.current(text, false);
  }, [assistantAutoSend, setAssistantAutoSend]);

  /* ---------- Pending suggestions ---------- */

  const focus = assistantFocusRound;
  const roundItemsRaw = selectRoundSuggestions({
    inbox,
    messages,
    effectiveScopeId,
    focus: focus && effectiveScopeId === 'global' ? focus : null,
    round,
    isBusy: sending || Boolean(activeJob),
    isInvalid: (item) => Boolean(invalidReason(item)),
  });
  const sortedRoundItems = sortRoundSuggestions(roundItemsRaw);
  const roundItems = sortedRoundItems;
  const earlierItems = sortRoundSuggestions(inbox.filter(i => !roundItems.includes(i)));
  const visibleRoundItems = showAllPending ? roundItems : roundItems.slice(0, pendingPreviewLimit);
  const visibleInbox = visibleRoundItems;
  const visibleItems =
    earlierItems.length > 0
      ? showEarlierPending
        ? [...visibleRoundItems, ...earlierItems]
        : visibleRoundItems
      : visibleRoundItems;
  const selectable = visibleItems.filter(i => !invalidReason(i));
  const allSelected = selectable.length > 0 && selectable.every(i => selectedIds.includes(i.id));

  const toggleSelect = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const runBulk = async (kind: 'confirm' | 'ignore', ids: string[]) => {
    if (!ids.length || locked.current || !actor?.userId || editingId) return;
    const scope = generation.current;
    locked.current = true;
    setBulkBusy(true);
    setBulkFeedback(null);
    let ok = 0;
    const failures: string[] = [];
    const bulkHandle = beginBulkRefresh();
    try {
      for (const [index, id] of [...new Set(ids)].entries()) {
        if (generation.current !== scope) return;
        const item = liveInbox.current.find(x => x.id === id);
        if (!item || (kind === 'confirm' && invalidReason(item))) {
          failures.push(`第 ${index + 1} 条已失效，请刷新核对`);
          continue;
        }
        try {
          const src = (item.source && typeof item.source === 'object' ? item.source : {}) as Record<string, unknown>;
          const hasCapture = Boolean(src.captureId) || src.type === 'capture' || src.sourceType === 'capture';
          await runAction(`inbox.${kind}`, { id }, { silent: true, involvesCapture: hasCapture });
          ok++;
          setCompleted(prev => [...prev, id]);
          setSelectedIds(prev => prev.filter(x => x !== id));
        } catch (err) {
          failures.push(`第 ${index + 1} 条「${actionLabelZh(item.actionName)}」${failureReason(err)}`);
        }
      }
      if (generation.current !== scope) return;
      const summary = `${kind === 'confirm' ? '确认' : '忽略'}成功 ${ok} 条，失败 ${failures.length} 条`;
      if (failures.length) setBulkFeedback([summary, ...failures].join('；'));
      showToast(summary, failures.length ? 'error' : 'success');
    } finally {
      await flushBulkRefresh(bulkHandle);
      locked.current = false;
      setBulkBusy(false);
    }
  };

  const locateSuggestion = (item: InboxSuggestionItem) => {
    const entityType = entityTypeOfAction(item.actionName);
    const targetId = typeof item.payload.id === 'string' ? item.payload.id.trim() : '';
    if (targetId) {
      locateEntity(entityType, targetId, item.projectId);
      return;
    }
    if (item.projectId) {
      locateEntity('project', item.projectId, item.projectId);
      return;
    }
    const viewByEntity: Record<string, 'tasks' | 'notes' | 'calendar' | 'projects' | 'review' | 'today'> = {
      task: 'tasks',
      note: 'notes',
      event: 'calendar',
      project: 'projects',
      review: 'review',
      focus: 'today',
    };
    setActiveView(viewByEntity[entityType] ?? 'today');
    if (typeof window !== 'undefined' && window.innerWidth <= 1000) setAssistantOpen(false);
  };

  const startEdit = (item: InboxSuggestionItem) => {
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(item.payload)) {
      if (['id', 'baseVersion', 'expectedVersion'].includes(k)) continue;
      fields[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : v === null || v === undefined ? '' : String(v);
    }
    if (['top3', 'task.set_top3'].includes(item.actionName)) {
      const ids = item.payload.taskIds ?? item.payload.ids ?? [item.payload.id];
      fields.taskIds = JSON.stringify(Array.isArray(ids) ? ids.filter(Boolean) : []);
      delete fields.ids;
    }
    setEditFields(fields);
    setEditSummary(item.summaryZh);
    setEditingId(item.id);
  };

  const saveEdit = async (item: InboxSuggestionItem) => {
    const nextPayload: Record<string, unknown> = { ...item.payload };
    for (const [k, raw] of Object.entries(editFields)) {
      if (k === 'taskIds' && ['top3', 'task.set_top3'].includes(item.actionName)) {
        const ids: string[] = JSON.parse(raw);
        if (!ids.length || ids.length > 3) {
          showToast('请选择一至三项任务，放弃建议请取消后忽略', 'error');
          return;
        }
        delete nextPayload.ids;
        delete nextPayload.taskId;
        nextPayload.id = ids[0];
        nextPayload.taskIds = ids;
        continue;
      }
      const orig = item.payload[k];
      if (typeof orig === 'number') {
        const n = Number(raw);
        nextPayload[k] = Number.isFinite(n) && raw.trim() !== '' ? n : orig;
      } else if (typeof orig === 'boolean') {
        nextPayload[k] = raw === 'true';
      } else if (typeof orig === 'object' && orig !== null) {
        try {
          nextPayload[k] = JSON.parse(raw);
        } catch {
          showToast(`「${DIFF_FIELD_LABELS[k] ?? k}」不是有效的 JSON`, 'error');
          return;
        }
      } else {
        nextPayload[k] = raw;
      }
    }
    if (locked.current) return;
    locked.current = true;
    setBulkBusy(true);
    try {
      await runAction(
        'inbox.update',
        buildInboxUpdatePayload(item, nextPayload, editSummary),
        { silent: true }
      );
      setEditingId(null);
    } catch {
      showToast('保存失败，请核对任务和修改内容', 'error');
    } finally {
      locked.current = false;
      setBulkBusy(false);
    }
  };

  const oldValue = (row: Record<string, unknown> | null, key: string) => {
    const snake = key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
    return displayValue(row && Object.hasOwn(row, key) ? row[key] : row?.[snake]);
  };

  const renderDiffRow = (
    k: string,
    v: unknown,
    isCreate: boolean,
    beforeRow: Record<string, unknown> | null
  ) => {
    const oldVal = oldValue(beforeRow, k);
    const displayKey = DIFF_FIELD_LABELS[k] ?? k;
    let displayNew: string;
    if (k === 'projectId' && typeof v === 'string') {
      displayNew = projects.find((p) => p.id === v)?.name ?? '已关联项目';
    } else if (k === 'taskIds' && Array.isArray(v)) {
      displayNew = v.map(id => tasks.find(t => t.id === id)?.title ?? '未加载任务').join('、');
    } else {
      displayNew = displayValue(v);
    }
    return (
      <div key={k} className="diff-row">
        <span className="diff-key">{displayKey}</span>
        {isCreate ? (
          <span className="diff-new">{displayNew}</span>
        ) : (
          <>
            <span className="diff-old">{oldVal}</span>
            <span className="diff-arrow">→</span>
            <span className="diff-new">{displayNew}</span>
          </>
        )}
      </div>
    );
  };

  const renderSuggestionCard = (item: InboxSuggestionItem) => {
    const badge = actionSemanticBadge(item.actionName, item.payload);
    const diffEntries = Object.entries(item.payload).filter(
      ([k]) => k !== 'id' && k !== 'baseVersion'
    );
    const before = (item.source as Record<string, unknown>)?.before;
    const beforeRow =
      typeof before === 'object' && before !== null ? (before as Record<string, unknown>) : null;
    const isCreate = item.actionName.endsWith('.create') || !beforeRow;
    const checked = selectedIds.includes(item.id);
    const editing = editingId === item.id;

    const compactEntries: Array<[string, unknown]> = [];
    const detailEntries: Array<[string, unknown]> = [];
    for (const entry of diffEntries) {
      const [k, v] = entry;
      const valStr =
        k === 'taskIds' && Array.isArray(v)
          ? `${v.length} 项任务`
          : k === 'projectId' && typeof v === 'string'
            ? (projects.find((p) => p.id === v)?.name ?? '已关联项目')
            : displayValue(v);
      const isLong =
        oldValue(beforeRow, k).length > 30 || k === 'taskIds' ||
        valStr.length > (k === 'title' ? 18 : 36) ||
        valStr.includes('\n') ||
        k === 'progressSummary' ||
        k === 'progress' ||
        k === 'nextStep' ||
        k === 'markdown' ||
        k === 'content';
      if (!isLong && compactEntries.length < 3) {
        compactEntries.push(entry);
      } else {
        detailEntries.push(entry);
      }
    }

    const createdDateShort =
      typeof item.createdAt === 'string' && item.createdAt.length >= 10
        ? item.createdAt.slice(5, 10)
        : '';

    return (
      <div key={item.id} className={`suggestion-card${checked ? ' is-selected' : ''}`}>
        <div className="suggestion-head">
          <input
            type="checkbox"
            className="suggestion-check"
            checked={checked}
            disabled={!!invalidReason(item) || bulkBusy}
            aria-label={`选择建议：${item.summaryZh}`}
            onChange={() => toggleSelect(item.id)}
          />
          <span className={`assistant-op-tag ${badge.cls}`}>{badge.label}</span>
          <span className="suggestion-action">{actionLabelZh(item.actionName)}</span>
          {createdDateShort ? (
            <span className="suggestion-date tabular-nums">{createdDateShort}</span>
          ) : null}
        </div>

        {editing ? (
          <div className="suggestion-edit">
            <label className="suggestion-edit-row">
              <span className="diff-key">摘要</span>
              <input
                className="input input-sm"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
              />
            </label>
            {Object.keys(editFields).map((k) => k === 'taskIds' && ['top3', 'task.set_top3'].includes(item.actionName) ? (
              <label key={k}>今日重点（选择一至三项）
                <select multiple aria-label="今日重点任务" value={JSON.parse(editFields[k]!)}
                  onChange={e => {
                    const ids = Array.from(e.currentTarget.selectedOptions, option => option.value);
                    setEditFields(prev => ({ ...prev, taskIds: JSON.stringify(ids) }));
                  }}>
                  {tasks.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
                </select>
              </label>
            ) : (
              <label key={k} className="suggestion-edit-row">
                <span className="diff-key">{DIFF_FIELD_LABELS[k] ?? k}</span>
                <input
                  className="input input-sm"
                  value={editFields[k] ?? ''}
                  onChange={(e) => setEditFields((prev) => ({ ...prev, [k]: e.target.value }))}
                />
              </label>
            ))}
            <div className="suggestion-actions">
              <button type="button" className="btn btn-sm btn-primary" onClick={() => void saveEdit(item)}>
                保存修改
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEditingId(null)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            {invalidReason(item) && <div role="alert">{invalidReason(item)}</div>}
            {item.summaryZh.length > 30 ? (
              <details className="suggestion-summary">
                <summary>{Array.from(item.summaryZh).slice(0, 24).join('')}…（全文）</summary>
                {item.summaryZh}
              </details>
            ) : <div className="suggestion-summary">{item.summaryZh}</div>}
            {compactEntries.length > 0 || detailEntries.length > 0 ? (
              <div className="diff-list">
                {compactEntries.map(([k, v]) => renderDiffRow(k, v, isCreate, beforeRow))}
                {detailEntries.length > 0 ? (
                  <details className="diff-details">
                    <summary className="diff-details-summary">
                      展开详情（{detailEntries.length} 项）
                    </summary>
                    <div className="diff-details-body">
                      {detailEntries.map(([k, v]) => renderDiffRow(k, v, isCreate, beforeRow))}
                    </div>
                  </details>
                ) : null}
              </div>
            ) : null}
            <div className="suggestion-actions">
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => locateSuggestion(item)}>
                ↗ 定位
              </button>
              <button type="button" className="btn btn-sm btn-ghost" disabled={bulkBusy} onClick={() => startEdit(item)}>
                编辑
              </button>
              <span className="suggestion-actions-spacer" />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={bulkBusy || !!editingId || !!invalidReason(item)}
                onClick={() => void runBulk('confirm', [item.id])}
              >
                确认写入
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={bulkBusy || !!editingId}
                onClick={() => void runBulk('ignore', [item.id])}
              >
                忽略
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const renderReceipt = (batch: (typeof changes)[number]) => {
    const count = Math.max(1, batch.entries.length);
    return (
      <div key={batch.id} className={`assistant-receipt-card${batch.undone ? ' is-undone' : ''}`}>
        <div className="assistant-receipt-head">
          <div className="assistant-receipt-title">
            <span className={`assistant-receipt-dot${batch.undone ? ' is-undone' : ''}`} />
            <strong>{batch.undone ? `已撤销 · 共 ${count} 项` : `已生效 · 共 ${count} 项`}</strong>
            <span className="assistant-receipt-time muted small">
              {batch.createdAt.slice(11, 16)}
            </span>
          </div>
          <div className="assistant-receipt-head-actions">
            {batch.undone ? (
              <span className="assistant-receipt-undone-tag">已还原</span>
            ) : batch.id === latestActiveBatchId ? (
              <button
                type="button"
                className="assistant-receipt-undo-btn"
                onClick={() => void handleUndo(batch.id)}
              >
                撤销本次写入
              </button>
            ) : null}
          </div>
        </div>
        <div className="receipt-summary">{batch.summaryZh}</div>
        <div className="assistant-receipt-list">
          {batch.entries.slice(0, 3).map((ent, idx) => {
            const opBadge = receiptOpBadge(ent.op);
            const entRecord = ent as unknown as Record<string, unknown>;
            return (
              <div key={`${batch.id}-${idx}`} className="assistant-receipt-item">
                <div className="assistant-receipt-item-top">
                  <span className={`assistant-op-tag ${opBadge.cls}`}>{opBadge.label}</span>
                  <span className="assistant-receipt-name">
                    {ENTITY_ZH[String(entRecord.entityType || entRecord.entity || '')] ?? String(entRecord.entityType || entRecord.entity || '')}
                  </span>
                  {canLocate(entRecord) ? (
                    <button
                      type="button"
                      className="assistant-receipt-locate"
                      onClick={() => {
                        const args = resolveReceiptLocateArgs(entRecord, batch.projectId);
                        locateEntity(args.entityType, args.entityId, args.projectId);
                      }}
                    >
                      ↗ 定位
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <aside className="assistant-pane" aria-label="个人 Agent">
      {/* Header */}
      <div className="assistant-header">
        <div className="assistant-header-left">
          <span
            className={`assistant-dot${connectionPresentation.dotClass ? ` ${connectionPresentation.dotClass}` : ''}`}
            aria-hidden="true"
          />
          <strong>个人 Agent</strong>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="收起助手栏"
          onClick={() => setAssistantOpen(false)}
        >
          ✕
        </button>
      </div>

      {/* Sub-bar: scope + muted status */}
      <div className="assistant-subbar">
        <div className="assistant-subbar-row">
          <button
            type="button"
            className="assistant-scope-btn"
            disabled={!scopeProjectId}
            title={
              scopeProjectId
                ? `点击切换会话范围${currentProject ? ` · ${currentProject.name}` : ''}`
                : '选中项目后可切换为项目会话'
            }
            onClick={() => {
              if (scopeMode === 'project') {
                setScopeMode('global');
                if (!selectedProjectId) clearPreservedAssistantProject();
              } else if (selectedProjectId) {
                setScopeMode('project');
              }
            }}
          >
            {scopeMode === 'project' && scopeProjectId ? '项目会话' : '全局会话'}
          </button>
          <span
            className={`assistant-status-text${
              connectionPresentation.statusKind === 'online'
                ? ' is-online'
                : connectionPresentation.statusKind === 'unverified' ||
                    connectionPresentation.statusKind === 'pending'
                  ? ' is-pending'
                  : ' is-offline'
            }`}
            data-assistant-status={connectionPresentation.statusKind}
            role="status"
          >
            {connectionPresentation.headerStatusText}
          </span>
        </div>
      </div>

      {/* Model bar: model select + 变更 + 设置 */}
      <div className="assistant-model-bar">
        <select
          className="select select-sm assistant-model-select"
          aria-label="选择对话模型"
          value={selectedModel}
          onChange={(e) => setSelectedModel(e.target.value)}
        >
          <option value="">使用默认{defaultModel ? `（${defaultModel}）` : ''}</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`btn btn-sm tabular-nums${showChangesDrawer ? ' btn-primary' : ''}`}
          onClick={() => {
            const nextOpen = !showChangesDrawer;
            setShowChangesDrawer(nextOpen);
            if (nextOpen) void ensureSliceLoaded('changes');
          }}
        >
          变更 {activeChangeCount}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setActiveView('settings');
            if (typeof window !== 'undefined' && window.innerWidth <= 1000) setAssistantOpen(false);
          }}
        >
          设置
        </button>
      </div>

      {/* Quick prompt pills — always exactly 3, view-aware */}
      {chatEnabled ? (
        <div className="assistant-quick-row">
          {getViewQuickPrompts(activeView).map((q) => {
            const disabledByScope = Boolean(q.requiresProject) && scopeMode !== 'project';
            return (
              <button
                key={q.label}
                type="button"
                className="assistant-quick-btn"
                disabled={sending || quickBusy || disabledByScope}
                title={disabledByScope ? '请先在项目详情或项目会话中使用' : undefined}
                onClick={() => void handleQuickPrompt(q)}
              >
                {q.label}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Scrollable Body */}
      <div className="assistant-scroll" ref={scrollAreaRef}>
        {showChangesDrawer ? (
          changes.length === 0 ? (
            <div className="empty-state">暂无变更回执记录</div>
          ) : (
            changes.map((batch) => renderReceipt(batch))
          )
        ) : (
          <>
            {/* Pending Inbox Suggestions */}
            {inbox.length > 0 ? (
              <section className={`pending-section${hasChatMessages ? ' has-chat-messages' : ''}`}>
                <div className="pending-head">
                  <span className="pending-title">
                    待确认建议 <span className="tabular-nums">{inbox.length}</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    aria-expanded={!pendingCollapsed}
                    onClick={() => setPendingCollapsed((v) => !v)}
                  >
                    {pendingCollapsed ? '展开 ▸' : '收起 ▾'}
                  </button>
                </div>
                {!pendingCollapsed ? (
                  <>
                    <div className="inbox-bulk-bar">
                      <label className="inbox-bulk-all">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          disabled={selectable.length === 0 || bulkBusy}
                          onChange={() => setSelectedIds(allSelected ? [] : selectable.map((i) => i.id))}
                        />
                        <span>全选</span>
                      </label>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={selectedIds.length === 0 || bulkBusy || !!editingId}
                        onClick={() => void runBulk('confirm', selectedIds)}
                      >
                        批量确认
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={roundItems.length === 0 || bulkBusy || !!editingId}
                        onClick={() =>
                          void runBulk(
                            'confirm',
                            roundItems.map((i) => i.id)
                          )
                        }
                      >
                        确认本轮 ({roundItems.length})
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={selectedIds.length === 0 || bulkBusy || !!editingId}
                        onClick={() => void runBulk('ignore', selectedIds)}
                      >
                        批量忽略
                      </button>
                    </div>
                    {bulkFeedback ? (
                      <div className="inbox-bulk-feedback" role="status">
                        <span>{bulkFeedback}</span>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label="关闭提示"
                          onClick={() => setBulkFeedback(null)}
                        >
                          ✕
                        </button>
                      </div>
                    ) : null}
                    <div className={`suggestion-list${showAllPending || showEarlierPending ? ' is-expanded' : ''}`}>
                      {earlierItems.length > 0 ? (
                        <>
                          <div className="pending-group-label">
                            本轮建议 <span className="tabular-nums">{roundItems.length}</span>
                          </div>
                          {(showAllPending ? roundItems : roundItems.slice(0, pendingPreviewLimit)).map(
                            renderSuggestionCard
                          )}
                          {roundItems.length > pendingPreviewLimit && !showAllPending ? (
                            <button
                              type="button"
                              className="pending-more-btn"
                              data-toggle-pending-more="true"
                              onClick={() => setShowAllPending(true)}
                            >
                              展开本轮全部 {roundItems.length} 条（还有 {roundItems.length - pendingPreviewLimit} 条）
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="pending-earlier-toggle"
                            data-toggle-earlier="true"
                            aria-expanded={showEarlierPending}
                            onClick={() => {
                              setShowEarlierPending((v) => {
                                const next = !v;
                                if (!next) {
                                  const earlierIds = new Set(earlierItems.map((i) => i.id));
                                  setSelectedIds((prev) => prev.filter((id) => !earlierIds.has(id)));
                                }
                                return next;
                              });
                            }}
                          >
                            {showEarlierPending
                              ? `收起更早建议（${earlierItems.length}）▾`
                              : `更早建议（${earlierItems.length} 条未处理，不会随「确认本轮」提交）▸`}
                          </button>
                          {showEarlierPending ? earlierItems.map(renderSuggestionCard) : null}
                        </>
                      ) : (
                        <>
                          {visibleInbox.map(renderSuggestionCard)}
                          {inbox.length > pendingPreviewLimit ? (
                            <button
                              type="button"
                              className="pending-more-btn"
                              data-toggle-pending-more="true"
                              onClick={() => setShowAllPending((v) => !v)}
                            >
                              {showAllPending
                                ? '收起多余建议'
                                : `展开全部 ${inbox.length} 条建议（还有 ${inbox.length - pendingPreviewLimit} 条）`}
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </>
                ) : null}
              </section>
            ) : null}

            {/* Latest active change receipt: compact single-line bar */}
            {latestActiveBatch && dismissedReceiptId !== latestActiveBatch.id ? (
              <div className="assistant-compact-receipt" data-compact-receipt="true">
                <div className="assistant-compact-receipt-main">
                  <span className="status-dot online" aria-hidden="true" />
                  <span
                    className="assistant-compact-receipt-text"
                    title={formatCompactReceiptSummary(latestActiveBatch.summaryZh)}
                  >
                    已生效：{formatCompactReceiptSummary(latestActiveBatch.summaryZh)}
                  </span>
                </div>
                <div className="assistant-compact-receipt-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => void handleUndo(latestActiveBatch.id)}
                  >
                    撤销
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="收起回执条"
                    onClick={() => setDismissedReceiptId(latestActiveBatch.id)}
                  >
                    ✕
                  </button>
                </div>
              </div>
            ) : null}

            {/* Chat History */}
            {messages.length === 0 && failedDrafts.length === 0 ? (
              !chatEnabled ? (
                <div className="empty-state" data-ai-chat-disabled="true">
                  <strong>智能助手对话未开启</strong>
                </div>
              ) : !aiConnection.online && connectionPresentation.card ? (
                <div
                  className="assistant-onboarding-card"
                  data-agent-onboarding="true"
                  data-channel-state={connectionPresentation.statusKind}
                  data-deployment-mode={aiConnection.channel.deploymentMode}
                >
                  <div className="assistant-onboarding-title">
                    {connectionPresentation.card.title}
                  </div>
                  <p className="assistant-onboarding-desc">
                    {connectionPresentation.card.desc}
                  </p>
                  <ul className="assistant-onboarding-layers" aria-label="连接状态分层">
                    {connectionPresentation.card.layers.map((layer) => (
                      <li key={layer.label} className="assistant-onboarding-layer">
                        <span className="assistant-onboarding-layer-label">{layer.label}</span>
                        <span className={`assistant-onboarding-layer-val is-${layer.tone}`}>
                          <span className="assistant-onboarding-layer-dot" aria-hidden="true" />
                          {layer.value}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {connectionPresentation.card.note ? (
                    <p className="assistant-onboarding-note">
                      {connectionPresentation.card.note}
                    </p>
                  ) : null}
                  {channelCheckFeedback ? (
                    <p
                      className={`assistant-onboarding-feedback is-${channelCheckFeedback.tone}`}
                      role="status"
                    >
                      {channelCheckFeedback.text}
                    </p>
                  ) : null}
                  <div className="assistant-onboarding-actions">
                    {connectionPresentation.card.primaryAction ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        data-onboarding-primary={connectionPresentation.card.primaryAction.kind}
                        data-onboarding-goto-settings={
                          connectionPresentation.card.primaryAction.kind === 'goto_local_agent'
                            ? 'true'
                            : undefined
                        }
                        disabled={channelCheckBusy}
                        onClick={() =>
                          void handleAssistantCardAction(
                            connectionPresentation.card!.primaryAction!.kind
                          )
                        }
                      >
                        {channelCheckBusy &&
                        (connectionPresentation.card.primaryAction.kind === 'verify_local' ||
                          connectionPresentation.card.primaryAction.kind === 'recheck')
                          ? '正在检测…'
                          : connectionPresentation.card.primaryAction.label}
                      </button>
                    ) : null}
                    {connectionPresentation.card.secondaryAction ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-onboarding-secondary={connectionPresentation.card.secondaryAction.kind}
                        disabled={channelCheckBusy}
                        onClick={() =>
                          void handleAssistantCardAction(
                            connectionPresentation.card!.secondaryAction!.kind
                          )
                        }
                      >
                        {connectionPresentation.card.secondaryAction.label}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="empty-state assistant-online-empty">
                  <div>可以在这里直接问答，或粘贴截图和文件。</div>
                  <button
                    type="button"
                    className="btn btn-sm assistant-starter-btn"
                    data-assistant-starter-prompt="true"
                    onClick={() => {
                      setInput(ASSISTANT_TEST_QUESTION);
                      composerTextareaRef.current?.focus();
                    }}
                  >
                    试问一句：{ASSISTANT_TEST_QUESTION}
                  </button>
                </div>
              )
            ) : (
              <>
                {historyRecheckAction && !aiConnection.online ? (
                  <div
                    className="assistant-onboarding-actions"
                    data-history-recheck-entry="true"
                  >
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-history-recheck="true"
                      data-onboarding-secondary={historyRecheckAction.kind}
                      disabled={channelCheckBusy}
                      onClick={() => void handleAssistantCardAction(historyRecheckAction.kind)}
                    >
                      {channelCheckBusy ? '正在检测…' : historyRecheckAction.label}
                    </button>
                    {channelCheckFeedback ? (
                      <p
                        className={`assistant-onboarding-feedback is-${channelCheckFeedback.tone}`}
                        role="status"
                      >
                        {channelCheckFeedback.text}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {messages.map((m) => {
                const trace = toolTraceByMsgTs[m.createdAt];
                return (
                  <div key={m.id} className={`chat-bubble ${m.role}`}>
                    {m.role === 'assistant' ? (
                      <MarkdownView markdown={m.content} />
                    ) : (
                      <div>{m.content}</div>
                    )}
                    {m.attachments.length > 0 ? (
                      <div className="task-meta">
                        {m.attachments.map((att, idx) => (
                          <span key={idx} className="pill">
                            {att.label || att.type}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {m.role === 'assistant' && trace && trace.length > 0 ? (
                      <details className="chat-tool-trace">
                        <summary>已只读回查 {trace.length} 次</summary>
                        <ul className="chat-tool-trace-list">
                          {trace.map((t, idx) => (
                            <li key={`${m.id}-trace-${idx}`}>
                              第 {t.round} 轮 · {t.tool} · {t.ok ? '成功' : '失败'} · {t.summary}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                );
              })}
              </>
            )}

            {/* Async job optimistic user bubble (never persisted until job completes) */}
            {activeJob && activeJob.userPreview ? (
              <div className="chat-bubble user is-optimistic" data-optimistic-user="true">
                <div>{activeJob.userPreview}</div>
              </div>
            ) : null}

            {/* WP2.5 client-only failed bubbles (retry / delete) */}
            {failedDrafts.map((f) => (
              <div
                key={f.tempId}
                className="chat-bubble user is-failed"
                data-failed-bubble="true"
              >
                <div>{f.content}</div>
                {f.images.length > 0 || f.texts.length > 0 ? (
                  <div className="task-meta">
                    {f.images.map((_, idx) => (
                      <span key={`f-img-${idx}`} className="pill">
                        截图 #{idx + 1}
                      </span>
                    ))}
                    {f.texts.map((att, idx) => (
                      <span key={`f-txt-${idx}`} className="pill">
                        {att.label}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="chat-failed-footer">
                  <span className="chat-failed-label">{f.errorText}</span>
                  <div className="chat-failed-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-retry-failed="true"
                      disabled={sending}
                      onClick={() => retryFailedDraft(f)}
                    >
                      重试
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      data-delete-failed="true"
                      onClick={() =>
                        setFailedDrafts((prev) => prev.filter((x) => x.tempId !== f.tempId))
                      }
                    >
                      删除
                    </button>
                  </div>
                </div>
              </div>
            ))}

            {/* V3.1 async job live progress bubble with explicit stop button */}
            {sending ? (
              <AssistantJobProgress
                jobId={activeJob?.jobId ?? 'pending'}
                stage={activeJob?.stage ?? 'queued'}
                detail={activeJob?.detail || '正在排队等待个人 Agent…'}
                round={activeJob?.round ?? 1}
                startedAt={activeJob?.startedAt ?? new Date().toISOString()}
                elapsedMs={activeJob?.elapsedMs ?? 0}
                stopping={Boolean(activeJob && stoppingJobId === activeJob.jobId)}
                onStop={activeJob ? () => void cancelActiveJob() : undefined}
              />
            ) : null}
            {jobNotice ? (
              <div className="chat-job-notice" role="status" data-ai-job-notice="true">
                {jobNotice}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* Composer Box */}
      <form
        className="assistant-composer"
        onSubmit={handleSend}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length > 0) void handleFiles(e.dataTransfer.files);
        }}
      >
        <div className="composer-box">
          <div className="composer-awareness" aria-label="当前屏幕感知">
            <span className="composer-awareness-text">
              {screenAwarenessLabel}
            </span>
            {quoteChip ? (
              <span
                className={`awareness-quote${quoteChip.kind === 'verified' ? '' : ' awareness-quote-protected'}`}
                role={quoteChip.kind === 'verified' ? undefined : 'status'}
                data-quote-protection={quoteChip.kind === 'verified' ? undefined : quoteChip.kind}
                title={quoteChip.kind === 'verified' ? quoteChip.text : undefined}
              >
                <span className="awareness-quote-text">
                  {quoteChip.kind === 'verified'
                    ? `「${formatQuoteChipPreview(quoteChip.text)}」`
                    : quoteChip.kind === 'unverified'
                      ? QUOTE_SOURCE_UNVERIFIED_NOTICE
                      : '引用已受保护'}
                </span>
                {quoteChip.kind === 'verified' && quoteChip.source ? (
                  <span className="awareness-quote-source">{formatQuoteChipSourceLabel(quoteChip.source)}</span>
                ) : null}
                <button type="button" className="btn-ghost awareness-quote-clear" aria-label="清除划词引用" onClick={() => clearQuoteChip()}>×</button>
              </span>
            ) : null}
          </div>

          {attachedImages.length > 0 || textAttachments.length > 0 || refProjectIds.length > 0 ? (
            <div className="attachment-chips">
              {attachedImages.map((_, idx) => (
                <span key={`img-${idx}`} className="pill pill-blue">
                  截图 #{idx + 1}
                  <button
                    type="button"
                    className="btn-ghost chip-x"
                    aria-label={`移除截图 ${idx + 1}`}
                    onClick={() => setAttachedImages((prev) => prev.filter((__, i) => i !== idx))}
                  >
                    ×
                  </button>
                </span>
              ))}
              {textAttachments.map((att, idx) => (
                <span key={`txt-${idx}`} className="pill">
                  {att.label}
                  <button
                    type="button"
                    className="btn-ghost chip-x"
                    aria-label={`移除附件 ${att.label}`}
                    onClick={() => setTextAttachments((prev) => prev.filter((__, i) => i !== idx))}
                  >
                    ×
                  </button>
                </span>
              ))}
              {refProjectIds.map((pid) => {
                const p = referenceableProjects.find((x) => x.id === pid);
                return (
                  <span key={pid} className="pill pill-orange">
                    @{p?.name ?? pid}
                    <button
                      type="button"
                      className="btn-ghost chip-x"
                      aria-label="移除项目引用"
                      onClick={() => setRefProjectIds((prev) => prev.filter((x) => x !== pid))}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}

          {chatEnabled ? (
            <>
              <textarea
                ref={composerTextareaRef}
                className="composer-textarea"
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onPaste={(e) => void handlePaste(e)}
                onKeyDown={(e) => {
                  if (!shouldSendComposerOnKeyDown(e)) return;
                  e.preventDefault();
                  void handleSend(e);
                }}
                placeholder="输入消息，支持粘贴截图或拖入文件…"
                aria-label="向助手提问"
              />

              <div className="composer-toolbar">
                <div className="composer-plus-wrap" ref={plusWrapRef}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.json,.csv"
                className="sr-only"
                onChange={(e) => void handleUploadTextFile(e)}
              />
              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(e) => void handleUploadImageFile(e)}
              />
              <button
                type="button"
                className={`composer-plus-btn${plusOpen !== 'closed' ? ' is-open' : ''}`}
                aria-label="添加附件"
                aria-expanded={plusOpen !== 'closed'}
                onClick={() => setPlusOpen((v) => (v === 'closed' ? 'menu' : 'closed'))}
              >
                +
              </button>
              {plusOpen !== 'closed' ? (
                <div className="composer-popover" role="menu">
                  {plusOpen === 'menu' ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="composer-popover-item"
                        onClick={() => {
                          setPlusOpen('closed');
                          fileInputRef.current?.click();
                        }}
                      >
                        上传文本附件
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="composer-popover-item"
                        onClick={() => {
                          setPlusOpen('closed');
                          imageInputRef.current?.click();
                        }}
                      >
                        上传图片
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="composer-popover-item"
                        disabled={scopeMode !== 'global' || referenceableProjects.length === 0}
                        onClick={() => setPlusOpen('projects')}
                      >
                        @引用项目
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="composer-popover-item composer-popover-back"
                        onClick={() => setPlusOpen('menu')}
                      >
                        ‹ 返回
                      </button>
                      <div className="composer-popover-scroll">
                        {referenceableProjects.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            role="menuitem"
                            className="composer-popover-item"
                            onClick={() => {
                              setRefProjectIds((prev) => (prev.includes(p.id) ? prev : [...prev, p.id]));
                              setPlusOpen('closed');
                            }}
                          >
                            {p.name}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              ) : null}
            </div>

            <div className="toolbar-group">
              <VoiceTrigger
                mode="agent_chat"
                projectId={selectedProjectId}
                onTranscript={(text) => {
                  const el = composerTextareaRef.current;
                  const { nextValue, nextCaret } = insertTextAtCursor(
                    input,
                    text,
                    el?.selectionStart,
                    el?.selectionEnd
                  );
                  setInput(nextValue);
                  window.requestAnimationFrame(() => {
                    if (composerTextareaRef.current) {
                      composerTextareaRef.current.focus();
                      composerTextareaRef.current.setSelectionRange(nextCaret, nextCaret);
                    }
                  });
                }}
              />
              {!activeJob && !sending && actor?.aiPolicy?.directWrite ? (
                <label className="composer-direct-apply small muted" title="仅本轮生效，默认关闭">
                  <input
                    type="checkbox"
                    checked={allowDirectApply}
                    onChange={(e) => setAllowDirectApply(e.target.checked)}
                    data-allow-direct-apply="true"
                  />
                  <span>本轮允许直写</span>
                </label>
              ) : null}
              {activeJob ? (
                <button
                  type="button"
                  className="assistant-send composer-send composer-stop"
                  data-job-stop="true"
                  disabled={stoppingJobId === activeJob.jobId}
                  onClick={() => void cancelActiveJob()}
                >
                  {stoppingJobId === activeJob.jobId ? '正在停止…' : '停止'}
                </button>
              ) : (
                <button
                  type="submit"
                  className="assistant-send composer-send"
                  disabled={
                    sending ||
                    (!input.trim() && attachedImages.length === 0 && textAttachments.length === 0)
                  }
                >
                  {sending ? '发送中…' : '发送'}
                </button>
              )}
            </div>
          </div>
          <div className="composer-keyboard-hint" aria-hidden="true">Enter 发送 · Shift+Enter 换行</div>
            </>
          ) : (
            <div className="muted small">
              当前账号未开启对话，仍可确认或撤销建议。
            </div>
          )}
        </div>
      </form>
    </aside>
  );
}
